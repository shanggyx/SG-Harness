import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from session_hub import SessionHub
import temporary_container as container


class Stub:
    def launch(self, data):
        self.payload = data

    def handle(self, op, data):
        return (op, self.session_id)


class Sessions(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        desk = Stub()
        desk.active_workspace = desk.home = self.root
        desk.ticket = desk.board = None
        self.events = []
        self.hub = SessionHub(desk, lambda **e: self.events.append(e), lambda e, k: str(e), lambda p: p == 'chat')

    def start(self, ws, prompt='write', **kw):
        ws.mkdir(exist_ok=True)
        st = ws.stat()
        sid = str(uuid4())
        self.hub.handle("start", dict(sessionId=sid, workspace=str(ws), projectKey=f"{st.st_dev}:{st.st_ino}",
                                      prompt=prompt, provider='api', **kw))
        return sid

    def test_nested_fifo_stop(self):
        a = self.start(self.root / "src")
        b = self.start(self.root)
        c = self.start(self.root / "src")
        self.assertEqual(list(self.hub.active), [a])
        self.assertEqual(list(self.hub.waiting), [b,c])
        self.hub.handle("stop", dict(sessionId=b))
        self.assertEqual(self.events[-1]['data']['status'], 'paused')
        self.hub.completed(a, {})
        self.assertEqual(list(self.hub.active), [c])

    def test_concurrent_and_isolated(self):
        a = self.start(self.root, 'chat')
        b = self.start(self.root, 'chat')
        self.assertEqual(self.hub.handle('approve', dict(sessionId=a)), ('approve', a))
        self.assertEqual(self.hub.handle('steer', dict(sessionId=b)), ('steer', b))
        self.hub.active[a]._stop_event.set()
        self.assertFalse(self.hub.active[b]._stop_event.is_set())
        c = self.start(self.root)
        d = self.start(self.root, 'chat')
        self.hub.completed(a, {})
        self.assertEqual(list(self.hub.active), [b])
        self.hub.completed(b, {})
        self.assertEqual(list(self.hub.active), [c])
        self.hub.completed(c, {})
        self.assertEqual(list(self.hub.active), [d])

    def test_limit_distinct_projects(self):
        rows = [self.start(self.root / str(i)) for i in range(5)]
        self.assertEqual(list(self.hub.active),rows[:4])
        self.hub.completed(rows[2], {})
        self.assertIn(rows[-1], self.hub.active)

    def test_changed_workspace(self):
        key = self.start(self.root)
        old = self.start(self.root / 'old')
        (self.root / 'old').rename(self.root / 'moved')
        (self.root / 'old').mkdir()
        self.hub.completed(key, {})
        self.assertFalse(self.hub.active)
        self.assertEqual(self.events[-1]['sessionId'], old)
        self.assertEqual(self.events[-1]['data']['status'], 'error')


class Containers(unittest.TestCase):
    def test_limits(self):
        args = container.invocation('docker','sg-test','python:3-alpine python -V')
        self.assertEqual(args[-3:], ['python:3-alpine','-c','python -V'])
        for flag in ('--pull=never','--network=none','--rm','--read-only','--cap-drop=ALL'):
            self.assertIn(flag,args)
        self.assertNotIn('-v', args)
        with self.assertRaises(ValueError):
            container.invocation('docker','sg-test','--privileged whoami')

    def test_missing_or_denied(self):
        with patch.object(container.shutil, 'which', return_value=None), self.assertRaisesRegex(ValueError, 'Docker CLI'):
            container.execute('', threading.Event(), None)
        with patch.object(container.shutil,'which',return_value='docker'), patch.object(container.subprocess,'Popen') as popen:
            with self.assertRaisesRegex(ValueError, '取消'):
                container.execute('alpine ls',threading.Event(),lambda *_: False)
            popen.assert_not_called()
