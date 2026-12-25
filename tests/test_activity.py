"""Public CLI progress is observable before exit and isolated from raw output."""
import json
import os
import threading
import time
import unittest
from activity import ClientEvents, LiveOutput


class Timeline(unittest.TestCase):
    def setUp(self):
        self.log = []
        self.cli = ClientEvents('codex', lambda kind,d: self.log.append((kind,d)))

    def item(self, kind, event="item.completed", **fields):
        self.cli.accept(json.dumps(dict(type=event, item=dict(type=kind, **fields))))

    def test_display_only(self):
        self.cli.accept(b"bad json")
        self.item("reasoning",text="private_marker")
        self.item("reasoning",text="private_marker",summary="public synopsis")
        self.item("agent_message",phase="commentary",text="inspect alert.py")
        self.item("command_execution",id="c",command="Get-Content alert.py",exit_code=1,aggregated_output="API_KEY=private_marker")
        self.item("file_change",id="f",changes=[dict(kind="update",path="alert.py",diff="private_marker")])
        self.item("agent_message",text="answer only")
        self.cli.accept('{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":5,"cached_input_tokens":60,"reasoning_output_tokens":3}}')
        text=json.dumps(self.log,ensure_ascii=False)
        self.assertNotIn("private_marker",text)
        self.assertNotIn("answer only",text)
        self.assertIn("public synopsis",text)
        self.assertIn("inspect alert.py",text)
        self.assertTrue(any(v.get("state")=="error" for k,v in self.log))
        self.assertEqual(self.cli.last,"answer only")
        self.assertEqual(self.log[-1][1]["reasoning"],3)

    def test_line_before_close(self):
        a,b=os.pipe()
        live=LiveOutput(os.fdopen(a,'rb'),self.cli)
        msg=json.dumps({"type":"item.completed","item":{"type":"agent_message","text":"你好","phase":"commentary"}},ensure_ascii=False).encode()+b'\n'
        with os.fdopen(b,'wb',buffering=0) as pipe:
            pipe.write(msg[:msg.index('你'.encode())+1])
            live.pump()
            self.assertFalse(self.log)
            pipe.write(msg[msg.index('你'.encode())+1:])
            for _ in range(100):
                live.pump()
                if self.log:
                    break
                time.sleep(.01)
            self.assertEqual(self.log[0][1]["detail"],"你好")
            pipe.write(b'{"type":"item.completed","item":{"type":"agent_message","text":"reply"}}')
        live.pump(final=True)
        self.assertEqual(self.cli.last,"reply")
        self.assertTrue(live.closed.is_set())

    def test_gemini(self):
        cli=ClientEvents("agy",self.cli.emit)
        cli.accept('{"event":"tool_call","name":"list","args":{"key":"private_marker"}}')
        cli.accept('{"event":"result","result":{"response":"final","status":"SUCCESS"}}')
        self.assertNotIn("private_marker",str(self.log))
        self.assertEqual(json.loads(cli.last)["result"]["response"],"final")

    def test_unlabelled_progress(self):
        self.item("agent_message",text="API_KEY=private_marker")
        self.item("agent_message",text="done")
        self.assertEqual(self.cli.last,"done")
        self.assertNotIn("private_marker",str(self.log))

    def test_step_pairing(self):
        cli=ClientEvents("agy",self.cli.emit)
        def send(index,state,**info):
            cli.accept(json.dumps(dict(event="step_update",step_update=dict(step_index=index,
                step_type="tool",tool_name="read_file",state=state,tool_info=info))))
        send(2,"ACTIVE",parameters=json.dumps(dict(file_path="docs/obs.ini",start_line=4,token="private_marker")))
        send(3,"ACTIVE",parameters=dict(path="other.ini"))
        send(3,"DONE",result=dict(content=[dict(type="text",text="logo.png"),dict(type="thinking",text="private_marker")]))
        send(2,"ERROR",error=dict(message="No such file or directory",code="ENOENT",token="private_marker"))
        send(4,"DONE",parameters=dict(path=".env"),output="private_marker")
        first,second,third=[entry['evidence'] for _,entry in self.log]
        self.assertEqual(first['output'],'logo.png')
        self.assertEqual(second['fields'],{'文件路径':'docs/obs.ini','起始行':'4'})
        self.assertIn('No such file',second['failure'])
        self.assertIn('ENOENT',second['failure'])
        self.assertEqual(second['index'],2)
        self.assertIn('敏感',third['output'])
        self.assertNotIn('private_marker',str(self.log))

    def test_mcp(self):
        self.item("mcp_tool_call","item.started",id="a",tool="read_file",arguments={"path":"report.md","secret":"private_marker"})
        self.item("mcp_tool_call",id="a",tool="read_file",result={"content":[{"type":"text","text":"report line"}]})
        detail=self.log[-1][1]["evidence"]
        self.assertEqual(detail["fields"]["路径"],"report.md")
        self.assertEqual(detail["output"],"report line")
        self.assertNotIn('private_marker',str(self.log))

    def test_readonly_inventory(self):
        import tempfile
        from pathlib import Path
        from connections import readonly_inventory
        with tempfile.TemporaryDirectory() as d:
            base=Path(d)
            for name in ['.env','src/app.py','src/token.txt','node_modules/lib/a.js','.git/config','auth.json']:
                file=base/name
                file.parent.mkdir(exist_ok=True,parents=True)
                file.write_text('private_marker')
            self.assertEqual(readonly_inventory(base,'简单打招呼'),[])
            self.assertEqual(readonly_inventory(base,'看看项目结构并分析'),['src/','src/app.py'])
