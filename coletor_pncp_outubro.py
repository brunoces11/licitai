"""Completa outubro de 2026 no banco recente e encerra ao concluir."""

import datetime as dt
import logging
from logging.handlers import RotatingFileHandler
import sqlite3
import time

from coletor_pncp import ROOT, Client, acquire_lock, connect, prevent_sleep, work


def main():
    banco = ROOT / 'pncp_recentes.sqlite3'
    log = ROOT / 'coletor_pncp_outubro.log'
    logging.basicConfig(
        level=logging.INFO,
        format='%(asctime)s %(levelname)s %(message)s',
        handlers=[
            logging.StreamHandler(),
            RotatingFileHandler(log, maxBytes=10_000_000, backupCount=5, encoding='utf-8'),
        ],
    )
    logger = logging.getLogger('pncp')
    trava = acquire_lock(str(banco.resolve()) + '.lock')
    db = None
    sleep_state = None
    try:
        db = connect(banco)
        cliente = Client(db)
        sleep_state = prevent_sleep()
        logger.info('Iniciada coleta de 2026-10-01 até 2026-10-31 no banco %s', banco)
        while True:
            try:
                work(db, cliente, dt.date(2026, 10, 1), dt.date(2026, 10, 31))
                logger.info('Período de outubro concluído. Encerrando a coleta.')
                break
            except (sqlite3.Error, OSError, ValueError):
                logger.exception('Erro no ciclo; retomando pelo banco em 60 s')
                time.sleep(60)
    except KeyboardInterrupt:
        logger.info('Coleta interrompida; progresso salvo para retomada.')
    finally:
        if sleep_state and not sleep_state(0x80000000):
            logger.error('Não foi possível liberar a prevenção de suspensão.')
        if db is not None:
            db.close()
        trava.close()


if __name__ == '__main__':
    main()
