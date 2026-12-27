"""Regressions for concurrent publication and read-only polling."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import checkpoint
from checkpoint import RunCheckpoint
from protocol import MessageBus
from server import WorkbenchRuntime


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.ws = Path(scratch.name).resolve()
        self.cp = RunCheckpoint(self.ws)
        self.runtime = WorkbenchRuntime(workspace_root=self.ws)
        retries = patch.object(checkpoint, "_SNAPSHOT_DELAYS", (0, 0))
        retries.start()
        self.addCleanup(retries.stop)

    def test_read_during_replace_does_not_repeat_work(self):
        self.cp.save(schema=1, status="running", phase="build", round=9)
        bus = MessageBus(self.ws)
        bus._write_state({"version": 3})
        before = [p.read_bytes() for p in (self.cp.path, bus.state_path)]
        original = Path.read_text
        once = {self.cp.path, bus.state_path}

        def read(p, *args, **kwargs):
            if p in once:
                once.remove(p)
                raise PermissionError("file in use")
            return original(p, *args, **kwargs)

        with patch.object(Path, "read_text", read):
            result = self.runtime.status()
        self.assertFalse(once)
        self.assertEqual(result["checkpoint"]["round"], 9)
        self.assertEqual(result["protocol_state"]["version"], 3)
        self.assertEqual(before, [p.read_bytes() for p in (self.cp.path, bus.state_path)])

    def test_access_denied_is_bounded_and_does_not_reset_a_checkpoint(self):
        self.cp.save(schema=1, phase="review", round=10)
        with patch.object(Path, "read_text", side_effect=PermissionError) as read:
            with self.assertRaises(PermissionError):
                self.cp.load()
        self.assertEqual(read.call_count, 3)
        self.assertEqual(self.cp.data["round"], 10)
        self.assertEqual(self.cp.load()["round"], 10)

    def test_invalid_json_and_schema_are_not_treated_as_file_contention(self):
        self.cp.save(schema=1, phase="review")
        for data, error in [("{", json.JSONDecodeError), ('{"schema": 8}', ValueError), ("null", ValueError)]:
            with patch.object(Path, "read_text", return_value=data) as read:
                with self.assertRaises(error):
                    self.cp.load()
                self.assertEqual(read.call_count, 1)
            self.assertEqual(self.cp.data["phase"], "review")

    def test_status_never_initializes_session_files(self):
        result = self.runtime.status()
        self.assertIsNone(result["checkpoint"])
        self.assertEqual(result["protocol_state"], {})
        self.assertFalse((self.ws / ".harness" / "state.json").exists())
        self.assertFalse(self.cp.path.exists())

    def test_board_replace_failure_preserves_published_state(self):
        bus = MessageBus(self.ws)
        original = bus.state_path.read_bytes()
        with patch.object(os, "replace", side_effect=PermissionError), patch("checkpoint.time.sleep"):
            with self.assertRaises(PermissionError):
                bus._write_state({"version": 9})
        self.assertEqual(bus.state_path.read_bytes(), original)
        self.assertFalse(list(bus.state_path.parent.glob("*.tmp")))
        bus._write_state({"version": 4})
        with patch.object(Path, "read_text", side_effect=[PermissionError(), '{"version": 4}']):
            self.assertEqual(bus._read_state()["version"], 4)
