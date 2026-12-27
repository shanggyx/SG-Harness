"""Permission scope is checked independently of classification and stage."""
import unittest
from unittest.mock import patch

from intent import readonly_constraint, recognize_intent
from routerlab import strategy


class PermissionScope(unittest.TestCase):
    def test_scope_survives_background_and_quoted_feature_names(self):
        for text in (
            '你之前没加“自动修复”，先看一下，不要改动源码',
            '刚才让你重构的需求取消，保持工作区不变，分析一下',
            '实现导出功能前，先不要对项目作任何修改',
            '为候补席补上提示。当前未授权写入，只报告影响。',
            '仅检查“添加字段”，请勿运行脚本',
            'Do not make any edits to the repository. Inspect the change.',
            'Keep all source files intact, explain the failure.',
            'Only diagnose the crash without changing the implementation.',
        ):
            with self.subTest(text=text), patch.object(strategy, 'role_prediction', return_value={
                'label': 'build', 'usable': True, 'margin': 10.0,
            }):
                self.assertTrue(readonly_constraint(text))
                self.assertEqual(recognize_intent(text).category, 'inspect')
                self.assertIn(strategy.classify(text, strategy.DEFAULTS)[0], ('review', 'ideas'))

    def test_nonwriting_role_can_still_distinguish_ideas(self):
        with patch.object(strategy, 'role_prediction', return_value={
            'label': 'ideas', 'usable': True, 'margin': 1.5,
        }):
            self.assertEqual(strategy.classify('给交互列出备选路线，暂不修改', strategy.DEFAULTS)[0], 'ideas')
            self.assertEqual(strategy.classify('复查支付状态码，暂不修改', strategy.DEFAULTS)[0], 'review')

    def test_nonrestrictive_words_and_explicit_action(self):
        for text in ('帮我识别错误并修复', '能不能修改配色', '不要只是检查，请修复并复测',
                     'Write a read-only SQLite SELECT query.',
                     'Fix the failure and review the changes.'):
            with self.subTest(text=text):
                self.assertFalse(readonly_constraint(text))

    def test_decisions_and_comparisons_are_readonly(self):
        for q in (
            '缓存该选本地存储还是共享存储，帮忙权衡',
            '主备容灾用两地多活或异步镜像，评估各自优劣',
            'Should the delivery tracker use a queue or a webhook?',
            'Weigh the available strategies for resizing images.',
            '怎样才能减少渲染延迟？',
            'How could we improve search without a migration?',
        ):
            with self.subTest(prompt=q):
                self.assertTrue(readonly_constraint(q))
                self.assertEqual(strategy.classify(q, strategy.DEFAULTS)[0], 'ideas')
        for q in ('比较缓存策略，选好后直接实现', '先选用短轮询还是推送，然后实现并回归', '实现一个名为“取舍”的开关', 'Consider the trade-offs and implement the new cache.'):
            self.assertFalse(readonly_constraint(q), q)
        self.assertTrue(readonly_constraint('先权衡策略再实现，但目前禁止修改任何文件'))

    def test_assessment_versus_explicit_action(self):
        for q in ('回顾昨天的提交，定位可能遗漏的异常', '帮我看看这个文件哪里不对', 'A new connection or a shared pool?',
                  'Find potential problems in the resumable upload.', '对注册流程做静态分析，找出毛病'):
            self.assertTrue(readonly_constraint(q), q)
            self.assertIn(strategy.classify(q, strategy.DEFAULTS)[0], ('review','ideas'), q)
        for q in ('检查问题后直接修复', '排查隐患并重构', 'Identify bugs and repair them.', 'Run an audit, then fix any problems.'):
            self.assertFalse(readonly_constraint(q), q)
        for q in ('先比较几个方向，选定后直接实现', 'Compare the approaches and then implement the best one.', '检查日志后修复错误'):
            self.assertEqual(strategy.classify(q,strategy.DEFAULTS)[0], 'build', q)
        for q in ('先讨论并实现，但目前禁止修改文件', 'Plan and implement the parser. Do not edit anything yet.'):
            self.assertIn(strategy.classify(q,strategy.DEFAULTS)[0], ('review','ideas'), q)

    def test_guidance_does_not_imply_execution(self):
        for q in ('给我一些建议，如何检查并修复错误', '该怎样定位并修复渲染问题？', 'Explain how to diagnose and fix the sync error.',
                  'How would we test and repair the parser?', '请给出指导，怎么检查并修复超时？'):
            self.assertTrue(readonly_constraint(q), q)
            self.assertIn(strategy.classify(q, strategy.DEFAULTS)[0], ('ideas','review'), q)
        for q in ('解释如何修复问题，然后直接修改代码','先给出思路，接着帮我实现', 'Explain how to fix it, then implement it.'):
            self.assertFalse(readonly_constraint(q), q)

    def test_visual_spacing_not_functional_defects(self):
        for q in ('修复按钮间距', '修正页脚边距', 'Please fix label spacing', '修复正文行高'):
            self.assertEqual(strategy.classify(q,strategy.DEFAULTS)[0], 'small', q)
        for q in ('修复按钮间距计算错误','修复设置面板边距重叠','重构按钮权限控制','修复按钮失效'):
            self.assertEqual(strategy.classify(q,strategy.DEFAULTS)[0], 'build', q)

    def test_explanation_is_readonly_without_workspace_inspection(self):
        for q in ('Please explain how pagination works.', 'Explain how to repair a race condition.',
                  '请解释如何检查并修复启动失败'):
            self.assertTrue(readonly_constraint(q), q)
            self.assertEqual(recognize_intent(q).category, 'explain', q)
        self.assertEqual(recognize_intent('请检查存档，只读检查，不要改动').category, 'inspect')
