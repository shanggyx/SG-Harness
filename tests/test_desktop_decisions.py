import json
import threading
import unittest
import tempfile
from pathlib import Path

from decisions import ReplyQuestion, DecisionDesk, inventory, choose, question_options
from checkpoint import RunPaused
from run_context import RunContext, bind_run
import tools


OPTIONS = [
    dict(title="按变更归组", detail="同一文件的改动合并展示"),
    dict(title="按来源归组", detail="以数据来源分别列出结果"),
    dict(title="仅保留结论", detail="省略重复的操作记录")
]


class Stub(DecisionDesk):
    def __init__(self, action=None):
        self.active_workspace = Path.cwd()
        self._lock = threading.RLock()
        self._approvals = {}
        self._stop_event = threading.Event()
        self.action = action
        self.events = []

    def emit(self, name, data):
        self.events.append((name,data))
        if name == "approval.requested" and self.action:
            self.action(self, data)


class TestDecisions(unittest.TestCase):
    def test_exact_choice(self):
        self.assertEqual(choose("我选第二个", OPTIONS), 1)
        self.assertEqual(choose("选Ａ", OPTIONS), 0)
        self.assertEqual(choose("按来源归组", OPTIONS), 1)
        for unclear in ["先别选A", "C 和 B", "同意", "如果可以用A", "不是B"]:
            self.assertIsNone(choose(unclear, OPTIONS))
        with self.assertRaises(ValueError):
            question_options([OPTIONS[1]] * 3)

    def test_grants_one_and_only_one(self):
        def act(s, event):
            uid = event["id"]
            self.assertFalse(s.decide(uid, "A", kind="question"))
            self.assertFalse(s.decide("expired", "A", kind="permission"))
            self.assertFalse(s.decide(uid, "A", "also do this", "permission"))
            self.assertTrue(s.decide(uid, "A", kind="permission"))
            self.assertFalse(s.decide(uid, "B", kind="permission"))
        desk = Stub(act)
        self.assertTrue(desk.request_approval("echo hello", "run_bash"))
        self.assertFalse(desk.resolve_approval(desk.events[0][1]["id"], True))
        self.assertFalse(desk._approvals)

    def test_custom_does_not_grant(self):
        desk = Stub(lambda s,e:s.decide(e["id"], "custom", "选 A", "permission"))
        self.assertFalse(desk.request_approval("echo hello", "run_bash"))
        self.assertEqual(desk.decision_note, "选 A")
        self.assertFalse(desk.events[-1][1]["approved"])

    def test_custom_question_returns_to_tool(self):
        def act(s, event):
            self.assertFalse(s.resolve_approval(event["id"], True))
            self.assertTrue(s.decide(event["id"], "custom", "第二个", "question"))
        desk = Stub(act)
        ctx = RunContext(Path.cwd(), {"DESKTOP": True}, ask_user=desk.request_input)
        with bind_run(ctx):
            answer = tools.execute_tool("request_user_input", {"question":"怎么归组？", "options":OPTIONS})
        self.assertIn("按来源归组", answer)
        self.assertIn('"permission": false',answer)
        self.assertFalse(desk.events[-1][1]["approved"])

    def test_timeout_stop_and_session_isolation(self):
        desk = Stub()
        self.assertFalse(desk.request_approval("echo hi","run_bash",timeout=0.001))
        self.assertTrue(desk.events[-1][1]["timed_out"])
        self.assertFalse(desk.resolve_approval(desk.events[0][1]["id"], True))
        with self.assertRaises(RunPaused):
            desk.request_input("提交顺序？", OPTIONS, timeout=0.001)
        other = Stub()
        def act(s, e):
            self.assertFalse(other.decide(e["id"], "A", kind="permission"))
            self.assertTrue(s.decide(e["id"], "C", kind="permission"))
        desk.action=act
        with self.assertRaises(RunPaused):
            desk.request_approval("echo hi", "run_bash")
        self.assertTrue(desk._stop_event.is_set())
        self.assertFalse(desk._approvals)

    def test_noun_between_review_and_fix_is_not_brainstorming(self):
        from routerlab.strategy import classify, DEFAULTS
        for suffix in ["随后修复错误","并且修复错误","再修好崩溃"]:
            self.assertEqual(classify("检查路由建议代码，"+suffix, DEFAULTS)[0], "build")
        for text in ["给我一些建议，如何检查并修复错误", "只给建议，不要改代码", "只读检查路由建议代码"]:
            self.assertIn(classify(text, DEFAULTS)[0], ("ideas", "review"))

    def test_variable_answers(self):
        two = OPTIONS[:2]
        four = OPTIONS + [dict(title="逐日归档", detail="每天分成一组")]
        self.assertIsNone(choose("选D", two))
        self.assertEqual(choose("第四个", four),3)
        for count in (1,5):
            with self.assertRaises(ValueError):
                question_options((OPTIONS*2)[:count])
        def answer(s,e):
            self.assertFalse(s.decide(e["id"], "D", kind="question"))
            self.assertTrue(s.decide(e["id"], "B", kind="question"))
        self.assertEqual(Stub(answer).request_input("如何归组？", two)["choice"], "B")
        def fourth(s,e):
            self.assertTrue(s.decide(e["id"], "custom","第四个","question"))
        self.assertEqual(Stub(fourth).request_input("如何归组？", four)["choice"], "D")

    def test_open_question_never_approves(self):
        def answer(s, event):
            self.assertFalse(s.decide(event['id'], 'A', kind='question'))
            self.assertFalse(s.decide(event['id'], 'custom', '   ', 'question'))
            self.assertTrue(s.decide(event['id'], 'custom', 'A', 'question'))
            self.assertFalse(s.decide(event['id'], 'custom', 'again', 'question'))
        desk = Stub(answer)
        self.assertEqual(desk.request_input('文件名是什么？'), dict(answer='A', choice='custom', permission=False))
        self.assertEqual(desk.events[-1][1]['answer'], 'A')
        self.assertFalse(desk.events[-1][1]['approved'])

    def test_stream_split_at_every_boundary(self):
        request = ReplyQuestion()
        intro = '可以。先确认一项。\n'
        text = intro + request.marker + ' ' + json.dumps(dict(question='用哪种格式？', options=OPTIONS))
        self.assertEqual(request.parse(text), (intro.strip(), '用哪种格式？', OPTIONS))
        for chunk in range(1, len(text) + 1):
            r = ReplyQuestion()
            r.marker = request.marker
            self.assertEqual(''.join(r.visible(text[i:i+chunk]) for i in range(0,len(text),chunk)), intro)
        normal = '[[SG_A]]普通内容\n[参考](url)\n选 A 吗？'
        self.assertEqual(''.join(request.visible(c) for c in normal), normal)

    def test_no_accidental_prompts(self):
        request = ReplyQuestion()
        line = request.marker + ' {"question":"怎么做？"}'
        for sample in ['你选哪个？', '{"question":"哪一种？"}', '> '+line, line+'\n正文',
                       '~~~\n'+line+'\n~~~', line+'\n'+line, line+'bad', line.replace('怎么','\u202e'),
                       line[:-1]+',"command":"x"}', line[:-1]+',"options":[{}]}']:
            self.assertIsNone(request.parse(sample))
        self.assertIsNone(ReplyQuestion().parse(line))

    def test_inventory(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path/"demo.py").write_text("test")
            (path/".hidden").write_text("hidden")
            (path/"node_modules").mkdir()
            (path/"node_modules"/"other.js").write_text("hidden")
            self.assertIn("统计 1 个文件，共 4 字节",inventory(path))
        desk=Stub()
        self.assertIsNone(choose("不确定", OPTIONS))


if __name__ == '__main__':
    unittest.main()
