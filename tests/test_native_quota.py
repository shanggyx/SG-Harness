from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from routerlab import capacity as q
from routerlab.native import codex_windows


class NativeQuota(unittest.TestCase):
    def test_subscription(self):
        now = int(time.time())
        weekly = dict(windowDurationMins=10080, resetsAt=(now+30)*1000, usedPercent=12.5)
        windows = codex_windows({"rateLimitsByLimitId": {"codex": dict(secondary=weekly)}})
        self.assertEqual((windows[0]["label"], windows[0]["percent"], windows[0]["reset"]),
                         ("每周", 87.5, now+30))
        with self.assertRaises(ValueError):
            codex_windows(dict(rateLimits=dict(primary=dict(usedPercent=101))))

    def test_independent_publication_and_cache(self):
        release = threading.Event()
        cache = q.Cache()
        window = dict(label="每周", id="primary", percent=45, at=int(time.time()), reset=0)

        def slow():
            release.wait(3)
            raise ValueError

        with tempfile.TemporaryDirectory() as tmp, patch.object(q, "HOME", Path(tmp)), \
             patch.object(q, "codex_limits", return_value=[window]) as cli, \
             patch.object(q, "agy_limits", side_effect=slow), patch.object(q, "t3_limits") as t3:
            cache.get()
            try:
                for _ in range(100):
                    snap = cache.get()
                    if q.C in snap["providers"]:
                        break
                    time.sleep(.01)
                self.assertTrue(snap["busy"])
                self.assertEqual(snap["pending"], [q.G])
                self.assertEqual(snap["providers"][q.C]["source"], "Codex CLI")
            finally:
                release.set()
            for _ in range(100):
                if not cache.get()["busy"]:
                    break
                time.sleep(.01)
            self.assertFalse(q.relevant(q.C, "default", cache.data, time.time())["cached"])
            cli.side_effect = ValueError
            cache.load()
            self.assertTrue(cache.data["providers"][q.C]["cached"])
            row = q.relevant(q.C, "default", cache.data, time.time())
            self.assertTrue(row["known"] and row["cached"])
            t3.assert_not_called()
