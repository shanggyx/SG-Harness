from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import json
from execution_details import safe, tool_detail, command_data, Snapshots, patch
from activity import ClientEvents


class Details(unittest.TestCase):
    def test_cause(self):
        for output,expected in [("AssertionError: 8052", "断言"),("FileNotFoundError","路径"),
                                ("Permission denied","权限"),("", "无法确认")]:
            data=command_data("python check.py",output,1)
            self.assertIn(expected,data["reason"])
        self.assertIn("未匹配",command_data("rg example","(no output, exit_code=1)",1)["reason"])
        self.assertEqual(command_data("Get-Content -LiteralPath 'a b.py'", "",0)["paths"],["a b.py"])

    def test_delegated_failure(self):
        self.assertIn("Python 别名",command_data('python check.py',r'WindowsApps\python.exe 系统无法访问此文件。',1)['reason'])
        self.assertIn("未返回退出码",command_data('python check.py','',None,True)['reason'])
        data,_=tool_detail(Path.cwd(),'tool.result',dict(tool='grep_code',args={'pattern':'flag'},result='a.py:2: flag\nb.py:1: flag'),{})
        self.assertEqual(data['paths'],['a.py','b.py'])

    def test_redaction(self):
        self.assertNotIn('marker',safe('API_KEY = marker'))
        self.assertNotIn('marker',command_data('cat .env','marker',0)['output'])
        self.assertNotIn('marker',command_data('cat "x/.env.local"','marker',0)['output'])
        self.assertNotIn('marker',safe('Bearer marker'))
        self.assertNotIn('marker',safe('https://example.com/?token=marker'))
        self.assertLess(len(safe('x'*50000)),3700)

    def test_exit_code(self):
        for tool,out,rc,failed in [('run_bash','[exit_code=1]\nAssertionError',1,True),
                                   ('quick_verify','[PASS] (exit=0) a\n[FAIL] (exit=2) b',2,True),
                                   ('quick_verify','[FAIL] (exit=timeout) x\nTimed out',None,True),
                                   ('run_bash','(no output, exit_code=0)',0,False)]:
            d,bad=tool_detail(Path.cwd(),'tool.result',dict(tool=tool,args={'command':'x'},result=out),{})
            self.assertEqual((d['exit'],bad),(rc,failed))

    def test_real_edit_and_snapshot(self):
        with TemporaryDirectory() as d:
            root=Path(d).resolve()
            file=root/'a.py'
            file.write_text('print(1)')
            snapshots=Snapshots(root)
            cache={}
            payload=dict(tool='edit_file',agent='coder',id='1',args=dict(path='a.py'))
            tool_detail(root,'tool.start',payload,cache)
            file.write_text('print(2)')
            evidence,failed=tool_detail(root,'tool.result',payload,cache)
            self.assertFalse(failed)
            self.assertFalse(cache)
            changes=evidence['changes'][0]
            self.assertIn('-print(1)\n+print(2)',changes['diff'])
            rows=[]
            cli=ClientEvents('codex',lambda _,p:rows.append(p),root,snapshots)
            cli.accept(json.dumps(dict(type='item.completed',item=dict(type='file_change',changes=[dict(kind='update',path=str(file))]))))
            self.assertEqual(rows[0]['evidence']['changes'][0],changes)
            self.assertNotIn('diff',snapshots.change('../a.py','update'))
            self.assertNotIn('diff',patch('large',None,'x'))
