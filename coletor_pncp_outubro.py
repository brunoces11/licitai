"""Preenche as lacunas de 2 a 19 de outubro de 2026 e encerra ao concluir."""

import datetime as dt
import json
import logging
from logging.handlers import RotatingFileHandler
import os
import sqlite3
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from coletor_pncp import DATA_DIR, DEFAULT_DATABASE, Client, acquire_lock, connect, prevent_sleep, work

PANEL_URL = os.environ.get('PNCP_PANEL_URL', 'http://127.0.0.1:8000').rstrip('/')


def control_panel(action):
    request = Request(
        f'{PANEL_URL}/api/collector/{action}',
        data=b'{}',
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    with urlopen(request, timeout=80) as response:
        return json.load(response)


def main():
    banco = DEFAULT_DATABASE
    log = DATA_DIR / 'coletor_pncp_outubro.log'
    logging.basicConfig(
        level=logging.INFO,
        format='%(asctime)s %(levelname)s %(message)s',
        handlers=[
            logging.StreamHandler(),
            RotatingFileHandler(log, maxBytes=10_000_000, backupCount=5, encoding='utf-8'),
        ],
    )
    logger = logging.getLogger('pncp')
    trava = None
    db = None
    sleep_state = None
    pause_requested = False
    try:
        pause_requested = True
        status = control_panel('pause')
        if status.get('paused') is not True or status.get('worker_alive') is not False:
            raise RuntimeError('O painel não confirmou a pausa do coletor contínuo.')
        logger.info('Coletor contínuo pausado; iniciando preenchimento de outubro.')
        trava = acquire_lock(str(banco.resolve()) + '.lock')
        db = connect(banco)
        cliente = Client(db)
        sleep_state = prevent_sleep()
        logger.info('Iniciado preenchimento de 2026-10-02 até 2026-10-19 no banco %s', banco)
        while True:
            try:
                work(db, cliente, dt.date(2026, 10, 2), dt.date(2026, 10, 19))
                logger.info('Preenchimento das lacunas de outubro concluído. Encerrando a coleta.')
                break
            except (sqlite3.Error, OSError, ValueError):
                logger.exception('Erro no ciclo; retomando pelo banco em 60 s')
                time.sleep(60)
    except KeyboardInterrupt:
        logger.info('Coleta interrompida; progresso salvo para retomada.')
    except (HTTPError, URLError, TimeoutError, RuntimeError) as error:
        logger.exception('Não foi possível iniciar/continuar o preenchimento: %s', error)
        raise
    finally:
        try:
            if sleep_state and not sleep_state(0x80000000):
                logger.error('Não foi possível liberar a prevenção de suspensão.')
        finally:
            if db is not None:
                db.close()
            if trava is not None:
                trava.close()
            if pause_requested:
                try:
                    control_panel('resume')
                    logger.info('Coletor contínuo retomado após o preenchimento.')
                except (HTTPError, URLError, TimeoutError):
                    logger.exception('Preenchimento terminou, mas não consegui retomar o coletor contínuo.')


if __name__ == '__main__':
    main()
