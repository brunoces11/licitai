"""Painel local do PNCP: leitura das bases existentes, sem executar o coletor."""

import argparse
from collections import OrderedDict
from contextlib import contextmanager
import datetime as dt
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
import threading
import unicodedata
import uuid
from urllib.parse import parse_qs, urlsplit

import coletor_pncp as collector
from funil_pncp import Catalog, PipelineWorker


ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get('INGROUP_DATA_DIR', ROOT)).resolve()
DATABASES = ('pncp.sqlite3',)
DATABASE_PATHS = tuple(DATA_DIR / name for name in DATABASES)
STATES = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split()
COLLECTOR_FIRST_DAY = dt.date(2026, 11, 21)
COLLECTOR_DATABASE = DATA_DIR / 'pncp.sqlite3'
COLLECTOR_LOG = DATA_DIR / 'coletor_pncp.log'
FUNNEL_DATABASE = DATA_DIR / 'pncp.sqlite3'
LOG = logging.getLogger('painel.coletor')


def normal(value):
    return ''.join(c for c in unicodedata.normalize('NFD', str(value or ''))
                   if not unicodedata.combining(c)).lower()


class Profile:
    """Busca exploratória; correspondência de termos não confirma aderência."""

    def __init__(self, path):
        text = path.read_text(encoding='utf-8-sig')
        self.fingerprint = hashlib.sha256(text.encode('utf-8')).hexdigest()
        pattern = r'(?m)^(\d{2})\. (.+?) \| Peso de relevância: (\d+)%\s*\n(.*?)(?=^\d{2}\. |^CONFERÊNCIA E USO DOS PESOS)'
        self.categories = []
        self.trie = {}
        for number, title, weight, body in re.findall(pattern, text, re.S | re.M):
            terms = re.search(r'Termos de busca: (.+)', body)
            limit = re.search(r'Limite: (.+)', body)
            if not terms or not limit:
                raise ValueError('Categoria do perfil sem termos ou limites.')
            category = {'id': number, 'title': title, 'weight': int(weight),
                        'terms': terms[1].rstrip('.').split('; '), 'limit': limit[1]}
            self.categories.append(category)
            for term in category['terms']:
                node = self.trie
                for word in re.findall(r'\w+', normal(term)):
                    node = node.setdefault(word, {})
                node.setdefault(None, []).append(number)
        weights = [c['weight'] for c in self.categories]
        if ([c['id'] for c in self.categories] != [f'{i:02}' for i in range(1, 31)]
                or sum(weights) != 100 or min(weights) <= 0 or max(weights) > 3 * min(weights)):
            raise ValueError('Perfil inválido: conferir as 30 categorias e seus pesos.')
        self.by_id = {c['id']: c for c in self.categories}

    def matches(self, text):
        # Os offsets vêm do texto original, para a evidência nunca ser inventada.
        words = list(re.finditer(r'\w+', text or '', re.UNICODE))
        tokens = [normal(w[0]) for w in words]
        found = {}
        for start in range(len(tokens)):
            node = self.trie
            for end in range(start, len(tokens)):
                node = node.get(tokens[end])
                if node is None:
                    break
                for number in node.get(None, []):
                    found.setdefault(number, (text or '')[words[start].start():words[end].end()])
        return found

    def has_signal(self, text, area=''):
        tokens = re.findall(r'\w+', normal(text))
        for start, token in enumerate(tokens):
            node = self.trie.get(token)
            if node is None:
                continue
            for end in range(start, len(tokens)):
                if end != start:
                    node = node.get(tokens[end])
                    if node is None:
                        break
                terminal = node.get(None, [])
                if area in terminal if area else bool(terminal):
                    return True
        return False

    def analyse(self, text, complement=''):
        matches = self.matches(text)
        extra = self.matches(complement)
        areas = [{'id': key, 'title': self.by_id[key]['title'],
                  'weight': self.by_id[key]['weight'], 'evidence': evidence,
                  'field': 'Objeto' if key in matches else 'Informação complementar'}
                 for key, evidence in (matches | {k: v for k, v in extra.items() if k not in matches}).items()]
        context = normal(f'{text or ""} {complement or ""}')
        caution = bool(re.search(r'relogio[s]? de ponto|controle de ponto|registro de ponto|'
                                 r'catraca|fechadura|frequencia facial|videomonitoramento|'
                                 r'licitante.{0,80}(certificado|assinatura)|'
                                 r'(certificado|assinatura).{0,80}(licitante|proponente)', context))
        caution_reason = 'Sinal textual com ressalva de escopo; revisar antes de considerar aderente.'
        area_ids = {area['id'] for area in areas}
        credential_context = bool(re.search(
            r'verifiable credentials?|credenciais verificaveis|mdoc|mdl|openid4vci|openid4vp|sd-jwt vc|'
            r'verificador|verifier|credencial|credential|emissor|issuer|identidade digital|carteira de identidade',
            context))
        technical_credential_hint = bool(re.search(r'\b(nfc|ble)\b|qr autenticado', context))
        if '13' in area_ids and technical_credential_hint and not credential_context:
            caution = True
            caution_reason = ('Tecnologia NFC/BLE/QR sem contexto explícito de credencial verificável; '
                              'validar a finalidade antes de considerar aderente.')
        if '07' in area_ids and re.search(
                r'certificado(?:s)?(?:\W+\w+){0,6}\W+(?:unitari[oa]s?|baixo valor|baixo custo)|'
                r'(?:unitari[oa]s?|baixo valor|baixo custo)(?:\W+\w+){0,6}\W+certificado(?:s)?', context):
            caution = True
            caution_reason = ('Certificado unitário ou de baixo valor segue ressalva do perfil; '
                              'confirmar se integra uma infraestrutura estratégica.')
        # Sinal no objeto sem ressalva é evidência direta; sinal apenas no
        # complemento, ou acompanhado de ressalva conhecida, exige revisão.
        direct = bool(matches)
        status = ('insufficient' if caution or not direct else 'potential') if areas else 'pending'
        reason = ('Nenhum termo do perfil localizado; não avançou na triagem textual.' if not areas else
                  caution_reason if caution else
                  'Sinal localizado apenas na informação complementar; revisar o contexto do objeto.' if not direct else
                  'Sinal textual direto no objeto; conferir os limites da categoria e os documentos.')
        return {'status': status,
                'areas': areas,
                'reason': reason}


class Repository:
    def __init__(self, root=ROOT, databases=DATABASES, catalog=None, pipeline_status=None):
        self.root = Path(root)
        self.paths = [self.root / name for name in databases]
        self.catalog = catalog
        self.pipeline_status = pipeline_status or (lambda: {'state': 'offline', 'message': 'Funil não iniciado.'})
        self.cache = OrderedDict()
        self.lock = threading.Lock()

    def fingerprint(self):
        files = self.paths + [Path(str(p) + '-wal') for p in self.paths]
        files.append(self.root / 'PERFIL_INGROUPE.txt')
        return tuple((str(p), p.stat().st_size, p.stat().st_mtime_ns) for p in files if p.exists())

    @contextmanager
    def connection(self):
        paths = [p for p in self.paths if p.is_file()]
        if not paths:
            raise RuntimeError('Nenhuma base de coleta disponível.')
        db = sqlite3.connect(paths[0].as_uri() + '?mode=ro', uri=True, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            for i, path in enumerate(paths[1:], 1):
                db.execute(f'ATTACH DATABASE ? AS base{i}', (path.as_uri() + '?mode=ro',))
            db.execute('PRAGMA temp_store=MEMORY')
            db.execute('PRAGMA query_only=ON')
            db.create_function('normal', 1, normal, deterministic=True)
            # Uma única transação mantém as contagens e os resultados na mesma leitura.
            db.execute('BEGIN')
            yield db, paths
        finally:
            db.close()

    @staticmethod
    def unified(paths, columns='c.*', bounded=False):
        selects = []
        names = ['main'] + [f'base{i}' for i in range(1, len(paths))]
        for i, name in enumerate(names):
            conditions = ['c.data_publicacao >= :source_lower AND c.data_publicacao < :source_upper'] if bounded else []
            for j, other in enumerate(names):
                if i == j:
                    continue
                conditions.append(f'''NOT EXISTS (SELECT 1 FROM {other}.contratacoes newer
                    WHERE newer.numero_controle=c.numero_controle
                    AND (coalesce(newer.data_atualizacao,''), newer.coletado_em, {j})
                      > (coalesce(c.data_atualizacao,''), c.coletado_em, {i}))''')
            selects.append(f"SELECT {columns}, {i} AS source_index FROM {name}.contratacoes c"
                           + (' WHERE ' + ' AND '.join(conditions) if conditions else ''))
        return 'WITH registros AS (' + ' UNION ALL '.join(selects) + ') '

    def profile(self):
        try:
            return Profile(self.root / 'PERFIL_INGROUPE.txt')
        except (OSError, ValueError) as error:
            raise RuntimeError('Perfil indisponível ou inválido. Busca por áreas suspensa.') from error

    def bootstrap(self):
        if self.catalog:
            profile_error = None
            try:
                categories = self.profile().categories
            except RuntimeError as error:
                categories = []
                profile_error = str(error)
            return self.catalog.bootstrap(categories, STATES, self.pipeline_status(), profile_error, self.paths)
        key = ('bootstrap', self.fingerprint())
        with self.lock:
            if key in self.cache:
                return self.cache[key]
        with self.connection() as (db, paths):
            prefix = self.unified(paths, 'c.numero_controle, c.data_publicacao, c.coletado_em')
            dates = [dict(r) for r in db.execute(prefix + '''SELECT substr(data_publicacao,1,10) date,
                count(*) total, max(coletado_em) lastCollected FROM registros GROUP BY date ORDER BY date''')]
            valid_dates = [r for r in dates if r['date']]
            meta = {'total': sum(r['total'] for r in dates),
                    'first': valid_dates[0]['date'] if valid_dates else None,
                    'last': valid_dates[-1]['date'] if valid_dates else None,
                    'lastCollected': max((r['lastCollected'] for r in dates), default=None)}
            if not meta['last']:
                raise RuntimeError('As bases não contêm publicações com data válida.')
            sources = []
            tasks = {}
            for i, path in enumerate(paths):
                name = 'main' if i == 0 else f'base{i}'
                sources.append({'name': path.name, **dict(db.execute(f'''SELECT count(*) total,
                    min(substr(data_publicacao,1,10)) first, max(substr(data_publicacao,1,10)) last,
                    max(coletado_em) lastCollected FROM {name}.contratacoes''').fetchone())})
                for row in db.execute(f'SELECT dia, modalidade, concluida FROM {name}.tarefas'):
                    key = (row['dia'], row['modalidade'])
                    tasks[key] = max(tasks.get(key, 0), row['concluida'])
            pending_days = sorted({day for (day, _), done in tasks.items() if not done})
            covered_days = {day for day, _ in tasks}
            dates = valid_dates
            totals = {r['date']: r['total'] for r in dates}
            latest = dt.date.fromisoformat(meta['last'])
            week = []
            for ago in range(6, -1, -1):
                day = (latest - dt.timedelta(days=ago)).isoformat()
                week.append({'date': day, 'total': totals.get(day, 0),
                             'coverage': 'partial' if day in pending_days else 'complete' if day in covered_days else 'unknown'})
            ranges = []
            for row in dates:
                day = row['date']
                if ranges and dt.date.fromisoformat(day) == dt.date.fromisoformat(ranges[-1]['end']) + dt.timedelta(days=1):
                    ranges[-1]['end'] = day
                else:
                    ranges.append({'start': day, 'end': day})
            profile_error = None
            try:
                categories = self.profile().categories
            except RuntimeError as error:
                categories, profile_error = [], str(error)
            result = {**meta, 'sources': sources, 'ranges': ranges, 'pendingDays': pending_days,
                    'defaultStart': max(meta['first'], (latest - dt.timedelta(days=14)).isoformat()),
                    'week': week, 'latestTotal': totals[meta['last']], 'categories': categories,
                    'profileError': profile_error,
                    'states': sorted(STATES)}
        with self.lock:
            self.cache[key] = result
        return result

    def filters(self, db, args):
        start, end = args.get('start', ''), args.get('end', '')
        try:
            first = dt.date.fromisoformat(start)
            finish = dt.date.fromisoformat(end)
            upper = (finish + dt.timedelta(days=1)).isoformat()
        except (ValueError, OverflowError):
            raise ValueError('Informe um período válido.') from None
        if first > finish:
            raise ValueError('A data inicial deve ser anterior ou igual à final.')
        view, area, uf = args.get('view', 'all'), args.get('area', ''), args.get('uf', '')
        if view not in ('all', 'selected', 'direct'):
            raise ValueError('Seleção inválida.')
        if uf and uf not in STATES:
            raise ValueError('UF inválida.')
        query = args.get('query', '').strip()
        if len(query) > 200:
            raise ValueError('A busca deve ter até 200 caracteres.')
        clauses = ['data_publicacao >= :start', 'data_publicacao < :upper']
        params = {'start': first.isoformat(), 'upper': upper,
                  'source_lower': first.isoformat(), 'source_upper': upper}
        if query:
            clauses.append("instr(normal(coalesce(objeto,'') || ' ' || numero_controle || ' ' || coalesce(json_extract(dados_json,'$.orgaoEntidade.razaoSocial'),'') || ' ' || coalesce(json_extract(dados_json,'$.unidadeOrgao.municipioNome'),'')), :query) > 0")
            params['query'] = normal(query)
        if uf:
            clauses.append("json_extract(dados_json,'$.unidadeOrgao.ufSigla') = :uf")
            params['uf'] = uf
        if area or view == 'selected':
            profile = self.profile()
            if area and area not in profile.by_id:
                raise ValueError('Área do perfil inválida.')
            def has_signal(obj, complement):
                return int(profile.has_signal(obj or '', area) or profile.has_signal(complement or '', area))
            db.create_function('has_signal', 2, has_signal, deterministic=True)
            clauses.append("has_signal(objeto, coalesce(json_extract(dados_json,'$.informacaoComplementar'),'')) = 1")
        if view == 'direct':
            # Nenhuma validação documental foi feita nesta etapa.
            clauses.append('0')
        return ' WHERE ' + ' AND '.join(clauses), params

    def days(self, args):
        if self.catalog:
            if args.get('uf') and args['uf'] not in STATES:
                raise ValueError('UF inválida.')
            result = self.catalog.days(args)
            key = (self.fingerprint(), tuple(sorted(args.items())))
            with self.lock:
                self.cache[key] = result
            return result

        key = (self.fingerprint(), tuple(sorted(args.items())))
        with self.lock:
            if key in self.cache:
                return self.cache[key]
        with self.connection() as (db, paths):
            where, params = self.filters(db, args)
            columns = 'c.numero_controle, c.data_publicacao'
            if any(args.get(k) for k in ('query', 'area', 'uf')) or args.get('view') == 'selected':
                columns += ', c.objeto, c.dados_json'
            days = [dict(r) for r in db.execute(self.unified(paths, columns, bounded=True) + '''SELECT
                substr(data_publicacao,1,10) date, count(*) total FROM registros''' + where
                + ' GROUP BY date ORDER BY date DESC', params)]
            result = {'days': days, 'total': sum(r['total'] for r in days)}
        with self.lock:
            self.cache[key] = result
            while len(self.cache) > 24:
                self.cache.popitem(last=False)
        return result

    def funnel_configuration(self):
        if not self.catalog:
            return {'prompt': '', 'threshold': 80, 'aiEnabled': False}
        configuration = self.catalog.configuration()
        configuration['aiEnabled'] = bool(self.pipeline_status().get('ai_enabled', False))
        return configuration

    def related_configuration(self):
        if not self.catalog:
            return {'conditions': [], 'configured': False, 'matched': 0, 'total': 0, 'cursor': 0, 'complete': True}
        return self.catalog.related_configuration()

    def ai_report(self, day=None, start=None, end=None, filters=None, limit=50, offset=0):
        if not self.catalog:
            raise RuntimeError('Catálogo local indisponível.')
        return self.catalog.ai_report(day, start, end, filters, limit, offset)

    def chat_history(self, conversation_id, day):
        if not self.catalog:
            return []
        return self.catalog.chat_history(conversation_id, day)

    def records(self, args):
        if self.catalog:
            if args.get('uf') and args['uf'] not in STATES:
                raise ValueError('UF inválida.')
            return self.catalog.records(args, self.paths)
        try:
            limit, offset = int(args.get('limit', '20')), int(args.get('offset', '0'))
        except ValueError:
            raise ValueError('Paginação inválida.') from None
        if limit not in (20, 50, 100) or offset < 0:
            raise ValueError('Paginação inválida.')
        with self.connection() as (db, paths):
            where, params = self.filters(db, args)
            day = args.get('day')
            if day:
                try:
                    single_day = dt.date.fromisoformat(day)
                except ValueError:
                    raise ValueError('Dia inválido.') from None
                params['source_lower'] = max(params['source_lower'], single_day.isoformat())
                params['source_upper'] = min(params['source_upper'], (single_day + dt.timedelta(days=1)).isoformat())
            rows = db.execute(self.unified(paths, bounded=True) + 'SELECT * FROM registros' + where
                              + ' ORDER BY data_publicacao DESC, numero_controle LIMIT :limit OFFSET :offset',
                              params | {'limit': limit, 'offset': offset})
            try:
                profile = self.profile()
            except RuntimeError:
                profile = None
            return {'items': [self.present(row, paths, profile) for row in rows]}

    def record(self, key):
        if not key or len(key) > 100:
            raise ValueError('Identificação inválida.')
        if self.catalog:
            return self.catalog.record(key, self.paths)
        with self.connection() as (db, paths):
            row = db.execute(self.unified(paths) + 'SELECT * FROM registros WHERE numero_controle=?', (key,)).fetchone()
            if not row:
                return None
            try:
                profile = self.profile()
            except RuntimeError:
                profile = None
            return self.present(row, paths, profile)

    @staticmethod
    def present(row, paths, profile):
        raw = json.loads(row['dados_json'])
        unit, org = raw.get('unidadeOrgao') or {}, raw.get('orgaoEntidade') or {}
        obj, complement = row['objeto'] or '', raw.get('informacaoComplementar') or ''
        analysis = profile.analyse(obj, complement) if profile else {
            'status': 'pending', 'areas': [], 'reason': 'Perfil indisponível; análise pendente.'}
        cnpj, year, sequence = str(org.get('cnpj') or ''), str(raw.get('anoCompra') or ''), str(raw.get('sequencialCompra') or '')
        official = f'https://pncp.gov.br/app/editais/{cnpj}/{year}/{sequence}' if (
            re.fullmatch(r'\d{14}', cnpj) and year.isdigit() and sequence.isdigit()) else None
        return {'id': row['numero_controle'], 'day': (row['data_publicacao'] or '')[:10],
                'title': obj or 'Objeto não informado', 'object': obj, 'complement': complement,
                'org': org.get('razaoSocial') or 'Não informado',
                'city': unit.get('municipioNome') or 'Não informado', 'uf': unit.get('ufSigla') or '—',
                'value': raw.get('valorTotalEstimado'), 'valueType': 'Estimado na coleta',
                'deadline': raw.get('dataEncerramentoProposta'), 'situation': raw.get('situacaoCompraNome') or 'Não informada',
                'modality': raw.get('modalidadeNome') or 'Não informada',
                'updated': row['data_atualizacao'], 'collected': row['coletado_em'],
                'database': paths[row['source_index']].name, 'officialUrl': official,
                'originUrl': raw.get('linkSistemaOrigem'), 'processUrl': raw.get('linkProcessoEletronico'),
                **analysis}


class Handler(SimpleHTTPRequestHandler):
    repository = None
    supervisor = None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT / 'panel'), **kwargs)

    def json_response(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlsplit(self.path)
        if not url.path.startswith('/api/'):
            path = Path(self.translate_path(url.path)).resolve()
            if not path.is_relative_to((ROOT / 'panel').resolve()) or path.is_dir() and url.path != '/':
                self.send_error(404)
                return
            super().do_GET()
            return
        args = {key: values[-1] for key, values in parse_qs(url.query, keep_blank_values=True).items()}
        try:
            if url.path == '/api/bootstrap':
                result = self.repository.bootstrap()
            elif url.path == '/api/days':
                result = self.repository.days(args)
            elif url.path == '/api/records':
                result = self.repository.records(args)
            elif url.path == '/api/record':
                result = self.repository.record(args.get('id'))
                if result is None:
                    self.json_response({'error': 'Registro não encontrado.'}, 404)
                    return
            elif url.path == '/api/collector':
                result = self.supervisor.status() if self.supervisor else {
                    'state': 'offline', 'message': 'Supervisão do coletor indisponível.'}
            elif url.path == '/api/pipeline':
                result = self.repository.pipeline_status()
            elif url.path == '/api/funnel-config':
                result = self.repository.funnel_configuration()
            elif url.path == '/api/related-config':
                result = self.repository.related_configuration()
            elif url.path == '/api/ai-report':
                result = self.repository.ai_report(
                    day=args.get('day'), start=args.get('start'), end=args.get('end'),
                    filters={key: args.get(key, '') for key in ('query', 'uf', 'area')},
                    limit=args.get('limit', 50), offset=args.get('offset', 0))
            elif url.path == '/api/ai-chat':
                day, conversation_id = args.get('day'), args.get('conversationId', '')
                start = end = day if day else None
                if not day:
                    start, end = args.get('start'), args.get('end')
                self.repository.catalog._period_bounds(start, end)
                scope = self.repository.catalog._period_key(start, end)
                if conversation_id and not re.fullmatch(r'[a-f0-9]{32}', conversation_id):
                    raise ValueError('Identificador da conversa inválido.')
                result = {'day': day, 'start': start, 'end': end, 'conversationId': conversation_id,
                          'messages': self.repository.chat_history(conversation_id, scope) if conversation_id else [],
                          'aiEnabled': bool(self.repository.pipeline_status().get('ai_enabled', False))}
            else:
                self.json_response({'error': 'Rota não encontrada.'}, 404)
                return
            self.json_response(result)
        except ValueError as error:
            self.json_response({'error': str(error)}, 400)
        except RuntimeError as error:
            self.json_response({'error': str(error)}, 503)
        except (sqlite3.Error, OSError, KeyError, TypeError):
            self.log_error('Não foi possível consultar a base nesta solicitação.')
            self.json_response({'error': 'Falha na leitura das bases. Tente novamente.'}, 503)

    def do_POST(self):
        url = urlsplit(self.path)
        if url.path not in {'/api/collector/pause', '/api/collector/resume',
                            '/api/funnel-config', '/api/related-config', '/api/ai-chat'}:
            self.json_response({'error': 'Rota não encontrada.'}, 404)
            return
        origin = self.headers.get('Origin')
        allowed_origin = f'http://{self.headers.get("Host", "")}'
        if origin and origin != allowed_origin:
            self.json_response({'error': 'Origem não autorizada.'}, 403)
            return
        if url.path in {'/api/funnel-config', '/api/related-config', '/api/ai-chat'}:
            try:
                length = int(self.headers.get('Content-Length', '0'))
                max_length = 16000 if url.path == '/api/ai-chat' else 12000
                if length < 1 or length > max_length:
                    raise ValueError('Tamanho de configuração inválido.')
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise ValueError('Configuração inválida.')
                if url.path == '/api/funnel-config':
                    result = self.repository.catalog.save_configuration(body.get('prompt'), body.get('threshold'))
                    result['aiEnabled'] = bool(self.repository.pipeline_status().get('ai_enabled', False))
                elif url.path == '/api/related-config':
                    result = self.repository.catalog.save_related_configuration(body.get('conditions'))
                else:
                    status = self.repository.pipeline_status()
                    if not status.get('ai_enabled'):
                        self.json_response({'error': 'Chamadas de IA estão desativadas no servidor.'}, 503)
                        return
                    question = body.get('question')
                    if not isinstance(question, str) or not question.strip() or len(question) > 4000:
                        raise ValueError('A pergunta deve ter de 1 a 4.000 caracteres.')
                    day = body.get('day')
                    if day:
                        start = end = day
                    else:
                        start, end = body.get('start'), body.get('end')
                    self.repository.catalog._period_bounds(start, end)
                    scope = self.repository.catalog._period_key(start, end)
                    raw_context = body.get('context') if isinstance(body.get('context'), dict) else {}
                    stage = raw_context.get('stage', 'ai')
                    if stage not in ('data', 'related', 'relevant', 'attention', 'ai'):
                        raise ValueError('A aba informada é inválida.')
                    selected_id = raw_context.get('recordId')
                    if selected_id is not None and (not isinstance(selected_id, str) or len(selected_id) > 100):
                        raise ValueError('O registro selecionado é inválido.')
                    conversation_id = body.get('conversationId') or uuid.uuid4().hex
                    if not isinstance(conversation_id, str) or not re.fullmatch(r'[a-f0-9]{32}', conversation_id):
                        raise ValueError('Identificador da conversa inválido.')
                    filters = raw_context.get('filters') if isinstance(raw_context.get('filters'), dict) else {}
                    filters = {key: str(filters.get(key, ''))[:200] for key in ('query', 'start', 'end', 'area', 'uf')}
                    records = self.repository.catalog.chat_context(start, question.strip(), selected_id, stage,
                                                                   filters=filters, period_end=end)
                    if selected_id and not records:
                        raise ValueError('O registro selecionado não pertence ao período ou à aba atual.')
                    focus = raw_context.get('focus')
                    focus = focus[:80] if isinstance(focus, str) else ''
                    pointer = raw_context.get('pointer')
                    pointer = pointer[:160] if isinstance(pointer, str) else ''
                    ui_context = {'day': start, 'period': {'start': start, 'end': end}, 'stage': stage, 'focus': focus,
                                  'pointer': pointer,
                                  'caret': raw_context.get('caret') if type(raw_context.get('caret')) is int else None,
                                  'filters': filters, 'question': question.strip(), 'records': records}
                    history = self.repository.catalog.chat_history(conversation_id, scope)
                    prompt = self.repository.catalog.configuration()['prompt']
                    provider = getattr(self, 'ai_provider', None)
                    if provider is None:
                        raise RuntimeError('Provedor de IA indisponível.')
                    answer = provider.chat(prompt, history, ui_context)
                    self.repository.catalog.save_chat_exchange(conversation_id, scope,
                                                               question.strip(), answer, ui_context)
                    result = {'conversationId': conversation_id, 'answer': answer, 'start': start, 'end': end}
                self.json_response(result)
            except (ValueError, json.JSONDecodeError) as error:
                self.json_response({'error': str(error)}, 400)
            except RuntimeError as error:
                self.json_response({'error': str(error)}, 503)
            return
        if not self.supervisor:
            self.json_response({'error': 'Supervisão do coletor indisponível.'}, 503)
            return
        try:
            result = (self.supervisor.pause() if url.path.endswith('/pause')
                      else self.supervisor.resume())
            self.json_response(result)
        except RuntimeError as error:
            self.json_response({'error': str(error)}, 503)


class CollectorSupervisor:
    """Mantém um coletor único ativo enquanto o servidor do painel estiver ativo."""

    def __init__(self, database=COLLECTOR_DATABASE, first_day=COLLECTOR_FIRST_DAY,
                 monitor_interval=30, cycle_interval=3600, retry_interval=60):
        self.database = Path(database)
        self.first_day = first_day
        self.monitor_interval = monitor_interval
        self.cycle_interval = cycle_interval
        self.retry_interval = retry_interval
        self._stop = threading.Event()
        self._worker_stop = threading.Event()
        self._paused = threading.Event()
        self._status_lock = threading.RLock()
        self._status = {
            'state': 'offline', 'message': 'Coletor aguardando inicialização.',
            'day': None, 'modality': None, 'page': None, 'pages': None,
            'last_success': None, 'last_error': None, 'retry_in_seconds': None,
            'updated_at': dt.datetime.now(dt.timezone.utc).isoformat(),
        }
        self._monitor = None
        self._worker = None

    def _update(self, **fields):
        with self._status_lock:
            self._status.update(fields)
            self._status['updated_at'] = dt.datetime.now(dt.timezone.utc).isoformat()

    def status(self):
        with self._status_lock:
            result = dict(self._status)
            result['worker_alive'] = bool(self._worker and self._worker.is_alive())
            result['paused'] = self._paused.is_set()
            return result

    def start(self):
        with self._status_lock:
            if self._monitor and self._monitor.is_alive():
                return
            self._stop.clear()
            self._worker_stop.clear()
            if self._paused.is_set():
                self._update(state='offline', message='Coletor pausado para preenchimento.')
            else:
                self._update(state='iniciando', message='Iniciando monitoramento do coletor.',
                             last_error=None)
            self._monitor = threading.Thread(target=self._monitor_loop,
                                             name='pncp-monitor', daemon=True)
            self._monitor.start()

    def pause(self):
        self._paused.set()
        self._worker_stop.set()
        worker = self._worker
        if worker and worker is not threading.current_thread():
            worker.join(timeout=70)
        if worker and worker.is_alive():
            self._update(state='erro', message='O coletor não confirmou a pausa; o preenchimento não pode iniciar.',
                         last_error='Worker ainda ativo após 70 segundos.')
            raise RuntimeError('O coletor contínuo ainda está ativo; o preenchimento não foi iniciado.')
        self._update(state='offline', message='Coletor contínuo pausado para preenchimento.',
                     retry_in_seconds=None, last_error=None)
        return self.status()

    def resume(self):
        self._paused.clear()
        self._worker_stop.clear()
        self._update(state='iniciando', message='Retomada do coletor contínuo solicitada.',
                     retry_in_seconds=None, last_error=None)
        return self.status()

    def stop(self):
        self._stop.set()
        self._worker_stop.set()
        monitor = self._monitor
        worker = self._worker
        if monitor and monitor is not threading.current_thread():
            monitor.join(timeout=self.monitor_interval + 5)
        if worker and worker is not threading.current_thread():
            worker.join(timeout=70)
        self._update(state='offline', message='Servidor encerrado; coletor parado.')

    def _monitor_loop(self):
        while not self._stop.is_set():
            if self._paused.is_set():
                self._update(state='offline', message='Coletor contínuo pausado para preenchimento.')
                self._stop.wait(self.monitor_interval)
                continue
            worker = self._worker
            if worker is None or not worker.is_alive():
                self._update(state='iniciando', message='Iniciando ou recuperando o worker do coletor.',
                             last_error=None)
                self._worker = threading.Thread(target=self._run_worker,
                                                name='pncp-coletor', daemon=True)
                self._worker.start()
            self._stop.wait(self.monitor_interval)

    def _run_worker(self):
        lock_file = None
        db = None
        sleep_state = None
        client = None
        try:
            while not self._worker_stop.is_set() and not self._stop.is_set():
                try:
                    if lock_file is None:
                        lock_file = collector.acquire_lock(str(self.database.resolve()) + '.lock')
                    if db is None:
                        db = collector.connect(self.database)
                    if sleep_state is None:
                        sleep_state = collector.prevent_sleep()
                    if client is None:
                        client = collector.Client(db, stop_event=self._worker_stop, on_status=self._update)
                        self._update(state='coletando',
                                     message=f'Coleta retomada a partir de {self.first_day.isoformat()}.',
                                     day=self.first_day.isoformat(), last_error=None)
                    today = dt.datetime.now(collector.BRAZIL).date()
                    collector.work(db, client, self.first_day, today, include_today=True,
                                   stop_event=self._worker_stop, on_status=self._update)
                except collector.CollectorStopped:
                    break
                except Exception as error:
                    LOG.exception('Falha no ciclo do coletor; o progresso salvo será retomado.')
                    self._update(state='erro', message='Falha no coletor; retomada automática programada.',
                                 last_error=str(error), retry_in_seconds=self.retry_interval)
                    if self._worker_stop.wait(self.retry_interval) or self._stop.is_set():
                        break
                    continue
                if self._worker_stop.is_set() or self._stop.is_set():
                    break
                self._update(state='aguardando',
                             message=f'Varredura concluída; nova verificação em {self.cycle_interval} segundos.',
                             retry_in_seconds=self.cycle_interval, last_error=None)
                if self._worker_stop.wait(self.cycle_interval) or self._stop.is_set():
                    break
        finally:
            if sleep_state:
                try:
                    if not sleep_state(0x80000000):  # ES_CONTINUOUS
                        LOG.error('Não foi possível liberar a prevenção de suspensão do Windows.')
                except OSError:
                    LOG.exception('Falha ao liberar a prevenção de suspensão do Windows.')
            if db:
                db.close()
            if lock_file:
                lock_file.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--porta', type=int, default=8000)
    parser.add_argument('--pausar-coletor', action='store_true',
                        help='Inicia o painel preservando o coletor contínuo pausado.')
    parser.add_argument('--habilitar-ia', action='store_true',
                        help='Habilita chamadas externas de embeddings e análise LLM; requer modelos e chave no .env.')
    args = parser.parse_args()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    catalog = Catalog(FUNNEL_DATABASE)
    pipeline = PipelineWorker(catalog, DATABASE_PATHS,
                              lambda: Repository(databases=DATABASE_PATHS).profile(),
                              ai_enabled=args.habilitar_ia)
    Handler.ai_provider = pipeline.ai_provider
    Handler.repository = Repository(databases=DATABASE_PATHS, catalog=catalog,
                                    pipeline_status=pipeline.status)
    supervisor = CollectorSupervisor()
    if args.pausar_coletor:
        supervisor.pause()
    logging.basicConfig(level=logging.INFO,
                        format='%(asctime)s %(levelname)s %(message)s',
                        handlers=[logging.StreamHandler(),
                                  collector.RotatingFileHandler(COLLECTOR_LOG, maxBytes=10_000_000,
                                                                backupCount=5, encoding='utf-8')])
    bind_host = os.environ.get('INGROUP_BIND_HOST', '127.0.0.1')
    with ThreadingHTTPServer((bind_host, args.porta), Handler) as server:
        Handler.supervisor = supervisor
        collector_state = 'coletor pausado' if args.pausar_coletor else 'coletor supervisionado ativo'
        print(f'Painel: http://{bind_host}:{args.porta}/ — {collector_state}', flush=True)
        try:
            pipeline.start()
            supervisor.start()
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            supervisor.stop()
            pipeline.stop()


if __name__ == '__main__':
    main()
