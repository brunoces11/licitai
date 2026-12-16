import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

from servidor_painel import Profile, Repository


class RepositoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        weights = [6] * 4 + [5] * 4 + [4] * 4 + [3] * 4 + [2] * 14
        blocks = []
        for i, weight in enumerate(weights, 1):
            terms = 'identidade digital; ABIS; autenticação forte' if i == 1 else f'termoexclusivo{i}'
            blocks.append(f'{i:02}. Categoria de teste {i} | Peso de relevância: {weight}%\n'
                          f'    Termos de busca: {terms}.\n    Limite: Confirmar o objeto.\n')
        (self.root / 'PERFIL_INGROUPE.txt').write_text('\n'.join(blocks) + '\nCONFERÊNCIA E USO DOS PESOS\n', encoding='utf-8')
        for name in ['a.sqlite3', 'b.sqlite3']:
            db = sqlite3.connect(self.root / name)
            db.executescript('''CREATE TABLE contratacoes (numero_controle TEXT PRIMARY KEY,
                data_publicacao TEXT, data_atualizacao TEXT, modalidade INTEGER,
                objeto TEXT, dados_json TEXT, coletado_em TEXT);
                CREATE TABLE tarefas (dia TEXT, modalidade INTEGER, concluida INTEGER);''')
            db.execute('INSERT INTO tarefas VALUES (?,1,?)', ('2026-11-20', int(name == 'b.sqlite3')))
            db.commit()
            db.close()
        self.add('a.sqlite3', 'id-1', 'Implantação de identidade digital', updated='2026-11-21')
        self.add('b.sqlite3', 'id-1', 'Identidade digital atualizada', updated='2026-11-23')
        self.add('a.sqlite3', 'id-2', 'Aquisição de sabis e material comum', day='2026-10-01')
        self.add('b.sqlite3', 'id-3', 'Controle de ponto com ABIS', uf='RJ')
        self.add('b.sqlite3', 'id-4', 'Serviço administrativo', complement='Autenticação forte para usuários')
        self.repo = Repository(self.root, ('a.sqlite3', 'b.sqlite3'))
        self.args = {'start': '2026-01-01', 'end': '2026-11-30', 'view': 'all'}
        self.before = self.hashes()

    def add(self, database, key, obj, day='2026-11-20', updated='2026-11-22', uf='SP', complement=''):
        raw = {'objetoCompra': obj, 'informacaoComplementar': complement,
               'orgaoEntidade': {'razaoSocial': 'Órgão Árvore', 'cnpj': '12345678000190'},
               'unidadeOrgao': {'ufSigla': uf, 'municipioNome': 'São Paulo'},
               'anoCompra': 2026, 'sequencialCompra': 42, 'valorTotalEstimado': 0,
               'situacaoCompraNome': 'Anulada', 'dataEncerramentoProposta': '2026-11-19T10:00:00'}
        db = sqlite3.connect(self.root / database)
        db.execute('INSERT INTO contratacoes VALUES (?,?,?,?,?,?,?)',
                   (key, day + 'T12:00:00', updated, 1, obj, json.dumps(raw, ensure_ascii=False), '2026-11-24T10:00:00+00:00'))
        db.commit()
        db.close()

    def hashes(self):
        return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in self.root.glob('*.sqlite3')}

    def tearDown(self):
        self.assertEqual(self.before, self.hashes(), 'Uma consulta modificou as bases originais.')
        self.temp.cleanup()

    def test_unification_chooses_latest_without_duplicates(self):
        self.assertEqual(self.repo.bootstrap()['total'], 4)
        self.assertEqual(self.repo.record('id-1')['object'], 'Identidade digital atualizada')
        self.assertEqual(self.repo.record('id-1')['database'], 'b.sqlite3')
        self.assertEqual(self.repo.days(self.args)['total'], 4)

    def test_readonly_connections(self):
        with self.repo.connection() as (db, _):
            with self.assertRaises(sqlite3.OperationalError):
                db.execute('DELETE FROM main.contratacoes')
            with self.assertRaises(sqlite3.OperationalError):
                db.execute('DELETE FROM base1.contratacoes')

    def test_profile_preserves_evidence_and_boundaries(self):
        p = Profile(self.root / 'PERFIL_INGROUPE.txt')
        self.assertEqual(p.matches('Solicita autenticação forte'), {'01': 'autenticação forte'})
        self.assertEqual(p.matches('Aquisição de sabis'), {})
        self.assertEqual(p.analyse('Controle de ponto com ABIS')['status'], 'insufficient')
        self.assertEqual(p.analyse('ABIS')['status'], 'potential')
        complement_only = p.analyse('Serviço administrativo', 'Autenticação forte para usuários')
        self.assertEqual(complement_only['status'], 'insufficient')
        self.assertIn('apenas na informação complementar', complement_only['reason'])

    def test_exploratory_filter_includes_caution_and_complement(self):
        result = self.repo.days({**self.args, 'view': 'selected'})
        self.assertEqual(result['total'], 3)
        self.assertEqual(self.repo.days({**self.args, 'area': '01'})['total'], 3)
        item = self.repo.record('id-4')
        self.assertEqual(item['areas'][0]['field'], 'Informação complementar')
        self.assertEqual(item['areas'][0]['evidence'], 'Autenticação forte')
        self.assertEqual(self.repo.days({**self.args, 'view': 'direct'})['total'], 0)

    def test_search_and_uf_are_combined_with_period(self):
        self.assertEqual(self.repo.days({**self.args, 'query': 'orgao arvore', 'uf': 'RJ'})['total'], 1)
        self.assertEqual(self.repo.days({**self.args, 'query': "' OR 1=1 --"})['total'], 0)
        self.assertEqual(self.repo.days({**self.args, 'start': '2026-11-20', 'query': 'material'})['total'], 0)

    def test_pagination_and_stable_order(self):
        first = self.repo.records({**self.args, 'limit': '20'})['items']
        rest = self.repo.records({**self.args, 'limit': '20', 'offset': '1'})['items']
        self.assertEqual([r['id'] for r in first[1:]], [r['id'] for r in rest])
        self.assertEqual(len(self.repo.records({**self.args, 'day': '2026-10-01'})['items']), 1)
        monthly = self.repo.records({**self.args, 'start': '2026-11-01', 'end': '2026-11-30', 'limit': '50'})['items']
        self.assertEqual(len(monthly), 3)

    def test_coverage_does_not_imply_continuous_history(self):
        meta = self.repo.bootstrap()
        self.assertEqual(len(meta['ranges']), 2)
        self.assertEqual(meta['pendingDays'], [])  # A segunda base concluiu a mesma modalidade.
        self.assertEqual(meta['week'][0]['coverage'], 'unknown')
        self.assertEqual(meta['week'][-1]['coverage'], 'complete')

    def test_missing_profile_keeps_raw_data_available(self):
        (self.root / 'PERFIL_INGROUPE.txt').unlink()
        self.assertIsNotNone(self.repo.bootstrap()['profileError'])
        self.assertEqual(self.repo.days(self.args)['total'], 4)
        with self.assertRaises(RuntimeError):
            self.repo.days({**self.args, 'view': 'selected'})

    def test_invalid_filters_fail_without_broadening_results(self):
        for changes in [{'start': '2026-02-31'}, {'start': '2026-12-01'}, {'view': 'invented'},
                        {'area': '99'}, {'uf': 'RJJ'}, {'limit': '100000'}, {'offset': '-1'}]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.repo.records({**self.args, **changes})

    def test_detail_keeps_source_values_and_does_not_invent_documents(self):
        item = self.repo.record('id-3')
        self.assertEqual(item['value'], 0)
        self.assertEqual(item['situation'], 'Anulada')
        self.assertEqual(item['officialUrl'], 'https://pncp.gov.br/app/editais/12345678000190/2026/42')
        self.assertNotIn('docs', item)
        self.assertNotIn('score', item)
        self.assertIsNone(self.repo.record('unknown'))


if __name__ == '__main__':
    unittest.main()
