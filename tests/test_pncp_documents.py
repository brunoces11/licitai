import json
import sys
import tempfile
from types import SimpleNamespace
import unittest
from pathlib import Path
from unittest.mock import patch

import pncp_documents
import coletor_pncp as collector
from funil_pncp import Catalog, PipelineWorker, canonical_json, connect, digest


class DocumentCollectionTests(unittest.TestCase):
    raw = {'orgaoEntidade': {'cnpj': '12345678000190'}, 'anoCompra': 2026, 'sequencialCompra': 42}

    def test_only_official_identifier_urls_are_built(self):
        ref = pncp_documents.reference(self.raw)
        self.assertEqual(ref, ('12345678000190', '2026', '42'))
        self.assertEqual(
            pncp_documents._document_url(ref, '7'),
            'https://pncp.gov.br/api/pncp/v1/orgaos/12345678000190/compras/2026/42/arquivos/7')
        self.assertIsNone(pncp_documents.reference({'orgaoEntidade': {'cnpj': '123'}, 'anoCompra': 2026,
                                                    'sequencialCompra': 42}))
        with self.assertRaises(ValueError):
            pncp_documents._read('https://example.com/file.pdf', '*/*', 100)

    def test_collect_extracts_selected_text_and_skips_excess_files(self):
        entries = [
            {'sequencialDocumento': i, 'titulo': title, 'tipoDocumentoNome': 'Edital',
             'dataPublicacaoPncp': '2026-12-14'}
            for i, title in enumerate(('edital.txt', 'anexo.txt', 'planilha.txt', 'aviso.txt', 'ata.txt'), 1)
        ]
        requested = []

        def fetch(url, accept, limit):
            requested.append((url, limit))
            if accept == 'application/json':
                return json.dumps({'documentos': entries}).encode(), 'application/json'
            return b'Objeto e requisitos da contratacao.', 'text/plain'

        result = pncp_documents.collect(self.raw, fetch=fetch)
        self.assertEqual(len(result), 5)
        self.assertEqual(sum(item['extract_status'] == 'extracted' for item in result), 4)
        self.assertEqual(sum(item['extract_status'] == 'not_selected' for item in result), 1)
        self.assertEqual(result[0]['text_content'], 'Objeto e requisitos da contratacao.')
        self.assertEqual(len(requested), 5)  # Lista mais quatro downloads limitados.

    def test_oversized_download_is_recorded_without_persisting_binary(self):
        entries = [{'sequencialDocumento': 1, 'titulo': 'edital.txt'}]

        def fetch(url, accept, limit):
            if accept == 'application/json':
                return json.dumps({'documentos': entries}).encode(), 'application/json'
            raise pncp_documents.DocumentTooLarge('limite')

        result = pncp_documents.collect(self.raw, fetch=fetch)
        self.assertEqual(result[0]['extract_status'], 'too_large')
        self.assertEqual(result[0]['text_content'], '')
        self.assertIsNone(result[0]['content_hash'])

    def test_pdf_extraction_is_bounded_by_page_count(self):
        class FakePage:
            def extract_text(self):
                return 'texto do edital'

        class FakeReader:
            is_encrypted = False
            pages = [FakePage() for _ in range(100)]

        with patch.dict(sys.modules, {'pypdf': SimpleNamespace(PdfReader=lambda *args, **kwargs: FakeReader())}):
            status, text = pncp_documents._extract(b'%PDF-1.7\nfixture', 'application/pdf', 'edital.pdf')
        self.assertEqual(status, 'truncated')
        self.assertEqual(text.count('texto do edital'), pncp_documents.MAX_PDF_PAGES)

    def test_transient_download_errors_retry_the_persistent_job(self):
        entries = [{'sequencialDocumento': 1, 'titulo': 'edital.txt'}]

        def fetch(url, accept, limit):
            if accept == 'application/json':
                return json.dumps({'documentos': entries}).encode(), 'application/json'
            raise TimeoutError('timeout simulado')

        with self.assertRaisesRegex(RuntimeError, 'temporária'):
            pncp_documents.collect(self.raw, fetch=fetch)


class DocumentPersistenceTests(unittest.TestCase):
    def test_triage_reprocess_preserves_persisted_ai_and_embedding_results(self):
        initial_profile = type('Profile', (), {
            'fingerprint': 'triage-profile',
            'analyse': lambda self, obj, complement: {
                'status': 'insufficient', 'areas': [{'id': '01'}], 'reason': 'old classification'},
        })()
        updated_profile = type('Profile', (), {
            'fingerprint': 'triage-profile',
            'analyse': lambda self, obj, complement: {
                'status': 'potential', 'areas': [{'id': '01'}], 'reason': 'direct signal'},
        })()
        raw = {'numeroControlePNCP': 'triage-record'}
        raw_text = json.dumps(raw, ensure_ascii=False)
        row = {'numero_controle': 'triage-record', 'data_publicacao': '2026-12-14', 'data_atualizacao': '',
               'modalidade': 1, 'objeto': 'Identidade digital', 'dados_json': raw_text,
               'coletado_em': '2026-12-14T12:00:00+00:00'}
        with tempfile.TemporaryDirectory() as folder:
            catalog = Catalog(Path(folder) / 'catalog.sqlite3')
            catalog.ingest('source.sqlite3', 0, [row], initial_profile)
            with connect(catalog.path) as db:
                db.execute('''UPDATE records SET embedding_status='embedded',llm_status='completed',
                    llm_classification='relevant',llm_score=91,llm_summary='Resumo persistido',
                    llm_result_json='{"score":91}',embedding_model='embedding-test',
                    llm_model='analysis-test',analyzed_at='2026-12-14T12:00:00+00:00' ''')
                db.execute('''INSERT INTO vector_embeddings(record_id,model,dimensions,content_hash,
                    profile_hash,documents_hash,embedding,created_at)
                    SELECT id,'embedding-test',2,content_hash,profile_hash,documents_hash,?,?
                    FROM records WHERE numero_controle='triage-record' ''', (b'\x00' * 8, '2026-12-14'))

            processed, complete = catalog.reprocess_triage_batch(updated_profile, 10)
            self.assertEqual(processed, 1)
            self.assertFalse(complete)
            self.assertEqual(catalog.reprocess_triage_batch(updated_profile, 10), (0, True))
            with connect(catalog.path, readonly=True) as db:
                record = db.execute('''SELECT relevant_status,llm_status,llm_classification,llm_score,
                    llm_summary,llm_result_json,embedding_status,embedding_model,llm_model
                    FROM records WHERE numero_controle='triage-record' ''').fetchone()
                vector = db.execute('SELECT embedding FROM vector_embeddings').fetchone()
            self.assertEqual(record['relevant_status'], 'potential')
            self.assertEqual(record['llm_status'], 'completed')
            self.assertEqual(record['llm_classification'], 'relevant')
            self.assertEqual(record['llm_score'], 91)
            self.assertEqual(record['llm_summary'], 'Resumo persistido')
            self.assertEqual(record['llm_result_json'], '{"score":91}')
            self.assertEqual(record['embedding_status'], 'embedded')
            self.assertEqual(record['embedding_model'], 'embedding-test')
            self.assertEqual(record['llm_model'], 'analysis-test')
            self.assertEqual(vector['embedding'], b'\x00' * 8)

    def test_document_text_and_hash_are_persisted_with_record(self):
        profile = type('Profile', (), {
            'fingerprint': 'profile-test',
            'analyse': lambda self, obj, complement: {'status': 'potential', 'areas': [], 'reason': 'test'},
        })()
        raw = {'orgaoEntidade': {'cnpj': '12345678000190'}, 'anoCompra': 2026, 'sequencialCompra': 42}
        raw_text = json.dumps(raw, ensure_ascii=False)
        row = {'numero_controle': 'test-record', 'data_publicacao': '2026-12-14', 'data_atualizacao': '',
               'modalidade': 1, 'objeto': 'Contratação de serviço', 'dados_json': raw_text,
               'coletado_em': '2026-12-14T12:00:00+00:00'}
        document = {'pncp_document_id': '3', 'file_name': 'edital.txt',
                    'source_url': 'https://pncp.gov.br/api/pncp/v1/arquivo/3',
                    'document_type': 'Edital', 'published_at': '2026-12-14',
                    'content_hash': 'a' * 64, 'extract_status': 'extracted',
                    'text_content': 'Critérios técnicos e requisitos de habilitação.'}
        with tempfile.TemporaryDirectory() as folder:
            with patch.dict('os.environ', {'OPENAI_EMBEDDING_DIMENSIONS': '2'}):
                catalog = Catalog(Path(folder) / 'catalog.sqlite3')
            catalog.save_related_configuration([{'operator': 'contains', 'value': 'contratação'}])
            catalog.ingest('source.sqlite3', 0, [row], profile)
            raw_hash = digest(raw_text)
            document_hash = catalog.store_documents('test-record', raw_hash, [document])
            item = catalog.record('test-record', [])
            llm_input = catalog.ai_input('test-record')
            self.assertEqual(item['documents'][0]['text_content'], document['text_content'])
            self.assertEqual(item['documentsStatus'], 'not_started')
            self.assertEqual(llm_input['documents_hash'], document_hash)
            self.assertEqual(llm_input['documents'][0]['text'], document['text_content'])
            self.assertEqual(llm_input['pncp_reference']['sequence'], '42')
            if not catalog.vector_available:
                with connect(catalog.path) as db:
                    db.execute('CREATE TABLE vec_records(rowid INTEGER PRIMARY KEY, embedding BLOB NOT NULL)')
                catalog.vector_available = True
            catalog.vector_dimensions = 2
            profile_hash = catalog.profile_signature(profile)
            catalog.store_embedding('test-record', 'embedding-test', raw_hash, profile_hash,
                                    document_hash, [0.25, 0.75])
            self.assertEqual(catalog.get_embedding('test-record', raw_hash, profile_hash,
                                                   document_hash, 'embedding-test'), [0.25, 0.75])
            changed = {**document, 'text_content': 'Texto revisado do edital.'}
            updated_hash = catalog.store_documents('test-record', raw_hash, [changed])
            self.assertNotEqual(updated_hash, document_hash)
            with self.assertRaisesRegex(RuntimeError, 'não encontrado'):
                catalog.get_embedding('test-record', raw_hash, profile_hash, updated_hash, 'embedding-test')

    def test_completed_import_cursor_picks_up_later_raw_rows(self):
        profile = type('Profile', (), {
            'fingerprint': 'profile-test',
            'analyse': lambda self, obj, complement: {'status': 'potential', 'areas': [], 'reason': 'test'},
        })()

        def row(key):
            raw_text = json.dumps({'numeroControlePNCP': key}, ensure_ascii=False)
            return {'numero_controle': key, 'data_publicacao': '2026-12-14', 'data_atualizacao': '',
                    'modalidade': 1, 'objeto': 'Contratação de serviço', 'dados_json': raw_text,
                    'coletado_em': '2026-12-14T12:00:00+00:00'}

        with tempfile.TemporaryDirectory() as folder:
            database = Path(folder) / 'pncp.sqlite3'
            raw_db = collector.connect(database)
            try:
                first = row('first-record')
                with raw_db:
                    raw_db.execute('INSERT INTO contratacoes VALUES(?,?,?,?,?,?,?)', tuple(first.values()))
            finally:
                raw_db.close()
            catalog = Catalog(database)
            catalog.ingest(database.name, 0, [first], profile)
            with connect(database) as db:
                db.execute('''INSERT INTO import_state(source_db,cursor_rowid,complete,imported,updated_at)
                    VALUES(?,1,1,1,'2026-12-14T12:00:00+00:00')''', (database.name,))
            raw_db = collector.connect(database)
            try:
                second = row('second-record')
                with raw_db:
                    raw_db.execute('INSERT INTO contratacoes VALUES(?,?,?,?,?,?,?)', tuple(second.values()))
            finally:
                raw_db.close()

            worker = PipelineWorker(catalog, [database], lambda: profile)
            imported, complete = worker._import_next(database, profile, 0)

            self.assertEqual(imported, 1)
            self.assertFalse(complete)
            with connect(database, readonly=True) as db:
                self.assertIsNotNone(db.execute(
                    'SELECT 1 FROM records WHERE numero_controle=?', ('second-record',)).fetchone())
                self.assertEqual(db.execute(
                    'SELECT complete FROM import_state WHERE source_db=?', (database.name,)).fetchone()[0], 0)

            imported, complete = worker._import_next(database, profile, 0)
            self.assertEqual(imported, 0)
            self.assertTrue(complete)
            with connect(database, readonly=True) as db:
                self.assertEqual(db.execute(
                    'SELECT complete FROM import_state WHERE source_db=?', (database.name,)).fetchone()[0], 1)

    def test_pipeline_persists_attachments_before_queuing_embedding(self):
        profile = type('Profile', (), {
            'fingerprint': 'profile-test',
            'analyse': lambda self, obj, complement: {'status': 'potential', 'areas': [], 'reason': 'test'},
        })()
        raw = {'orgaoEntidade': {'cnpj': '12345678000190'}, 'anoCompra': 2026, 'sequencialCompra': 42}
        raw_text = json.dumps(raw, ensure_ascii=False)
        row = {'numero_controle': 'test-record', 'data_publicacao': '2026-12-14', 'data_atualizacao': '',
               'modalidade': 1, 'objeto': 'Contratação de serviço', 'dados_json': raw_text,
               'coletado_em': '2026-12-14T12:00:00+00:00'}
        document = {'pncp_document_id': '3', 'file_name': 'edital.txt',
                    'source_url': 'https://pncp.gov.br/api/pncp/v1/arquivo/3',
                    'document_type': 'Edital', 'published_at': '2026-12-14',
                    'content_hash': 'a' * 64, 'extract_status': 'extracted',
                    'text_content': 'Critérios técnicos e requisitos de habilitação.'}

        class FakeProvider:
            embedding_model = 'embedding-test'
            analysis_model = 'analysis-test'

        with tempfile.TemporaryDirectory() as folder:
            catalog = Catalog(Path(folder) / 'catalog.sqlite3')
            catalog.save_related_configuration([{'operator': 'contains', 'value': 'contratação'}])
            catalog.ingest('source.sqlite3', 0, [row], profile)
            with patch('ai_provider.OpenAIProvider', return_value=FakeProvider()):
                worker = PipelineWorker(catalog, [], lambda: profile, ai_enabled=True)
            self.assertEqual(catalog.enqueue_ai_candidates('embedding-test', 'analysis-test'), 1)
            with catalog.read() as db:
                self.assertEqual(db.execute("SELECT kind FROM ai_jobs WHERE status='pending'").fetchone()['kind'], 'documents')
            with patch('pncp_documents.collect', return_value=[document]):
                self.assertTrue(worker.process_ai_job())
            saved = catalog.record('test-record', [])
            self.assertEqual(saved['documentsStatus'], 'completed')
            self.assertEqual(saved['documents'][0]['extract_status'], 'extracted')
            self.assertEqual(catalog.enqueue_ai_candidates('embedding-test', 'analysis-test'), 1)
            embedding_job = catalog.next_ai_job()
            self.assertEqual(embedding_job['kind'], 'embedding')
            self.assertEqual(embedding_job['documents_hash'], catalog.ai_input('test-record')['documents_hash'])

    def test_openai_adapter_refuses_requests_when_disabled(self):
        from ai_provider import OpenAIProvider
        provider = OpenAIProvider(Path('.'), enabled=False)
        with self.assertRaisesRegex(RuntimeError, 'desativadas'):
            provider.embed('texto de teste')
        with self.assertRaisesRegex(RuntimeError, 'desativadas'):
            provider.analyze('instrução', {'objeto': 'teste'})


if __name__ == '__main__':
    unittest.main()
