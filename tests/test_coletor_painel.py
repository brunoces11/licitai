import datetime as dt
import json
import io
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import coletor_pncp as collector
import servidor_painel as panel


class TwoPageClient:
    records = [{'numeroControlePNCP': f'00000000000000-1-{index:06d}/2026',
                'dataPublicacaoPncp': '2026-12-07T12:00:00'} for index in range(1, 52)]

    def get(self, path, params=None, context=None):
        if path.endswith('/modalidades'):
            return [{'id': 1}]
        page = int(params['pagina'])
        start = (page - 1) * collector.PAGE_SIZE
        return {
            'totalRegistros': len(self.records),
            'totalPaginas': 2,
            'numeroPagina': page,
            'data': self.records[start:start + collector.PAGE_SIZE],
        }


class CollectorWorkerTests(unittest.TestCase):
    def test_current_day_paginates_and_is_only_completed_after_it_closes(self):
        with tempfile.TemporaryDirectory() as temp:
            db = collector.connect(Path(temp) / 'test.sqlite3')
            real_datetime = dt.datetime
            today = real_datetime.now(collector.BRAZIL).date()
            clock = {'now': real_datetime.combine(today, dt.time(12), collector.BRAZIL)}

            class FrozenDateTime(real_datetime):
                @classmethod
                def now(cls, tz=None):
                    value = clock['now']
                    return value.astimezone(tz) if tz else value.replace(tzinfo=None)

            statuses = []
            with patch.object(collector.dt, 'datetime', FrozenDateTime):
                collector.work(db, TwoPageClient(), today, today, include_today=True,
                               on_status=lambda **status: statuses.append(status))
                task = db.execute('SELECT concluida FROM tarefas WHERE dia=? AND modalidade=1',
                                  (today.isoformat(),)).fetchone()
                self.assertEqual(task['concluida'], 0)
                self.assertEqual(db.execute("SELECT estado FROM rodadas WHERE dia=?", (today.isoformat(),)).fetchall()[0][0], 'parcial')
                self.assertEqual(db.execute('SELECT COUNT(*) FROM paginas').fetchone()[0], 2)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM contratacoes').fetchone()[0], 51)

                clock['now'] += dt.timedelta(days=1)
                collector.work(db, TwoPageClient(), today, today, include_today=True,
                               on_status=lambda **status: statuses.append(status))
                task = db.execute('SELECT concluida FROM tarefas WHERE dia=? AND modalidade=1',
                                  (today.isoformat(),)).fetchone()
                states = [row[0] for row in db.execute('SELECT estado FROM rodadas WHERE dia=? ORDER BY id',
                                                        (today.isoformat(),)).fetchall()]
                self.assertEqual(task['concluida'], 1)
                self.assertEqual(states, ['parcial', 'concluida', 'concluida'])
                self.assertEqual(db.execute('SELECT COUNT(*) FROM contratacoes').fetchone()[0], 51)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM paginas').fetchone()[0], 6)
            self.assertTrue(any(row.get('records_saved') == 1 for row in statuses))
            db.close()

    def test_stop_event_cancels_retry_wait(self):
        stopped = threading.Event()
        stopped.set()
        with self.assertRaises(collector.CollectorStopped):
            collector.wait_or_stop(60, stopped)


class PanelCollectorStatusTests(unittest.TestCase):
    def test_status_endpoint_returns_supervisor_state(self):
        class FakeSupervisor:
            def status(self):
                return {'state': 'coletando', 'day': '2026-12-07', 'worker_alive': True}

        previous = panel.Handler.supervisor
        panel.Handler.supervisor = FakeSupervisor()
        handler = object.__new__(panel.Handler)
        handler.path = '/api/collector'
        handler.wfile = io.BytesIO()
        handler.send_response = lambda _status: None
        handler.send_header = lambda *_args: None
        handler.end_headers = lambda: None
        try:
            handler.do_GET()
            payload = json.loads(handler.wfile.getvalue())
            self.assertEqual(payload['state'], 'coletando')
            self.assertTrue(payload['worker_alive'])
        finally:
            panel.Handler.supervisor = previous

    def test_monitor_restarts_a_worker_that_exits(self):
        restarted = threading.Event()

        class UnstableSupervisor(panel.CollectorSupervisor):
            def __init__(self):
                super().__init__(monitor_interval=0.02)
                self.calls = 0

            def _run_worker(self):
                self.calls += 1
                if self.calls >= 2:
                    restarted.set()

        supervisor = UnstableSupervisor()
        supervisor.start()
        try:
            self.assertTrue(restarted.wait(2))
            self.assertGreaterEqual(supervisor.calls, 2)
        finally:
            supervisor.stop()


if __name__ == '__main__':
    unittest.main()
