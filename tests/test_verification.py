import unittest
from unittest.mock import patch
import tools


class Verification(unittest.TestCase):
    def test_node_file_summaries_and_top_level_assertions(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as root, patch.object(tools, "workspace_path", return_value=Path(root).resolve()):
            file = Path(root) / "a b.test.cjs"
            for entry, prefix in (("✔ a b.test.cjs (30.1ms)", "ℹ"), ("ok 1 - a b.test.cjs", "#")):
                log = entry + "\n" + "\n".join(prefix + " " + x for x in ("tests 1","suites 0","pass 1","fail 0"))
                for source, expected in (("", True), ("\ufeff// TODO\n/* abc\n */", True),
                                         ("require('node:assert').equal(1,1)", False)):
                    file.write_text(source, encoding="utf8")
                    with self.subTest(entry=entry, source=source), patch.object(
                        tools, "_run_command", return_value=(0, log, False)
                    ):
                        out = tools.quick_verify(["node --test"], require_tests=True)
                        self.assertEqual("INCOMPLETE_VERIFICATION" in out, expected)
            file.write_text("", encoding="utf8")
            log = "ok 1 - a b.test.cjs\nok 2 - real\n# tests 2\n# suites 0\n# pass 2\n# fail 0"
            with patch.object(tools, "_run_command", return_value=(0, log, False)):
                self.assertIn("通过 1 · 失败 0 · 跳过或待实现 1", tools.quick_verify(["node --test"]))
            for entry in ("../a.test.js", "//server/mount/a.js", "E:/a.js"):
                with patch.object(tools, "_resolve") as resolve:
                    self.assertEqual(tools._empty_node_passes("ok 1 - "+entry+"\n# tests 1", 1), 0)
                    resolve.assert_not_called()

    def test_empty_skipped_failure_and_unrecognized(self):
        for log, expected in (
            ("ℹ tests 2\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 2\nℹ todo 0", "INCOMPLETE_VERIFICATION"),
            ("# tests 0\n# suites 0\n# pass 0\n# fail 0", "INCOMPLETE_VERIFICATION"),
            ("Ran 2 tests in 0.003s\n\nOK (skipped=2)", "INCOMPLETE_VERIFICATION"),
            ("1 xfailed, 1 skipped in 0.01s", "INCOMPLETE_VERIFICATION"),
            ("1 passed, 1 skipped in 0.22s", "ALL_GATES_PASSED"),
            ("====== 1 failed, 3 passed in 1.2s ======", "GATES_FAILED"),
            ("Tests:  3 skipped, 3 total", "INCOMPLETE_VERIFICATION"),
            ("test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured", "ALL_GATES_PASSED"),
            ("compiled; skipped the download", "ALL_GATES_PASSED"),
        ):
            with self.subTest(log=log), patch.object(tools, "_run_command", return_value=(0,log,False)):
                self.assertTrue(tools.quick_verify(["test"]).endswith("=== VERDICT: "+expected+" ==="))
        with patch.object(tools, "_run_command", return_value=(0,"OK",False)):
            self.assertIn("INCOMPLETE_VERIFICATION",tools.quick_verify(["test"], require_tests=True))
            self.assertIn("INCOMPLETE_VERIFICATION",tools.quick_verify([" "]))
