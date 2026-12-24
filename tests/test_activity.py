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
