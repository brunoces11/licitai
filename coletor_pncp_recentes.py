"""Executa o coletor do PNCP para o período de 20 de outubro a 20 de novembro de 2026."""

import sys

from coletor_pncp import DATA_DIR, DEFAULT_DATABASE, main


if __name__ == '__main__':
    sys.argv = [
        sys.argv[0],
        '--inicio', '2026-10-20',
        '--fim', '2026-11-20',
        '--banco', str(DEFAULT_DATABASE),
        '--log', str(DATA_DIR / 'coletor_pncp_recentes.log'),
    ]
    main()
