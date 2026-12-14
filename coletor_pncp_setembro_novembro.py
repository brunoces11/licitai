"""Preenche lacunas de setembro a novembro de 2026 no banco unificado."""

import datetime as dt
import logging
from logging.handlers import RotatingFileHandler
import sqlite3
import time
from urllib.error import HTTPError, URLError

from coletor_pncp import DATA_DIR, DEFAULT_DATABASE, Client, acquire_lock, connect, prevent_sleep, work
from controle_painel_pncp import pause_collector, resume_collector


def main():
    banco = DEFAULT_DATABASE
    log = DATA_DIR / 'coletor_pncp_setembro_novembro.log'
    logging.basicConfig(
        level=logging.INFO,
        format='%(asctime)s %(levelname)s %(message)s',
        handlers=[logging.StreamHandler(), RotatingFileHandler(log, maxBytes=10_000_000, backupCount=5, encoding='utf-8')],
    )
    logger = logging.getLogger('pncp')
    trava = None
    db = None
    sleep_state = None
    resume_after = False
    try:
        resume_after = pause_collector(logger)
        trava = acquire_lock(str(banco.resolve()) + '.lock')
        db = connect(banco)
        cliente = Client(db)
        sleep_state = prevent_sleep()
        logger.info('Iniciada coleta de 2026-09-01 até 2026-11-30 no banco %s', banco)
        while True:
            try:
                work(db, cliente, dt.date(2026, 9, 1), dt.date(2026, 11, 30))
                logger.info('Período concluído. Encerrando a coleta.')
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
            try:
                if db is not None:
                    db.close()
            finally:
                try:
                    if trava is not None:
                        trava.close()
                finally:
                    if resume_after:
                        try:
                            resume_collector(logger)
                        except (HTTPError, URLError, TimeoutError, RuntimeError):
                            logger.exception('Preenchimento terminou, mas não consegui retomar o coletor contínuo.')


if __name__ == '__main__':
    main()
