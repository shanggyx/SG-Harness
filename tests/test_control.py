from pathlib import Path
from tempfile import TemporaryDirectory
import json
import time
from unittest import TestCase
from unittest.mock import patch

from checkpoint import RunCheckpoint, RunPaused
from control import Pool, Board
from desk import Desktop, plan_for
import connections
from routerlab.capacity import C, G, X, relevant
from test_harness_v2 import _FakeResponse, _FakeToolCall, _ScriptedClient


class Client(_ScriptedClient):
    base_url = "http://localhost:1024/v1/"

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass


def tool(name, **args):
    return _FakeResponse(None, [_FakeToolCall("cid", name, args)], "tool_calls")


class Studio(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.app = Desktop(self.home)
        self.pool = self.app.pool
        self.ws = self.app.active_workspace
        for name, value in [
            ("connections.available", dict(codex=None, agy=None, cursor=None, t3=None)),
            ("desk.send", None),
        ]:
            mock = patch(name, return_value=value)
            mock.start()
            self.addCleanup(mock.stop)

    def test_first_install_without_clients(self):
        with self.assertRaisesRegex(ValueError, "添加 API 或本地模型"):
            self.pool.plan(dict(prompt="你好", readonly=True, direct_chat=True))

    def test_workspace_identity_and_shared_discovery(self):
        with patch("connections.available", return_value=dict(codex=None, agy=None, cursor=None, t3=None)) as probe:
            self.app.handle("info", {})
            self.app.handle("accounts", {})
            self.assertEqual(probe.call_count, 1)
            self.pool._probe_until = 0
            self.app.handle("accounts", {})
            self.assertEqual(probe.call_count, 2)
        view = self.app.handle("files", {})
        with patch.object(self.app, "list_files", side_effect=AssertionError("tree rescan")):
            identity = self.app.handle("workspaceIdentity", {})
        self.assertEqual(identity, {k: view[k] for k in ("workspace", "projectKey")})

    def profile(self, name, family=C, cap=100000, remote=False):
        self.pool.configure(
            dict(
                action="add",
                provider="api" if remote else "local",
                model="fixture",
                name=name,
                cap=cap,
                url="https://remote.example/v1" if remote else Client.base_url,
                key="secret-marker" if remote else "",
                family=family,
            )
        )
        return next(reversed(self.pool.db["custom"]))

    def test_audio_requires_capability(self):
        k = self.profile("sound", remote=True)
        with self.assertRaisesRegex(ValueError, "音频通道"):
            self.task(audio=True)
        self.pool.configure(dict(action="audio", id=k))
        self.assertEqual(self.task(audio=True, vision=True)["steps"][0]["id"], k)
        self.pool.configure(dict(action="vision", id=k))
        with self.assertRaisesRegex(ValueError, "音频通道"):
            self.task(audio=True, vision=True)
        self.assertEqual(self.task(audio=True)["steps"][0]["id"], k)

    def test_route_preview_matches_quick_send(self):
        api = self.profile("text", family="balanced", remote=True)
        self.pool._probe_until = 0
        with patch("connections.available", return_value=dict(codex=True, agy=True, cursor=True, t3=False)):
            for prompt, expected in [
                ("描述一下你是什么模型，能力有什么，50 字以内", api),
                ("你是什么模型，有什么能力？", api), ("What can you do?", api),
                ("给我写一封请假邮件", api), ("Python 列表和元组有什么区别？", api),
                ("请把这句话翻译成英语：明天见", api), ("总结一下上文", api),
                ("解释下什么是闭包", api), ("对比两种架构方案", G),
                ("审查这个项目的安全性", X), ("把按钮往右移动一点", X),
                ("检查项目里的依赖配置", X), ("修复并发写入导致的数据丢失", C),
            ]:
                with self.subTest(prompt=prompt):
                    preview = self.app.preview_task(dict(prompt=prompt))
                    self.assertEqual(preview["steps"][0]["id"], expected)
                    with patch.object(self.app, "execute", return_value="completed_unverified") as run:
                        self.app.launch(dict(provider="router", prompt=prompt, autoDispatch=True))
                        self.app._run_thread.join(5)
                        data = run.call_args.args[0]
                        self.assertEqual(data["account"], expected)
                        self.assertEqual(bool(data.get("chat")), expected == api)
            for prompt in ("描述一下你是如何修改项目的", "解释这个项目怎么运行", "什么是缓存，然后修改 app.py", "Explain the code in app.js"):
                self.assertFalse(self.task(prompt=prompt)["direct_chat"])
            self.assertEqual(self.task(prompt="你好",pin=C)["steps"][0]["id"], C)
            self.pool.finish(api, 99999, False)
            self.assertNotEqual(self.task(prompt="你好")["steps"][0]["id"], api)

    def test_local_cap_near_midnight_does_not_override_specialists(self):
        api = self.profile("text", family="balanced", remote=True)
        self.pool._probe_until = 0
        with patch("connections.available", return_value=dict(codex=True, agy=True, cursor=True, t3=False)):
            view = self.pool.view()
        with patch.object(self.pool, "view", return_value=view):
            for seconds in (30, 12 * 3600):
                view["rows"][api]["windows"][0]["reset"] = time.time() + seconds
                for prompt, expected in [("对比两种架构方案", G), ("检查项目里的依赖配置", X),
                                         ("修复并发写入导致的数据丢失", C), ("你好", api)]:
                    with self.subTest(seconds=seconds, prompt=prompt):
                        self.assertEqual(self.app.preview_task(dict(prompt=prompt))["steps"][0]["id"], expected)
            view["rows"][api]["windows"][0]["percent"] = 0.1
            self.assertNotEqual(self.app.preview_task(dict(prompt="你好"))["steps"][0]["id"], api)

    def test_workspace_browse_commands(self):
        child = self.ws / "docs" / "Huawei 资料"
        child.mkdir(parents=True)
        (child / "demo.txt").write_text("test")
        (self.ws / "huawei.md").write_text("notes")
        browse = self.app.offline
        self.assertEqual(set(browse("/files huawei").splitlines()), {"docs/Huawei 资料/", "huawei.md"})
        self.assertEqual(browse('/files "docs/Huawei 资料"'), "docs/Huawei 资料/demo.txt")
        self.assertEqual(browse('/READ\t"docs/Huawei 资料/demo.txt"'), "test")
        self.assertEqual(browse('/files huawei.md'), "huawei.md")
        self.assertEqual(browse('/files missing'), "没有匹配的文件或目录")
        with self.assertRaisesRegex(ValueError, "escapes workspace"):
            browse("/files ../outside")
        with self.assertRaisesRegex(ValueError, "用法"):
            browse("/find")

    def test_diff_staged_unstaged_and_scoped(self):
        import subprocess
        root = self.ws
        def git(*args):
            subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)
        git("init")
        child = root / "child"
        child.mkdir()
        (root / "other").write_text("outside")
        f = child / "demo.txt"
        f.write_text("before\n")
        git("add", ".")
        f.write_text("after\n")
        self.app.active_workspace = child
        result = self.app.offline("/diff")
        self.assertIn("+before", result)
        self.assertIn("+after", result)
        self.assertNotIn("outside", result)

    def test_chat_preference_and_key_restore(self):
        remote = self.profile("remote", remote=True)
        item = dict(self.pool.db["custom"][remote], routerId=remote, key="sample")
        self.pool.keys.clear()
        self.app.handle("restoreKeys", {"saved": [dict(item, url="https://wrong.invalid")]})
        self.assertNotIn(remote, self.pool.keys)
        self.app.handle("restoreKeys", {"saved": [item]})
        self.assertEqual(self.pool.keys[remote], "sample")
        self.pool._probe_until = 0
        with patch("connections.available", return_value=dict(codex=True, agy=None, cursor=None, t3=None)):
            chat = dict(prompt="你好", readonly=True, direct_chat=True)
            self.assertEqual(self.pool.plan(chat)["steps"][0]["id"], remote)
            self.assertEqual(self.pool.plan(dict(chat, pin=C))["steps"][0]["id"], C)
            self.pool.configure(dict(action="forget", id=remote))
            self.assertEqual(self.pool.plan(chat)["steps"][0]["id"], C)

    def task(self, **kwargs):
        d = dict(prompt="Build a small timer", mode="fast")
        d.update(kwargs)
        preview = self.app.handle("routePreview", d)
        return self.app.redeem(dict(ticket=preview["ticket"]))

    def run_model(self, task, client):
        with patch("connections.endpoint", return_value=(client, "fixture")):
            return self.app.dispatch(task, plan_for(task))

    def test_goal_lifecycle_isolation_and_evidence(self):
        board = self.app.board
        gid = board.change(
            dict(action="create", title="goal", criteria="tests", steps="one\ntwo")
        )["goals"][0]["id"]

        def change(action, **d):
            board.change(dict(action=action, goal=gid, **d))

        with self.assertRaises(ValueError):
            board.prompt(gid, 1)
        change("pause")
        with self.assertRaises(ValueError):
            board.prompt(gid, 0)
        change("resume")
        with self.assertRaises(ValueError):
            change("accept", index=0, evidence=" ")
        change("accept", index=0, evidence="passed check")
        self.assertIn("passed check", Board(self.home, self.ws).prompt(gid, 1))
        self.assertEqual(Board(self.home, self.home).data["goals"], [])
        change("accept", index=1, evidence="passed")
        change("archive")
        change("restore")
        self.assertEqual(board.goal(gid)["status"], "completed")

    def test_goal_edit_preserves_evidence(self):
        board = self.app.board
        g = board.change(
            dict(action="create", title="goal", criteria="tests", steps="one\ntwo")
        )["goals"][0]
        board.change(dict(action="accept", goal=g["id"], index=0, evidence="ok"))
        board.change(
            dict(
                action="edit",
                goal=g["id"],
                index=1,
                title="goal",
                criteria="tests",
                steps="new",
            )
        )
        self.assertEqual(g["steps"], ["one", "new"])
        self.assertEqual(g["evidence"][0]["text"], "ok")

    def test_stage_rechecks_budget(self):
        c, g = self.profile("c"), self.profile("g", G)
        t = self.task(flow="chain")

        def run(data, plan):
            self.pool.finish(c, 100000, False)
            self.app.last_answer = "options"
            return "completed_unverified"

        with patch.object(self.app, "execute", side_effect=run) as fn:
            with self.assertRaises(ValueError):
                self.app.dispatch(t, plan_for(t))
            self.assertEqual(fn.call_count, 1)

    def test_quick_dispatch_plans_once(self):
        account = self.profile("quick")
        with patch.object(self.pool, "plan", wraps=self.pool.plan) as plan, \
                patch.object(self.app, "execute", return_value="completed_unverified") as run:
            self.app.launch(dict(provider="router", prompt="Implement a simple form", autoDispatch=True,
                                 permission="readonly", pins={"build":"fake"}, flow="chain"))
            self.app._run_thread.join(5)
            self.assertEqual(run.call_count, 1)
            plan.assert_called_once()
            self.assertEqual(run.call_args.args[0]["account"], account)
            self.assertTrue(run.call_args.args[0]["readonly"])
            self.assertIsNone(self.app.ticket)
        with self.assertRaises(ValueError):
            self.app.launch(dict(provider="router",prompt="run",autoDispatch=True,permission="full"))

    def test_pinned_quick_send_skips_unrelated_clients_and_quota_refresh(self):
        api = self.profile("text", remote=True)
        self.pool.refresh_enabled = True
        with patch("connections.available") as all_clients, patch.object(self.pool.cache, "get") as refresh, \
                patch("routerlab.capacity.relevant", wraps=relevant) as native, \
                patch.object(self.app, "execute", return_value="completed_unverified") as run:
            for account in (api, C):
                self.app.launch(dict(provider="router", prompt="Implement a timer", autoDispatch=True, pin=account))
                self.app._run_thread.join(5)
                self.assertEqual(run.call_args.args[0]["account"], account)
            self.assertEqual([call.args[0] for call in native.call_args_list], [C, C])
            all_clients.assert_not_called()
            refresh.assert_not_called()

    def test_expired_snapshot_during_dispatch_only_checks_selected_cli(self):
        clients = dict(codex="codex", agy="agy", cursor="cursor", t3=None)
        with patch("connections.available", return_value=clients):
            task = self.task(pin=C)
        self.pool._probe_until = 0
        self.pool.refresh_enabled = True
        with patch("connections.available") as scan, patch.object(self.pool.cache, "get") as refresh, \
                patch("routerlab.capacity.relevant", wraps=relevant) as native, \
                patch("connections.locate", return_value=(None, "codex")) as locate, \
                patch("connections.subprocess.Popen") as spawn:
            with self.assertRaisesRegex(connections.ExecutionFailure, "未找到客户端程序"):
                self.app.dispatch(task, plan_for(task))
            locate.assert_called_once_with("codex")
            spawn.assert_not_called()
            scan.assert_not_called()
            refresh.assert_not_called()
            native.assert_called_once()
            self.assertEqual(native.call_args.args[0], C)
            self.assertEqual(self.pool._installed, dict(clients, codex=None))

    def test_expired_cursor_keeps_approved_transport_and_rechecks_quota(self):
        clients = dict(codex=None, agy=None, cursor="cursor", t3="t3")
        with patch("connections.available", return_value=clients):
            task = self.task(pin=X)
        self.pool._probe_until = 0
        with patch("connections.locate") as locate, patch.object(self.app, "execute", return_value="completed_unverified") as run:
            self.app.dispatch(task, plan_for(task))
            self.assertEqual(run.call_args.args[0]["provider"], "cursor")
            self.pool.cache.data["providers"][X] = dict(ready=False)
            with self.assertRaisesRegex(ValueError, "提供方未就绪"):
                self.app.dispatch(task, plan_for(task))
            locate.assert_not_called()
            run.assert_called_once()

    def test_concurrent_reservation_has_only_one_winner(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        k = self.profile("shared")
        task = self.task(pin=k)
        barrier = Barrier(2)

        def reserve():
            barrier.wait(timeout=5)
            try:
                self.pool.reserve(task["steps"][0], task)
                return "reserved"
            except ValueError as exc:
                return str(exc)

        with ThreadPoolExecutor(max_workers=2) as workers:
            futures = [workers.submit(reserve) for _ in range(2)]
            results = [f.result() for f in futures]
        self.assertEqual(results.count("reserved"), 1)
        self.assertIn("预算账号使用中", " ".join(results))
        self.pool.finish(k, 42, False)
        self.assertEqual(self.pool.entry(k)["used"], 42)

    def test_cli_failure_does_not_mark_installed_client_missing_or_switch(self):
        clients = dict(codex="codex", agy="agy", cursor="cursor", t3=None)
        with patch("connections.available", return_value=clients):
            task = self.task(pin=C)
        error = connections.ExecutionFailure("login", "codex", "认证", {})
        with patch("connections.run_cli", side_effect=error) as run:
            with self.assertRaises(connections.ExecutionFailure):
                self.app.dispatch(task, plan_for(task))
            run.assert_called_once()
            self.assertEqual(self.pool.clients()["codex"], "codex")
            self.assertIn(C, self.pool.db["failures"])

    def test_endpoint_and_attachment_changes_cancel_before_reservation(self):
        k = self.profile("api", remote=True)
        row = self.pool.db["custom"][k]
        row["vision"] = True
        task = self.task(pin=k, vision=True)
        with patch.object(self.app, "execute") as run:
            for attr, value in (("url", "https://changed.invalid/v1"), ("model", "other"), ("vision", False)):
                with self.subTest(attr=attr), patch.dict(row, {attr: value}):
                    with self.assertRaises(ValueError):
                        self.app.dispatch(task, plan_for(task))
                    self.assertFalse(self.pool.entry(k).get("inflight"))
                    self.assertNotIn(k, self.pool.db["failures"])
            run.assert_not_called()
        ticket = self.app.preview_task(dict(prompt="Build a timer", pin=k))
        row["url"] = "https://changed.invalid/v1"
        with self.assertRaisesRegex(ValueError, "重新确认"):
            self.app.redeem(ticket)

    def test_quick_routing_matrix_matches_preview(self):
        api = self.profile("API", remote=True)
        local = self.profile("local", G)
        prompts = ["修复并发写入导致的数据丢失", "审查这个项目的安全性", "对比两种架构方案",
                   "把按钮往右移动一点", "解释一下闭包", "只读查看项目，列出所有依赖"]
        for mask in range(16):
            clients = {name: name if mask & (1 << i) else None
                       for i, name in enumerate(("codex", "agy", "cursor", "t3"))}
            with patch("connections.available", return_value=clients):
                self.pool._probe_until = 0
                for prompt in prompts:
                    for pin in ("auto", api, local):
                        with self.subTest(mask=mask, prompt=prompt, pin=pin):
                            task = self.app._prepare_task(dict(prompt=prompt, pin=pin))
                            expected = self.pool.plan(task)["steps"]
                            with patch("connections.available", side_effect=AssertionError("duplicate discovery")):
                                self.assertEqual(self.pool.plan(task, quick=True)["steps"], expected)

    def test_quick_dispatch_preserves_dialogue_without_affecting_routing(self):
        self.profile("quick")
        client = Client([_FakeResponse("answer")])
        turns = [dict(user="previous private request", assistant="previous answer")]
        with patch("connections.endpoint", return_value=(client, "fixture")):
            self.app.launch(dict(provider="router", prompt="不使用工具，继续上轮", autoDispatch=True,
                                 permission="default", context=turns))
            self.app._run_thread.join(5)
        self.assertEqual(len(client.calls), 1)
        request = client.calls[0]
        self.assertNotIn("tools", request)
        self.assertEqual(request["messages"][1:3], [dict(role="user", content=turns[0]["user"]),
            dict(role="assistant", content=turns[0]["assistant"])])
        job = self.app.board.data["jobs"][0]
        self.assertEqual(job["status"], "completed_unverified")
        self.assertNotIn("previous private request", str(job))
        self.assertTrue(job["stages"][0]["readonly"])
        self.assertGreater(next(iter(self.pool.db["ledger"].values()))["used"], 0)

    def answer_questions(self, *answers):
        remaining = iter(answers)
        events = []

        def receive(event, data, **kwargs):
            events.append((event, data))
            if event == 'approval.requested':
                self.assertEqual(data['kind'], 'question')
                choice, answer = next(remaining)
                self.assertTrue(self.app.handle('approve', dict(id=data['id'], kind='question', choice=choice, answer=answer)))

        stub = patch("desk.send", side_effect=receive)
        stub.start()
        self.addCleanup(stub.stop)
        return events

    def test_inline_chat_answers(self):
        self.profile('chat')
        events = self.answer_questions(('custom','苏州'), ('B',''))
        client = Client([])
        def respond(**request):
            client.calls.append(request)
            messages = request['messages']
            marker = messages[0]['content'].split('[[SG_ASK_')[1].split(']]')[0]
            if len(client.calls) == 1:
                return _FakeResponse('先确定出发地。\n[[SG_ASK_'+marker+']] {"question":"从哪里出发？"}')
            if len(client.calls) == 2:
                self.assertEqual(messages[-1], dict(role='user', content='苏州'))
                return _FakeResponse('[[SG_ASK_'+marker+']] {"question":"怎么出行？","options":'
                                     '[{"title":"自驾","detail":"方便停车"},{"title":"高铁","detail":"节省时间"}]}')
            self.assertIn('高铁', messages[-1]['content'])
            self.assertIn('苏州', str(messages))
            return _FakeResponse('从苏州乘高铁。')
        client.chat.completions.create = respond
        with patch("connections.endpoint", return_value=(client,'fixture')):
            self.app.launch(dict(provider="router", prompt="仅依据上文回复", autoDispatch=True))
            self.app._run_thread.join(6)
        self.assertFalse(self.app._running)
        self.assertEqual([d['content'] for e,d in events if e=='agent.message'],['先确定出发地。','从苏州乘高铁。'])
        self.assertEqual(len([1 for e,d in events if e=='model.usage']),3)
        self.assertNotIn('SG_ASK_',str(events))
        self.assertTrue(all('tools' not in r for r in client.calls))
        self.assertEqual(self.app.board.data['jobs'][0]['stages'][0]['input'],300)

    def test_question_checkpoint_reissues_without_replaying_actions(self):
        self.profile('recover')
        client = Client([tool('request_user_input', question='选择哪个项目？'), _FakeResponse('已确认。')])
        initial = self.app.request_input
        with patch.object(self.app,'request_input',side_effect=lambda q,o: initial(q,o,timeout=0.001)):
            with self.assertRaises(RunPaused):
                self.run_model(self.task(), client)
        self.assertEqual(len(client.calls),1)
        events = self.answer_questions(('custom','日报'))
        self.assertEqual(self.run_model(self.task(resume=True),client),'completed_unverified')
        self.assertEqual([d['title'] for e,d in events if e=='approval.requested'],['选择哪个项目？'])
        self.assertEqual(len(client.calls),2)
        self.assertIn('日报',client.calls[-1]['messages'][-1]['content'])

    def test_native_question_before_action(self):
        self.profile('writer')
        events = self.answer_questions(('custom','蓝色'))
        client = Client([_FakeResponse('先确认主题。', [
            _FakeToolCall('before', 'write_file', {'path':'bad.txt','content':'premature'}),
            _FakeToolCall('ask', 'request_user_input', {'question':'偏好哪种颜色？'})], 'tool_calls'),
            _FakeResponse('收到，蓝色。')])
        self.run_model(self.task(), client)
        self.assertFalse((self.ws/'bad.txt').exists())
        self.assertEqual([d['kind'] for e,d in events if e=='approval.requested'],['question'])
        results = {m['tool_call_id']:m['content'] for m in client.calls[1]['messages'] if m['role']=='tool'}
        self.assertIn('[skipped]',results['before'])
        self.assertEqual(json.loads(results['ask']),dict(choice='custom',answer='蓝色',permission=False))

    def test_cli_questions(self):
        events = self.answer_questions(('custom','按月份'), ('custom','按月份'), ('custom','按月份'))
        def reply(provider, prompt, ws, readonly, stop, emit, model, **kwargs):
            self.assertTrue(readonly)
            self.assertFalse(kwargs['full_access'])
            self.assertEqual(ws,self.ws)
            self.assertEqual(model,'fixture')
            if '按月份' in prompt:
                return '已按月份整理'
            marker = prompt.split('[[SG_ASK_')[1].split(']]')[0]
            return '[[SG_ASK_'+marker+']] {"question":"如何归类？"}'
        with patch('connections.run_cli',side_effect=reply) as cli:
            for provider in ('codex','cursor','agy'):
                data=dict(provider=provider,model='fixture',permission='readonly',prompt='查看报告')
                self.assertEqual(self.app.execute(data,plan_for(data)), 'completed_unverified')
            self.assertEqual(cli.call_count,6)
        self.assertEqual([d['content'] for e,d in events if e=='agent.message'],['已按月份整理']*3)

    def test_two_live_questions_are_isolated(self):
        from queue import Queue
        from uuid import uuid4
        from session_hub import SessionHub
        asks, done = Queue(), Queue()
        def send(event, data, sessionId):
            if event == 'approval.requested':
                asks.put((sessionId, data['id']))
            if event == 'done':
                done.put((sessionId, data['status']))
        def reply(provider,prompt,*args,**kwargs):
            if '继续本轮' in prompt:
                return '已收到'
            return '[[SG_ASK_'+prompt.split('[[SG_ASK_')[1].split(']]')[0]+']] {"question":"选哪个主题？"}'
        hub = SessionHub(self.app,send,lambda e,k:str(e),lambda p:True)
        with patch('desk.send',side_effect=send), patch('connections.run_cli',side_effect=reply) as cli:
            try:
                ids = [str(uuid4()),str(uuid4())]
                for sid in ids:
                    hub.handle('start',dict(sessionId=sid,**self.app.handle('workspaceIdentity',{}),
                                            provider='codex',permission='readonly',prompt='看看主题'))
                requests = dict(asks.get(timeout=4) for _ in ids)
                self.assertEqual(cli.call_count,2)
                a,b = ids
                def answer(sid,req,text):
                    return hub.handle('approve',dict(sessionId=sid,id=req,kind='question',choice='custom',answer=text))
                self.assertFalse(answer(a,requests[b],'串话'))
                self.assertTrue(answer(b,requests[b],'蓝色'))
                self.assertEqual(done.get(timeout=4),(b,'completed_unverified'))
                self.assertTrue(answer(a,requests[a],'黄色'))
                self.assertEqual(done.get(timeout=4),(a,'completed_unverified'))
                prompts=[c.args[1] for c in cli.call_args_list]
                self.assertEqual(len(prompts),4)
                self.assertIn('黄色',prompts[-1])
                self.assertNotIn('蓝色',prompts[-1])
                self.assertNotIn('串话',str(prompts))
            finally:
                hub.close()

    def test_cli_after_action_continues_readonly(self):
        self.answer_questions(('custom','绿色'))
        def reply(provider,prompt,ws,readonly,stop,emit,model,**kw):
            if '绿色' in prompt:
                self.assertTrue(readonly)
                self.assertFalse(kw['full_access'])
                return '只读核对完毕'
            self.assertFalse(readonly)
            self.assertTrue(kw['full_access'])
            emit('activity',dict(evidence={'tool':'edit_file'}))
            return '[[SG_ASK_'+prompt.split('[[SG_ASK_')[1].split(']]')[0]+']] {"question":"用哪种颜色？"}'
        with patch('connections.run_cli',side_effect=reply) as cli:
            data=dict(provider='codex',permission='full',prompt='Implement a new theme')
            self.assertEqual(self.app.execute(data,plan_for(data)), 'completed_unverified')
            self.assertEqual(cli.call_count,2)

    def test_cli_question_limit_and_external_handoff(self):
        from decisions import ReplyQuestion
        self.answer_questions(*[('custom', 'ok')]*ReplyQuestion.limit)
        def ask(provider,prompt,*args,**kwargs):
            if '[[SG_ASK_' not in prompt:
                return 'done'
            return '[[SG_ASK_'+prompt.split('[[SG_ASK_')[1].split(']]')[0]+']] {"question":"下一步呢？"}'
        with patch('connections.run_cli',side_effect=ask) as cli:
            for provider,status in [('t3','sent'),('codex','completed_unverified')]:
                data=dict(provider=provider,prompt='继续处理')
                self.assertEqual(self.app.execute(data,plan_for(data)),status)
            self.assertEqual(cli.call_count,ReplyQuestion.limit+2)
            self.assertEqual(cli.call_args_list[0].args[1],'继续处理')

    def test_stopped_question_does_not_continue(self):
        self.answer_questions(('stop',''))
        def question(provider,prompt,*args,**kwargs):
            marker = prompt.split('[[SG_ASK_')[1].split(']]')[0]
            return '[[SG_ASK_'+marker+']] {"question":"如何继续？"}'
        with patch('connections.run_cli',side_effect=question) as cli:
            data=dict(provider='codex',prompt='整理报告')
            with self.assertRaises(RunPaused):
                self.app.execute(data,plan_for(data))
            self.assertEqual(cli.call_count,1)

    def test_retry_is_not_a_second_measured_response(self):
        from llm_gateway import IncompleteStream
        self.profile("quick")
        client = Client([])
        with patch("connections.endpoint", return_value=(client, "fixture")), \
                patch("llm_gateway._wait"), patch("config.LLM_ATTEMPTS", 2), \
                patch.object(client.chat.completions, "create",
                             side_effect=[IncompleteStream("missing end"), _FakeResponse("ok")]):
            self.app.launch(dict(provider="router", prompt="仅依据上文回复", autoDispatch=True))
            self.app._run_thread.join(6)
        stage = self.app.board.data["jobs"][0]["stages"][0]
        self.assertEqual(stage["unreported"], 1)
        self.assertEqual(stage["requests"], 1)
        self.assertEqual(stage["status"], "completed_unverified")

    def test_history_rejects_system_role_and_oversize(self):
        for bad in [[dict(system="x")], [dict(user="x", assistant="y"*12001)],
                    [dict(user="x", assistant="y")]*62, "raw text"]:
            with self.assertRaises(ValueError):
                self.app.launch(dict(provider="local", prompt="hi", context=bad))

    def test_code_context_keeps_current_permission(self):
        self.profile("quick")
        with patch("connections.run_cli", return_value="ok") as cli:
            self.app.launch(dict(provider="codex", prompt="inspect current files", permission="readonly",
                                 context=[dict(user="previous task", assistant="previous response")]))
            self.app._run_thread.join(5)
            self.assertIn("previous response", cli.call_args.args[1])
            self.assertTrue(cli.call_args.args[3])
            self.assertFalse(cli.call_args.kwargs["full_access"])

    def test_goal_marks_interrupted_without_replay(self):
        self.app.board.begin(dict(prompt="run"))
        self.assertEqual(
            Board(self.home, self.ws).data["jobs"][0]["status"], "interrupted"
        )

    def test_quota_uses_right_pool_and_blocks_zero(self):
        now = time.time()
        ws = [
            dict(id="autoPercentUsed", at=now, reset=0, percent=0),
            dict(id="apiPercentUsed", at=now, reset=0, percent=70),
        ]
        snap = dict(providers={X: dict(windows=ws)})
        self.assertTrue(relevant(X, "default", snap, now)["blocked"])
        self.assertFalse(relevant(X, "paid", snap, now)["blocked"])
        self.assertTrue(relevant(X, "default", snap, now + 3600)["blocked"])

    def test_fairness_depletion_penalty_and_rollover(self):
        a, b = self.profile("a"), self.profile("b")
        pick = lambda: self.task()["steps"][0]["id"]
        self.assertEqual(pick(), a)
        self.pool.finish(a, 150, False)
        self.assertEqual(pick(), b)
        self.pool.finish(b, 200, True)
        self.assertEqual(pick(), a)
        self.pool.finish(a, 99850, False)
        self.assertEqual(pick(), b)
        with self.assertRaises(ValueError):
            self.task(pin=a)
        self.pool.entry(a)["day"] = "2000-01-01"
        self.assertEqual(self.pool.entry(a)["used"], 0)

    def test_profile_key_not_serialized_and_crash_reconciliation(self):
        k = self.profile("a", remote=True)
        self.pool.begin(k)
        self.assertNotIn(
            "secret-marker",
            self.pool.path.read_text(encoding="utf8") + json.dumps(self.pool.view()),
        )
        restarted = Pool(self.home)
        self.assertTrue(restarted.view()["rows"][k]["locked"])
        restarted.configure(dict(action="unlock", id=k, key="fresh"))
        self.assertTrue(restarted.view()["rows"][k]["blocked"])
        restarted.configure(dict(action="reconcile", id=k, used=250))
        self.assertEqual(restarted.view()["rows"][k]["remaining"], 99750)

    def test_config_requires_opt_in(self):
        with patch("config.BASE_URL", "https://remote.example/v1"), patch(
            "config.API_KEY", "secret-marker"
        ):
            self.assertEqual(len(self.pool.view()["rows"]), 3)
            self.pool.configure(dict(action="configured"))
            self.assertEqual(self.task()["steps"][0]["provider"], "configured")
            self.assertNotIn("secret-marker", self.pool.path.read_text(encoding="utf8"))
            with patch("config.MODEL", "changed"):
                with self.assertRaises(ValueError):
                    self.task()

    def test_edit_connection_identity_and_destination(self):
        k = self.profile("Original", G, remote=True)
        self.pool.configure(dict(action="audio", id=k))
        self.pool.configure(dict(action="vision", id=k))
        self.pool.finish(k, 4321, False)
        self.pool.configure(dict(action="toggle", id=k))
        self.pool.configure(dict(action="rules", routes=dict(self.pool.db["routes"],
            rules=[dict(provider=k, keywords=[], min=0, name="old")])))
        edit = dict(self.pool.db["custom"][k], action="edit", id=k, name="Renamed", model="new-model", cap=6000, family=X)
        result = self.app.handle("account", edit)
        row = result["rows"][k]
        self.assertEqual((row["name"], row["model"], row["family"], row["remaining"]), ("Renamed","new-model", X, 1679))
        self.assertTrue(row["disabled"] and row["audio"] and not row["vision"])
        self.assertEqual(self.pool.keys[k], "secret-marker")
        self.assertNotIn("secret-marker", json.dumps(result))
        saved = json.loads(self.pool.path.read_text(encoding="utf-8"))
        self.assertEqual(saved["routes"]["rules"][0]["provider"], k)
        self.assertNotIn("secret-marker", str(saved))
        for change in [dict(name="Codex"), dict(url="https://other.invalid/v1"),
                       dict(cap=-1), dict(url="http://remote.invalid/v1",key="new")]:
            with self.assertRaises(ValueError):
                self.pool.configure(dict(edit, **change))
            self.assertEqual(self.pool.db["custom"][k], saved["custom"][k])
            self.assertEqual(self.pool.keys[k], "secret-marker")
        with patch("control.write_json", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.pool.configure(dict(edit, key="unused", name="Not saved"))
        self.assertEqual(self.pool.keys[k], "secret-marker")
        self.pool.configure(dict(edit, url="https://other.invalid/v1", key="replacement"))
        self.assertEqual(self.pool.keys[k], "replacement")
        self.assertNotIn("replacement", self.pool.path.read_text(encoding="utf-8"))

    def test_edit_project_account_preserves_source_until_detached(self):
        with patch("config.BASE_URL", "https://project.invalid/v1"), patch("config.MODEL", "default"), patch("config.API_KEY", "env-only"):
            self.pool.configure(dict(action="configured"))
            k = next(iter(self.pool.db["custom"]))
            change = dict(self.pool.db["custom"][k], action="edit", id=k, name="项目模型", family="review", cap=50000)
            v = self.app.handle("account", change)
            self.assertEqual(v["rows"][k]["provider"], "configured")
            self.assertEqual(v["rows"][k]["name"], "项目模型")
            self.assertNotIn(k, self.pool.keys)
            self.assertNotIn("env-only", json.dumps(v))
            for extra in [dict(model="override"), dict(key="independent"), dict(url="https://other.invalid",detach=True)]:
                with self.assertRaises(ValueError):
                    self.pool.configure(dict(change, **extra))
            v = self.app.handle("account", dict(change, model="override", key="independent",detach=True))
            self.assertEqual(v["rows"][k]["provider"], "api")
            self.assertEqual(self.pool.keys[k], "independent")
            self.assertEqual(connections.config.MODEL, "default")
            self.assertEqual(connections.config.API_KEY, "env-only")

    def test_edit_native_and_local_accounts(self):
        self.pool.configure(dict(action="edit", id=C, model="example-id", name="项目实施"))
        self.assertEqual(self.pool.view()["rows"][C]["name"], "项目实施")
        self.assertEqual(self.pool.view()["rows"][C]["model"], "example-id")
        k = self.profile("local-fixture")
        self.pool.keys[k] = "local-old"
        change = dict(self.pool.db["custom"][k], action="edit", id=k, url="http://localhost:4444/v1")
        self.pool.configure(change)
        self.assertFalse(self.pool.keys[k])
        with self.assertRaises(ValueError):
            self.pool.configure(dict(change, url="https://remote.invalid"))

    def test_six_accounts_role_dispatch_and_exact_rule(self):
        gpt = self.profile("GPT API", C, remote=True)
        gemini = self.profile("Gemini API", G, remote=True)
        deepseek = self.profile("DeepSeek API", X, remote=True)
        self.pool._probe_until = 0
        with patch("connections.available", return_value=dict(codex=True, agy=True, cursor=True, t3=False)):
            for prompt, expected in [("实现跨模块任务调度", gpt), ("比较几种实现方案", gemini),
                                     ("按钮向左对齐", deepseek), ("整理一下缩进", deepseek)]:
                preview = self.app.preview_task(dict(prompt=prompt))
                self.assertEqual({row["id"] for row in preview["candidates"]}, {C, G, X, gpt, gemini, deepseek})
                self.assertEqual(self.app.redeem(preview)["steps"][0]["id"], expected, prompt)
                self.assertNotIn("secret-marker", json.dumps(preview))
            routes = dict(self.pool.db["routes"], fallback=gemini, rules=[
                dict(name="验收", provider=gpt, role="review", min=0, keywords=[]),
                dict(name="聊天", provider=deepseek, role="chat", min=0, keywords=[]),
            ])
            self.pool.configure(dict(action="rules", routes=routes))
            self.assertEqual(self.task(prompt="你好")["steps"][0]["id"], deepseek)
            self.assertEqual(self.task(prompt="你好",pin=X)["steps"][0]["id"], X)
            self.assertEqual(self.task(prompt="继续处理")["steps"][0]["id"], gemini)
            for question, expected_role in [("客户端升级有什么潜在风险", "review"), ("有没有更好的方法控制费用", "ideas")]:
                step = self.task(prompt=question)["steps"][0]
                self.assertEqual(step["role"], expected_role)
                self.assertTrue(step["readonly"])
            check = dict(prompt="帮我看看订单模块哪里有问题")
            preview = self.app.preview_task(check)
            self.assertIn("SVM", str(preview["reasons"]))
            self.assertTrue(preview["steps"][0]["readonly"])
            self.assertEqual(preview["steps"][0]["id"], gpt)
            self.pool.configure(dict(action="vision", id=gpt))
            p = self.app.preview_task(dict(check, vision=True))
            self.assertNotEqual(p["steps"][0]["id"], gpt)
            self.assertIn("图片", next(c for c in p["candidates"] if c["id"] == gpt)["blocked"])
            self.pool.finish(gpt, 0, True)
            self.assertNotEqual(self.task(**check)["steps"][0]["id"], gpt)
            self.pool.finish(gpt, 100000, False)
            self.assertNotEqual(self.task(**check)["steps"][0]["id"], gpt)
            self.pool.configure(dict(action="remove", id=gpt))
            self.pool.configure(dict(action="remove", id=gemini))
            self.assertEqual(self.pool.db["routes"]["fallback"], C)
            self.assertEqual(len(self.pool.db["routes"]["rules"]), 1)
            with self.assertRaises(ValueError):
                self.pool.configure(dict(action="rules", routes=routes))

    def test_rules_and_hard_gates(self):
        self.profile("c")
        g = self.profile("g", G)
        rules = dict(
            self.pool.db["routes"],
            rules=[dict(name="timer", provider=G, min=0, keywords=["timer"])],
        )
        self.pool.configure(dict(action="rules", routes=rules))
        self.assertEqual(self.task()["steps"][0]["id"], g)
        self.pool.configure(dict(action="toggle", id=g))
        self.assertNotEqual(self.task()["steps"][0]["id"], g)
        with self.assertRaises(ValueError):
            self.task(flow="chain")
        with self.assertRaises(ValueError):
            self.task(flow="chain", readonly=True)

    def test_ticket_stale_replay_and_selection_change(self):
        a = self.profile("a")
        self.profile("b")
        p = self.app.preview_task(dict(prompt="build timer"))
        self.pool.finish(a, 100000, False)
        with self.assertRaises(ValueError):
            self.app.redeem(p)
        p = self.app.preview_task(dict(prompt="build timer"))
        self.app.redeem(p)
        with self.assertRaises(ValueError):
            self.app.redeem(p)
        p = self.app.preview_task(dict(prompt="build timer"))
        with patch("dispatch.time.monotonic", return_value=time.monotonic() + 121):
            with self.assertRaises(ValueError):
                self.app.redeem(p)

    def test_chain_handoff_and_accounting(self):
        c, g, x = self.profile("c"), self.profile("g", G), self.profile("x", X)
        t = self.task(flow="chain")
        self.assertEqual([s["id"] for s in t["steps"]], [g, c, x])
        client = Client(
            [
                _FakeResponse("options"),
                _FakeResponse("changes"),
                _FakeResponse("review"),
            ]
        )
        self.assertEqual(self.run_model(t, client), "completed_unverified")
        self.assertEqual(len(client.calls), 3)
        self.assertIn("options", str(client.calls[1]["messages"]))
        self.assertIn("changes", str(client.calls[2]["messages"]))
        for i in (0, 2):
            self.assertNotIn(
                "write_file", [s["function"]["name"] for s in client.calls[i]["tools"]]
            )
        self.assertEqual([self.pool.entry(k)["used"] for k in (g, c, x)], [150] * 3)

    def test_local_tool_denial_does_not_penalize_account_or_failover(self):
        from client_failure import ExecutionFailure
        key=self.profile("reviewer",G)
        task=self.task(pin=key)
        original=time.time()-10
        self.pool.db["failures"][key]=original
        failure=ExecutionFailure("denied","agy","调用工具",{})
        with patch.object(self.app,"execute",side_effect=failure) as run:
            with self.assertRaises(ExecutionFailure):
                self.app.dispatch(task,plan_for(task))
        self.assertEqual(run.call_count,1)
        self.assertEqual(self.pool.db["failures"][key],original)
        self.assertEqual(self.app.board.data["jobs"][0]["stages"][0]["failure_code"],"denied")

    def test_no_failover_after_failure(self):
        self.profile("c")
        self.profile("g", G)
        t = self.task(flow="chain")
        with patch.object(
            self.app, "execute", side_effect=RuntimeError("offline")
        ) as fn:
            with self.assertRaises(RuntimeError):
                self.app.dispatch(t, plan_for(t))
            self.assertEqual(fn.call_count, 1)
            self.assertEqual(self.app.board.data["jobs"][0]["status"], "error")

    def test_child_forbidden_write_and_recursive_tool(self):
        k = self.profile("a")
        client = Client(
            [
                tool("write_file", path="bad.txt", content="bad"),
                tool("delegate_task", task="nested"),
                _FakeResponse("investigated"),
            ]
        )
        with patch.object(self.app, "request_approval") as gate:
            self.assertEqual(
                self.run_model(self.task(flow="child"), client), "completed_unverified"
            )
            gate.assert_not_called()
        self.assertFalse((self.ws / "bad.txt").exists())
        for req in client.calls[1:]:
            self.assertIn("unavailable", req["messages"][-1]["content"])
        self.assertEqual(self.pool.entry(k)["used"], 450)
        job = self.app.board.data["jobs"][0]
        self.assertEqual(len(job["children"]), 1)
        self.assertEqual(job["children"][0]["tokens"], 450)

    def test_denied_child_skips_execution(self):
        self.profile("a")
        client = Client([tool("delegate_task", task="inspect"), _FakeResponse("done")])
        with patch.object(self.app, "request_approval", return_value=False) as gate:
            self.run_model(self.task(), client)
            gate.assert_called_once()
        self.assertIn("declined", client.calls[-1]["messages"][-1]["content"])
        self.assertEqual(self.app.board.data["jobs"][0]["children"], [])

    def test_parent_charge_includes_child_once(self):
        k = self.profile("a")
        client = Client(
            [
                tool("delegate_task", task="inspect"),
                _FakeResponse("findings"),
                _FakeResponse("done"),
            ]
        )
        with patch.object(self.app, "request_approval", return_value=True):
            self.run_model(self.task(), client)
        self.assertEqual(self.pool.entry(k)["used"], 450)
        job = self.app.board.data["jobs"][0]
        self.assertEqual(job["children"][0]["tokens"], 150)
        self.assertIn("findings", client.calls[-1]["messages"][-1]["content"])

    def test_remaining_cap_stops_before_request_and_resume_same_id(self):
        k = self.profile("a", cap=1)
        client = Client([_FakeResponse("done")])
        with self.assertRaises(RunPaused):
            self.run_model(self.task(), client)
        self.assertFalse(client.calls)
        cp = RunCheckpoint(self.ws).load()
        self.pool.configure(dict(action="limit", id=k, cap=150000))
        self.profile("other")
        t = self.task(resume=True)
        self.assertEqual(t["steps"][0]["id"], k)
        self.run_model(t, client)
        self.assertEqual(cp["run_id"], RunCheckpoint(self.ws).load()["run_id"])
        self.assertEqual(self.pool.entry(k)["used"], 150)

    def test_resume_delta(self):
        k = self.profile("a")
        client = Client(
            [_FakeResponse("partial", finish_reason="length"), _FakeResponse("done")]
        )
        with self.assertRaises(RunPaused):
            self.run_model(self.task(), client)
        self.assertEqual(self.pool.entry(k)["used"], 150)
        self.run_model(self.task(resume=True), client)
        self.assertEqual(self.pool.entry(k)["used"], 300)

    def test_sql_artifact_does_not_mean_workspace_readonly(self):
        p="Implement the following. Produce exactly one read-only SQLite SELECT"
        self.assertEqual(plan_for(dict(prompt=p)).intent,"build")
        for warning in ["Do not modify files. ","只读，", "Read-only. "]:
            self.assertEqual(plan_for(dict(prompt=warning+p)).intent,"inspect")
        self.assertEqual(plan_for(dict(prompt=p,readonly=True)).intent,"inspect")

    def test_adaptive_review_stops_only_after_verified_build(self):
        a,b=self.profile("writer"),self.profile("reviewer",G)
        for adaptive,first,count in ((True,"completed_passed",1),(False,"completed_passed",2),
                                     (True,"completed_unverified",2),(True,"completed_failed_acceptance",1)):
            t=self.task(flow="pair",pins=dict(build=a,review=b),adaptive=adaptive)
            def fake(data,plan):
                self.app.last_answer="handoff"
                return first if data["account"]==a else "completed_unverified"
            with patch.object(self.app,"execute",side_effect=fake) as fn:
                self.app.dispatch(t,plan_for(t))
                self.assertEqual(fn.call_count,count)
                self.assertEqual(self.app.last_answer,"handoff")
                stage=self.app.board.data["jobs"][0]["stages"][0]
                self.assertEqual(bool(stage.get("review_skipped")),adaptive and first=="completed_passed")

    def test_pair_pins_and_account_usage(self):
        c,g=self.profile("writer"),self.profile("checker",G)
        t=self.task(flow="pair",pins=dict(build=g,review=c),compact=True)
        self.assertEqual([s["id"] for s in t["steps"]],[g,c])
        client=Client([_FakeResponse("draft"),_FakeResponse("checked")])
        self.run_model(t,client)
        self.assertIn("draft",str(client.calls[1]["messages"]))
        self.assertNotIn("write_file",[t["function"]["name"] for t in client.calls[1]["tools"]])
        for s in self.app.board.data["jobs"][0]["stages"]:
            self.assertEqual((s["input"],s["output"],s["cached"]),(100,50,60))
        for pins in ({"build":c,"review":c},{"build":"missing"}):
            with self.assertRaises(ValueError):
                self.task(flow="pair",pins=pins)
        with self.assertRaises(ValueError):
            self.task(flow="pair",readonly=True)

    def test_three_stage_pin_enforces_separate_review(self):
        a,b,c=self.profile("a"),self.profile("b"),self.profile("c")
        t=self.task(flow="chain",pins={"ideas":b,"build":a,"review":c})
        self.assertEqual([s["id"] for s in t["steps"]],[b,a,c])
        with self.assertRaises(ValueError):
            self.task(flow="chain",pins=dict(ideas=b,build=c,review=c))

    def test_agy_public_reply_fallback(self):
        from activity import ClientEvents

        def parse(*steps, response="", status="SUCCESS", conversation="a"):
            client = ClientEvents("agy", lambda *_: None)
            for i, kind, state, text in steps:
                client.accept(json.dumps(dict(event="step_update", step_update=dict(
                    conversation_id="a", step_index=i, step_type=kind, state=state, text_delta=text))))
            client.accept(json.dumps(dict(event="result", result=dict(
                status=status, conversation_id=conversation, response=response))))
            return connections.agy_result(client.last, lambda *_: None)

        start = (1, "agent_response", "ACTIVE", "可见")
        end = (1, "agent_response", "DONE", "正文")
        hidden = (2, "thinking", "DONE", "private")
        self.assertEqual(parse(start, end, response="  "), "可见正文")
        self.assertEqual(parse(start, end, response="final"), "final")
        self.assertEqual(parse(start, end, hidden, (3, "agent_response", "DONE", "answer")), "answer")
        for steps in [(start,), (hidden,), (start, end, (2, "tool_call", "DONE", "private"))]:
            with self.assertRaisesRegex(RuntimeError, "正文"):
                parse(*steps)
        with self.assertRaises(RuntimeError):
            parse(start, end, status="ERROR")
        with self.assertRaises(RuntimeError):
            parse(start, end, conversation="b")

    def test_agy_structured_stdin_and_usage(self):
        prompt="中文\nsecond line & quotes ' "
        with patch("connections.locate",return_value=("agy.exe","agy")):
            cmd=connections.command("agy",True,"gemini-4-neon")
        self.assertIn("plan",cmd)
        self.assertEqual(cmd.count("stream-json"),2)
        body=connections.cli_input("agy",prompt)
        self.assertEqual(len(body.splitlines()),1)
        self.assertEqual(json.loads(body),{"event":"user","message":{"content":prompt}})
        frame={"event":"result","result":{"status":"SUCCESS","response":"ok",
            "usage":{"input_tokens":100,"output_tokens":33,"thinking_tokens":23,"cache_read_tokens":50,"total_tokens":133}}}
        events=[]
        text=connections.agy_result('{"event":"init"}\n'+json.dumps(frame),lambda k,d:events.append(d))
        self.assertEqual(text,"ok")
        self.assertEqual(events,[dict(input=100,output=33,cached=50,total=133,reasoning=23)])
        with self.assertRaises(RuntimeError):
            connections.agy_result('{"event":"result","result":{"status":"ERROR"}}',lambda *_:None)

    def test_pin_generic_and_explicit_block(self):
        chosen = self.profile("DeepSeek", family="balanced")
        self.profile("Other")
        self.assertEqual(self.task(pin=chosen)["steps"][0]["id"], chosen)
        self.pool.configure(dict(action="preference", id=chosen, family=X))
        self.assertEqual(self.task(pin=chosen, stage="small")["steps"][0]["base"],100)
        self.pool.configure(dict(action="toggle",id=chosen))
        with self.assertRaisesRegex(ValueError,"DeepSeek"):
            self.task(pin=chosen)
        with self.assertRaisesRegex(ValueError,"已移除"):
            self.task(pin="deleted")

    def test_preview_guard(self):
        self.assertFalse(self.app.handle("previewInfo",{})["available"])
        (self.ws/"index.html").write_text("<b>ok</b>")
        self.assertTrue(self.app.handle("previewInfo",{})["available"])
        with self.assertRaisesRegex(ValueError,"项目已变化"):
            self.app.handle("preview",dict(workspace="not-the-same-project"))

    def make_cycle(self):
        k = self.profile("Local")
        board = self.app.board
        goal = board.change(dict(action="create", title="Project", steps="Build app", criteria="Tests"))["goals"][0]
        task = self.task(goal=goal["id"], index=0, pin=k)
        return goal,task

    def test_goal_carries_progress_reopens_and_checks_evidence(self):
        g,task = self.make_cycle()
        seen=[]
        def answer(data,plan):
            seen.append(data["prompt"])
            text = "NEXT: file written" if len(seen)==1 else "GOAL_DONE: checked 3 tests"
            self.app.emit("agent.message",dict(content=text))
            return "completed_passed" if len(seen)==3 else "completed_unverified"
        with patch.object(self.app, "execute", side_effect=answer):
            self.assertEqual(self.app.run_goal(task, 50, plan_for),"paused")
            self.assertIn("file written",seen[1])
            self.assertFalse(g["evidence"])
            self.app.board=Board(self.home,self.ws)
            self.app.board.change(dict(action="resume",goal=g["id"]))
            self.assertEqual(self.app.run_goal(task, 1, plan_for),"completed_passed")
            self.assertIn("checked 3 tests",seen[2])
            self.assertEqual(self.app.board.goal(g["id"])["status"],"completed")

    def test_verified_goal_requires_nonempty_redacted_handoff(self):
        g, task = self.make_cycle()
        for line in ("GOAL_DONE:", "GOAL_DONE:  ", "GOAL_DONE: token=not-a-test", "GOAL_DONE: N/A"):
            def reply(data, plan):
                self.app.emit("agent.message", dict(content=line))
                return "completed_passed"
            with patch.object(self.app, "execute", side_effect=reply):
                self.assertEqual(self.app.run_goal(task,1,plan_for), "paused")
            self.assertFalse(g["evidence"])
            self.assertNotIn("not-a-test", g["cycle"]["summary"])
            self.app.board.change(dict(action="resume",goal=g["id"]))
        def verified(data,plan):
            self.app.emit("agent.message", dict(content="GOAL_DONE：task.test.cjs 通过 2 项"))
            return "completed_passed"
        with patch.object(self.app,"execute",side_effect=verified):
            self.assertEqual(self.app.run_goal(task,1,plan_for),"completed_passed")
        saved=Board(self.home,self.ws).goal(g["id"])
        self.assertEqual(saved["status"], "completed")
        self.assertEqual(saved["evidence"][0]["source"], "verified")
        self.assertIn("通过 2 项",saved["evidence"][0]["text"])

    def test_goal_stall_pause_and_interrupted_reopen(self):
        g,task = self.make_cycle()
        def answer(data,plan):
            self.app.emit("agent.message",dict(content="NEXT: same step"))
            return "completed_unverified"
        with patch.object(self.app,"execute",side_effect=answer):
            self.assertEqual(self.app.run_goal(task,1000,plan_for),"paused")
        self.assertEqual(g["cycle"]["total"],2)
        g.update(status="active")
        g["cycle"]["state"]="running"
        self.app.board.save()
        restored=Board(self.home,self.ws).goal(g["id"])
        self.assertEqual(restored["status"],"paused")
        self.assertEqual(restored["cycle"]["total"],2)

    def test_goal_long_run_and_stop(self):
        g,task=self.make_cycle()
        def answer(data,plan):
            n=g["cycle"]["total"]
            if n==125:
                self.app._stop_event.set()
            self.app.emit("agent.message",dict(content=f"NEXT: round {n}"))
            return "completed_unverified"
        with patch.object(self.app,"execute",side_effect=answer), patch.object(self.app._stop_event,"wait",return_value=False):
            self.assertEqual(self.app.run_goal(task,1000,plan_for),"paused")
        self.assertEqual(g["cycle"]["total"],125)
        self.assertEqual(g["status"],"paused")
        self.assertEqual(len(self.app.board.data["jobs"]),125)
        self.assertEqual(self.app.board.data["jobs"][1]["handoff"],"NEXT: round 124")

    def test_goal_budget_blocks_next_request(self):
        g,task=self.make_cycle()
        def answer(data,plan):
            data["_debit"]=100000
            self.app.emit("agent.message",dict(content="NEXT: first"))
            return "completed_unverified"
        with patch.object(self.app,"execute",side_effect=answer) as execute:
            with self.assertRaisesRegex(ValueError,"日预算"):
                self.app.run_goal(task,12,plan_for)
            self.assertEqual(execute.call_count,1)
            self.assertEqual(g["status"],"paused")

    def test_safe_cli_model(self):
        with patch("connections.locate", return_value=("t3.cmd", "t3")):
            with self.assertRaises(ValueError):
                connections.command("t3", False, "bad & echo")
            with self.assertRaises(ValueError):
                connections.command("t3", True, "default")
            self.assertEqual(connections.command("t3", False, "test").count("test"), 1)
