"""Consulta e extração limitada de anexos públicos de contratações do PNCP."""

from io import BytesIO
import hashlib
import json
from pathlib import PurePosixPath
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

API_ROOT = 'https://pncp.gov.br/api/pncp/v1'
MAX_CATALOG_BYTES = 1_000_000
MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_CATALOG_ITEMS = 100
MAX_SELECTED_FILES = 4
MAX_PDF_PAGES = 30
MAX_TEXT_CHARS = 12_000
USER_AGENT = 'IN-Groupe-PNCP-Funnel/1.0'
_request_lock = threading.Lock()
_last_request_at = 0.0


class DocumentTooLarge(ValueError):
    """Resposta excedeu o limite local de leitura."""


class _PncpRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urllib.parse.urlsplit(newurl)
        if parsed.scheme != 'https' or parsed.hostname != 'pncp.gov.br':
            raise urllib.error.HTTPError(newurl, code, 'Redirecionamento fora do PNCP recusado', headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _read(url, accept, limit, timeout=30):
    global _last_request_at
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != 'https' or parsed.hostname != 'pncp.gov.br':
        raise ValueError('A fonte do documento não pertence ao domínio oficial do PNCP.')
    with _request_lock:
        wait = 0.5 - (time.monotonic() - _last_request_at)
        if wait > 0:
            time.sleep(wait)
        _last_request_at = time.monotonic()
    request = urllib.request.Request(url, headers={'Accept': accept, 'User-Agent': USER_AGENT})
    opener = urllib.request.build_opener(_PncpRedirectHandler())
    with opener.open(request, timeout=timeout) as response:
        if not response.geturl().startswith('https://pncp.gov.br/'):
            raise ValueError('O PNCP respondeu com uma origem de download não autorizada.')
        length = response.headers.get('Content-Length')
        if length and length.isdigit() and int(length) > limit:
            raise DocumentTooLarge('Arquivo excede o limite de leitura.')
        payload = response.read(limit + 1)
        if len(payload) > limit:
            raise DocumentTooLarge('Arquivo excede o limite de leitura.')
        return payload, response.headers.get('Content-Type', '').split(';', 1)[0].lower()


def _positive_int(value):
    text = str(value or '')
    return text if text.isdigit() and len(text) <= 12 and int(text) > 0 else None


def reference(raw):
    """Retorna apenas os identificadores exigidos pela API oficial do PNCP."""
    org = raw.get('orgaoEntidade') or {}
    cnpj = str(org.get('cnpj') or '')
    year = _positive_int(raw.get('anoCompra'))
    sequence = _positive_int(raw.get('sequencialCompra'))
    if not re.fullmatch(r'\d{14}', cnpj) or not year or len(year) > 4 or not sequence:
        return None
    return cnpj, year, sequence


def _document_url(ref, document_id=None):
    cnpj, year, sequence = ref
    path = f'{API_ROOT}/orgaos/{cnpj}/compras/{year}/{sequence}/arquivos'
    return f'{path}/{document_id}' if document_id else path


def _document_score(item):
    text = f"{item.get('titulo', '')} {item.get('tipoDocumentoNome', '')}".lower()
    terms = (
        (7, ('edital', 'termo de referência', 'termo de referencia', 'especificação', 'especificacao')),
        (5, ('projeto básico', 'projeto basico', 'estudo técnico', 'estudo tecnico', 'anexo')),
        (2, ('aviso', 'retificação', 'retificacao', 'planilha', 'memorial')),
    )
    return max((score for score, words in terms if any(word in text for word in words)), default=0)


def _extract(payload, content_type, title):
    ext = PurePosixPath(title or '').suffix.lower()
    if payload.startswith(b'%PDF-') or content_type == 'application/pdf' or ext == '.pdf':
        if not payload.startswith(b'%PDF-'):
            return 'invalid', ''
        try:
            from pypdf import PdfReader
        except ImportError as error:
            raise RuntimeError('Dependência pypdf ausente; instale os pacotes de requirements.txt.') from error
        try:
            reader = PdfReader(BytesIO(payload), strict=False)
            if reader.is_encrypted:
                return 'encrypted', ''
            page_count = len(reader.pages)
            text = []
            for page_number in range(min(page_count, MAX_PDF_PAGES)):
                page = reader.pages[page_number]
                chunk = page.extract_text() or ''
                if chunk:
                    text.append(chunk)
                if sum(map(len, text)) >= MAX_TEXT_CHARS:
                    break
            result = '\n'.join(text).replace('\x00', '').strip()[:MAX_TEXT_CHARS]
            if not result:
                return 'no_text', ''
            return ('truncated' if page_count > MAX_PDF_PAGES or len(result) >= MAX_TEXT_CHARS else 'extracted', result)
        except Exception:
            return 'parse_error', ''
    if ext in ('.txt', '.csv') or content_type.startswith('text/plain'):
        try:
            text = payload.decode('utf-8-sig')
        except UnicodeDecodeError:
            text = payload.decode('cp1252', errors='replace')
        result = text.replace('\x00', '').strip()[:MAX_TEXT_CHARS]
        return ('extracted' if result else 'no_text', result)
    return 'unsupported', ''


def collect(raw, fetch=None):
    """Lista documentos e extrai somente os quatro anexos mais úteis, sem salvar binários."""
    fetch = fetch or _read
    ref = reference(raw)
    if not ref:
        return []
    catalog_bytes, _ = fetch(_document_url(ref), 'application/json', MAX_CATALOG_BYTES)
    if not catalog_bytes:
        return []
    try:
        payload = json.loads(catalog_bytes)
        items = payload.get('documentos', []) if isinstance(payload, dict) else None
    except (UnicodeDecodeError, json.JSONDecodeError, AttributeError):
        raise RuntimeError('Resposta de documentos do PNCP inválida.') from None
    if not isinstance(items, list):
        raise RuntimeError('Resposta de documentos do PNCP não contém uma lista válida.')

    valid = []
    for item in items[:MAX_CATALOG_ITEMS]:
        if not isinstance(item, dict):
            continue
        document_id = _positive_int(item.get('sequencialDocumento'))
        if not document_id:
            continue
        title = str(item.get('titulo') or f'Documento PNCP {document_id}')[:250]
        valid.append({'id': document_id, 'title': title,
                      'type': str(item.get('tipoDocumentoNome') or '')[:120],
                      'published': str(item.get('dataPublicacaoPncp') or '')[:40],
                      'url': _document_url(ref, document_id), 'score': _document_score(item)})

    selected = {item['id'] for item in sorted(valid, key=lambda item: (-item['score'], int(item['id'])))[:MAX_SELECTED_FILES]}
    documents = []
    for item in valid:
        status, text, content_hash = 'not_selected', '', None
        if item['id'] in selected:
            try:
                file_bytes, mime = fetch(item['url'], '*/*', MAX_FILE_BYTES)
                content_hash = hashlib.sha256(file_bytes).hexdigest()
                status, text = _extract(file_bytes, mime, item['title'])
            except DocumentTooLarge:
                status = 'too_large'
            except urllib.error.HTTPError as error:
                if error.code in (408, 425, 429) or 500 <= error.code < 600:
                    raise RuntimeError('Falha temporária no download de um anexo do PNCP.') from None
                status = 'unavailable'
            except (urllib.error.URLError, TimeoutError, OSError) as error:
                raise RuntimeError('Falha temporária no download de um anexo do PNCP.') from error
            except ValueError:
                status = 'unavailable'
        documents.append({'pncp_document_id': item['id'], 'file_name': item['title'],
                          'source_url': item['url'], 'content_hash': content_hash,
                          'extract_status': status, 'text_content': text,
                          'document_type': item['type'], 'published_at': item['published']})
    return documents
