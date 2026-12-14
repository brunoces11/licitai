"""Coordena preenchimentos avulsos com o coletor supervisionado pelo painel."""

import json
import os
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


PANEL_URL = os.environ.get('PNCP_PANEL_URL', 'http://127.0.0.1:8000').rstrip('/')


def _request(action):
    if action == 'status':
        request = Request(f'{PANEL_URL}/api/collector', method='GET')
        timeout = 5
    else:
        request = Request(
            f'{PANEL_URL}/api/collector/{action}',
            data=b'{}',
            headers={'Content-Type': 'application/json'},
            method='POST',
        )
        timeout = 80 if action == 'pause' else 10
    with urlopen(request, timeout=timeout) as response:
        return json.load(response)


def pause_collector(logger):
    """Pause o worker se estava ativo; retorna se esta execução alterou o estado."""
    try:
        previous = _request('status')
    except (URLError, TimeoutError) as error:
        logger.warning('Painel indisponível (%s); o lock exclusivo do banco será a proteção final.', error)
        return False

    if previous.get('paused') is True:
        if previous.get('worker_alive') is not False:
            raise RuntimeError('O painel informa coletor pausado, mas o worker continua ativo.')
        logger.info('Coletor já estava pausado; o estado será preservado após o preenchimento.')
        return False
    if previous.get('paused') is not False:
        raise RuntimeError('O painel não informou um estado de pausa válido para o coletor.')

    try:
        status = _request('pause')
    except (HTTPError, URLError, TimeoutError):
        # A resposta pode ter se perdido depois de o painel ter aplicado a pausa.
        # Retomar restaura o estado anterior, que era ativo, antes de propagar a falha.
        try:
            _request('resume')
        except (HTTPError, URLError, TimeoutError):
            logger.exception('Falha ao restaurar o coletor após erro na solicitação de pausa.')
        raise

    if status.get('paused') is not True or status.get('worker_alive') is not False:
        try:
            _request('resume')
        except (HTTPError, URLError, TimeoutError):
            logger.exception('Falha ao restaurar o coletor após pausa não confirmada.')
        raise RuntimeError('O painel não confirmou a pausa completa do coletor.')

    logger.info('Coletor contínuo pausado; iniciando preenchimento histórico.')
    return True


def resume_collector(logger):
    status = _request('resume')
    if status.get('paused') is not False:
        raise RuntimeError('O painel não confirmou a retomada do coletor contínuo.')
    logger.info('Coletor contínuo retomado após o preenchimento.')
