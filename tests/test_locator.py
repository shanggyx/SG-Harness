from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from locator import SourceIndex, locate


class TestLocator(TestCase):
    def test_symbol(self):
        idx = SourceIndex([('example.py', 'ImportError WidgetState ' * 10), ('app.py', 'class WidgetState: pass')])
        self.assertEqual(idx.locate('WidgetState ImportError')[0], 'app.py')
        self.assertEqual(idx.locate('never_found'), [])

    def test_paths_and_limits(self):
        with TemporaryDirectory() as root:
            ws = Path(root)
            for name in ['a.py','tests/b.py','.hidden.py','.venv/pkg/c.py','test_a.py','notes.txt']:
                path = ws / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('def widget_state(): pass',encoding='utf8')
            self.assertEqual(locate(ws,'widget_state()').splitlines()[1:], ['a.py'])
            self.assertIn('上限',locate(ws,'widget_state',limit=1))
            self.assertIn('关键词',locate(ws,'查找函数'))
