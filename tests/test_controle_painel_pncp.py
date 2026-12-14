import io
import json
import logging
import unittest
from urllib.error import URLError
from unittest.mock import patch

import controle_painel_pncp as control


class JsonResponse(io.BytesIO):
    def __init__(self, payload):
        super().__init__(json.dumps(payload).encode())

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()


class PanelPauseTests(unittest.TestCase):
    def setUp(self):
        self.logger = logging.getLogger('test.panel.control')

    def test_pauses_and_resumes_only_when_it_changed_running_state(self):
        with patch.object(control, 'urlopen', side_effect=[
            JsonResponse({'paused': False, 'worker_alive': True}),
            JsonResponse({'paused': True, 'worker_alive': False}),
            JsonResponse({'paused': False, 'worker_alive': False}),
        ]) as request:
            self.assertTrue(control.pause_collector(self.logger))
            control.resume_collector(self.logger)

        self.assertEqual([call.args[0].method for call in request.call_args_list], ['GET', 'POST', 'POST'])
        self.assertTrue(request.call_args_list[1].args[0].full_url.endswith('/api/collector/pause'))
        self.assertTrue(request.call_args_list[2].args[0].full_url.endswith('/api/collector/resume'))

    def test_preserves_a_pause_that_preceded_the_backfill(self):
        with patch.object(control, 'urlopen', return_value=JsonResponse(
                {'paused': True, 'worker_alive': False})) as request:
            self.assertFalse(control.pause_collector(self.logger))

        request.assert_called_once()
        self.assertEqual(request.call_args.args[0].method, 'GET')

    def test_panel_unavailable_falls_back_to_exclusive_database_lock(self):
        with patch.object(control, 'urlopen', side_effect=URLError('indisponível')) as request:
            self.assertFalse(control.pause_collector(self.logger))

        request.assert_called_once()

    def test_unconfirmed_pause_is_rolled_back_and_rejected(self):
        with patch.object(control, 'urlopen', side_effect=[
            JsonResponse({'paused': False, 'worker_alive': True}),
            JsonResponse({'paused': True, 'worker_alive': True}),
            JsonResponse({'paused': False, 'worker_alive': True}),
        ]) as request:
            with self.assertRaisesRegex(RuntimeError, 'não confirmou a pausa'):
                control.pause_collector(self.logger)

        self.assertEqual([call.args[0].method for call in request.call_args_list], ['GET', 'POST', 'POST'])
        self.assertTrue(request.call_args_list[-1].args[0].full_url.endswith('/api/collector/resume'))


if __name__ == '__main__':
    unittest.main()
