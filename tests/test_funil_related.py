from pathlib import Path
import json
import tempfile
import unittest

from funil_pncp import Catalog, connect
from servidor_painel import Profile


class RelatedFilterTests(unittest.TestCase):
    class Profile:
        fingerprint = 'related-filter-test'

        @staticmethod
        def analyse(obj, complement=''):
            object_text = (obj or '').lower()
            if 'identidade' in object_text:
                return {'status': 'potential', 'areas': [{'id': '01', 'weight': 6, 'evidence': 'identidade'}],
                        'reason': 'Sinal direto no objeto.'}
            if 'identidade' in (complement or '').lower():
                return {'status': 'insufficient', 'areas': [{'id': '01', 'weight': 6, 'evidence': 'identidade'}],
                        'reason': 'Sinal somente na informação complementar.'}
            return {'status': 'pending', 'areas': [], 'reason': 'Nenhum sinal textual encontrado.'}

    @staticmethod
    def row(key, obj, complement='', org='Órgão', city='São Paulo', uf='SP'):
        raw = {
            'objetoCompra': obj, 'informacaoComplementar': complement,
            'orgaoEntidade': {'razaoSocial': org, 'cnpj': '12345678000190'},
            'unidadeOrgao': {'municipioNome': city, 'ufSigla': uf},
        }
        return {'numero_controle': key, 'data_publicacao': '2026-12-14T10:00:00',
                'data_atualizacao': '', 'modalidade': 1, 'objeto': obj,
                'dados_json': json.dumps(raw, ensure_ascii=False),
                'coletado_em': '2026-12-14T10:00:00+00:00'}

    def test_backfill_persists_related_relevant_and_attention_and_gates_ai(self):
        with tempfile.TemporaryDirectory() as folder:
            catalog = Catalog(Path(folder) / 'catalog.sqlite3')
            profile = self.Profile()
            catalog.ingest('pncp.sqlite3', 0, [
                self.row('direct', 'Fornecimento de Identidade Digital'),
                self.row('attention', 'Serviço administrativo', 'Identidade para usuários'),
                self.row('near-miss', 'Identidade digital cancelado'),
                self.row('unrelated', 'Serviço administrativo'),
                self.row('excluded', 'Serviço administrativo cancelado'),
            ], profile)
            config = catalog.save_related_configuration([
                {'operator': 'contains', 'value': 'identidade'},
                {'operator': 'not_contains', 'value': 'cancelado', 'join': 'and'},
            ])
            self.assertTrue(config['configured'])
            self.assertFalse(config['complete'])
            self.assertEqual(catalog.reprocess_related_batch(2), (2, False))
            self.assertEqual(catalog.reprocess_related_batch(2), (2, False))
            self.assertEqual(catalog.reprocess_related_batch(2), (1, False))
            self.assertEqual(catalog.reprocess_related_batch(2), (0, True))
            self.assertTrue(catalog.related_configuration()['complete'])

            with catalog.read() as db:
                statuses = {row['numero_controle']: (row['related_status'], row['relevant_status'])
                            for row in db.execute('SELECT numero_controle,related_status,relevant_status FROM records')}
                evidence = json.loads(db.execute('SELECT related_evidence FROM records WHERE numero_controle=?',
                                                 ('near-miss',)).fetchone()['related_evidence'])
            self.assertEqual(statuses['direct'], ('matched', 'potential'))
            self.assertEqual(statuses['attention'], ('matched', 'insufficient'))
            self.assertEqual(statuses['near-miss'], ('attention', 'potential'))
            self.assertEqual(statuses['unrelated'], ('attention', 'pending'))
            self.assertEqual(statuses['excluded'][0], 'excluded')
            self.assertEqual(evidence, [1])

            daily = catalog.days({'start': '2026-12-14', 'end': '2026-12-14', 'stage': 'base'})['days'][0]
            self.assertEqual((daily['total'], daily['related'], daily['relevant'], daily['attention'], daily['ai']),
                             (5, 2, 3, 2, 0))
            for stage, expected in [('related', 2), ('relevant', 3), ('attention', 2)]:
                where, params, _ = catalog.clauses({'start': '2026-12-14', 'end': '2026-12-14', 'stage': stage})
                with catalog.read() as db:
                    self.assertEqual(db.execute('SELECT count(*) FROM records' + where, params).fetchone()[0], expected)
            where, params, _ = catalog.clauses({'start': '2026-12-14', 'end': '2026-12-14',
                                                'stage': 'relevant', 'classification': 'relevant'})
            with catalog.read() as db:
                self.assertEqual(db.execute('SELECT count(*) FROM records' + where, params).fetchone()[0], 1)

            queued = catalog.enqueue_ai_candidates('embedding-test', 'analysis-test')
            self.assertEqual(queued, 3)
            with catalog.read() as db:
                queued_ids = {row['numero_controle'] for row in db.execute('''
                    SELECT r.numero_controle FROM ai_jobs j JOIN records r ON r.id=j.record_id
                    WHERE j.kind='documents' AND j.status='pending'
                ''')}
            self.assertEqual(queued_ids, {'direct', 'attention', 'near-miss'})
            context = catalog.chat_context('2026-12-14', 'quais são estes registros?', stage='ai',
                                           filters={'query': 'identidade', 'area': '01', 'uf': 'SP'})
            self.assertEqual({item['numero_controle'] for item in context}, {'direct', 'attention', 'near-miss'})
            self.assertEqual(catalog.chat_context('2026-12-14', 'resuma', stage='ai',
                                                  filters={'query': 'termo-inexistente'}), [])
            with self.assertRaises(ValueError):
                catalog.chat_context('2026-12-14', 'resuma', stage='ai', filters={'area': '99'})

            catalog.ingest('pncp.sqlite3', 0, [self.row('new', 'Identidade digital')], profile)
            with catalog.read() as db:
                new = db.execute('SELECT related_status,related_filter_hash FROM records WHERE numero_controle=?', ('new',)).fetchone()
            self.assertEqual(new['related_status'], 'matched')
            self.assertEqual(new['related_filter_hash'], config['signature'])

    def test_saved_search_survives_restart_filter_switch_and_catalog_change(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'catalog.sqlite3'
            catalog = Catalog(path)
            profile = self.Profile()
            catalog.ingest('pncp.sqlite3', 0, [
                self.row('identity', 'Identidade digital'),
                self.row('passport', 'Passaporte eletrônico'),
            ], profile)
            args = {'start': '2026-12-14', 'end': '2026-12-14', 'stage': 'related',
                    'limit': '20', 'offset': '0'}

            catalog.save_related_configuration([
                {'operator': 'contains', 'value': 'identidade'}])
            while not catalog.reprocess_related_batch(10)[1]:
                pass
            first = catalog.records(args, ())
            self.assertEqual([item['id'] for item in first['items']], ['identity'])
            day_args = {'start': '2026-12-14', 'end': '2026-12-14', 'stage': 'base'}
            first_days = catalog.days(day_args)

            restarted = Catalog(path)  # O cache persistente também precisa sobreviver a uma nova instância.
            restarted._records_uncached = lambda *unused: (_ for _ in ()).throw(AssertionError('cache miss'))
            restarted._days_uncached = lambda *unused: (_ for _ in ()).throw(AssertionError('cache miss'))
            self.assertEqual(restarted.records(args, ()), first)
            self.assertEqual(restarted.days(day_args), first_days)

            restarted = Catalog(path)
            restarted.save_related_configuration([{'operator': 'contains', 'value': 'passaporte'}])
            while not restarted.reprocess_related_batch(10)[1]:
                pass
            self.assertEqual([item['id'] for item in restarted.records(args, ())['items']], ['passport'])

            restarted.save_related_configuration([{'operator': 'contains', 'value': 'identidade'}])
            self.assertEqual(restarted.records(args, ()), first)

            restarted.ingest('pncp.sqlite3', 0, [self.row('new', 'Identidade digital')], profile)
            while not restarted.reprocess_related_batch(10)[1]:
                pass
            refreshed = restarted.records(args, ())
            self.assertEqual({item['id'] for item in refreshed['items']}, {'identity', 'new'})

    def test_month_period_aggregates_counts_report_and_chat_scope(self):
        with tempfile.TemporaryDirectory() as folder:
            catalog = Catalog(Path(folder) / 'catalog.sqlite3')
            profile = self.Profile()
            first = self.row('nov-15', 'Identidade digital')
            first['data_publicacao'] = '2026-11-15T10:00:00'
            second = self.row('nov-28', 'Identidade civil')
            second['data_publicacao'] = '2026-11-28T10:00:00'
            catalog.ingest('pncp.sqlite3', 0, [first, second], profile)
            catalog.save_related_configuration([{'operator': 'contains', 'value': 'identidade'}])
            while True:
                _, complete = catalog.reprocess_related_batch(10)
                if complete:
                    break
            with connect(catalog.path) as db:
                db.execute('''UPDATE records SET llm_status='completed',llm_classification='highlight',
                    llm_score=95,llm_summary='Análise concluída.' WHERE numero_controle=?''', ('nov-15',))
                db.execute('''UPDATE records SET llm_status='completed',llm_classification='attention',
                    llm_score=82,llm_summary='Revisão necessária.' WHERE numero_controle=?''', ('nov-28',))

            monthly = catalog.days({'start': '2026-11-01', 'end': '2026-11-30', 'stage': 'base'})
            totals = {key: sum(day[key] for day in monthly['days'])
                      for key in ('total', 'related', 'relevant', 'ai')}
            self.assertEqual(totals, {'total': 2, 'related': 2, 'relevant': 2, 'ai': 2})
            report = catalog.ai_report(start='2026-11-01', end='2026-11-30')
            self.assertEqual((report['total'], report['analyzed'], report['pending']), (2, 2, 0))
            self.assertEqual([item['id'] for item in report['items']], ['nov-15', 'nov-28'])
            first_page = catalog.ai_report(start='2026-11-01', end='2026-11-30', limit=1, offset=0)
            second_page = catalog.ai_report(start='2026-11-01', end='2026-11-30', limit=1, offset=1)
            self.assertEqual([item['id'] for item in first_page['items']], ['nov-15'])
            self.assertEqual([item['id'] for item in second_page['items']], ['nov-28'])
            with self.assertRaises(ValueError):
                catalog.ai_report(start='2026-11-01', end='2026-11-30', limit=51)
            context = catalog.chat_context('2026-11-01', 'resuma novembro', stage='ai',
                                           period_end='2026-11-30')
            self.assertEqual({item['numero_controle'] for item in context}, {'nov-15', 'nov-28'})

            scope = Catalog._period_key('2026-11-01', '2026-11-30')
            conversation_id = 'a' * 32
            catalog.save_chat_exchange(conversation_id, scope, 'Pergunta', 'Resposta', {'period': scope})
            self.assertEqual(catalog.chat_history(conversation_id, scope)[-1]['content'], 'Resposta')
            self.assertEqual(catalog.chat_history(conversation_id, '2026-11-01'), [])

    def test_condition_expression_is_accent_insensitive_and_left_to_right(self):
        conditions = [
            {'operator': 'contains', 'value': 'identidade'},
            {'operator': 'contains', 'value': 'passaporte', 'join': 'or'},
            {'operator': 'not_contains', 'value': 'cancelado', 'join': 'and'},
        ]
        self.assertTrue(Catalog.matches_related(('Aquisição de IDENTIDADE', '', '', '', ''), conditions))
        self.assertTrue(Catalog.matches_related(('Serviço de passaporte', '', '', '', ''), conditions))
        self.assertFalse(Catalog.matches_related(('Identidade de passaporte cancelado', '', '', '', ''), conditions))
        self.assertFalse(Catalog.matches_related(('identidades digitais', '', '', '', ''), conditions))
        with self.assertRaises(ValueError):
            Catalog.validate_related_conditions([{'operator': 'contains', 'value': ''}])
        with self.assertRaises(ValueError):
            Catalog.validate_related_conditions([{'operator': 'regex', 'value': 'identidade'}])

    def test_profile_limits_keep_incidental_nfc_and_unit_certificate_in_attention(self):
        profile = Profile(Path(__file__).resolve().parents[1] / 'PERFIL_INGROUPE.txt')
        incidental_nfc = profile.analyse('Aquisição de NFC')
        contextual_credential = profile.analyse('Identidade digital com credencial verificável NFC')
        unit_certificate = profile.analyse('Fornecimento de certificado digital unitário para assinatura do contador')
        self.assertEqual(incidental_nfc['status'], 'insufficient')
        self.assertIn('sem contexto explícito', incidental_nfc['reason'])
        self.assertEqual(contextual_credential['status'], 'potential')
        self.assertEqual(unit_certificate['status'], 'insufficient')
        self.assertIn('Certificado unitário', unit_certificate['reason'])


if __name__ == '__main__':
    unittest.main()
