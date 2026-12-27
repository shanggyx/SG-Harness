"""Cross-check direct permission planning and auto-dispatch role selection, with no CLI calls."""
import unittest

from desk import plan_for
from routerlab.strategy import classify, DEFAULTS


class PermissionRouting(unittest.TestCase):
    def test_investigation_keeps_the_workspace_read_only(self):
        for text in [
            "看看日志就好，先不修复",
            "只找出重复入队的原因，暂时不修",
            "先看看报错，先别修复",
            "请勿改动代码，查找异常原因",
            "报错原因是什么？不允许写文件",
            "Do not alter project files; diagnose crashes.",
            "Review the fix for the payment flow.",
            "检查修复结果是否正确",
            "检查代码并给出修复建议",
            "Review the implementation and suggest a fix.",
            "为什么点击保存会报错？",
            "为什么并发保存会报错？",
            "检查代码，并修复异常，但不要动任何文件",
            "先看崩溃日志，不要做任何改动",
            "Find the bug but leave the working tree unchanged.",
            "Keep the source files untouched. Diagnose the problem.",
            "Do not fix this bug or write files.",
        ]:
            with self.subTest(prompt=text):
                self.assertEqual(plan_for({"prompt":text}).intent, "inspect")

    def test_inspection_then_repair_is_not_review_only(self):
        for text in [
            "检查代码并修复崩溃",
            "先验收，然后修复失败项",
            "检查改动并修复失败项",
            "检查修复结果，然后修复错误",
            "Review the fix and then fix the bug",
            "检查并修复重复提交的问题",
            "检查代码，随后修复空指针",
            "Review the form and fix the validation bug.",
            "Review the implementation, then fix the defect",
        ]:
            with self.subTest(prompt=text):
                self.assertNotEqual(plan_for({"prompt":text}).intent, "inspect")
                self.assertIn(classify(text, DEFAULTS)[0], ("build", "small"))
                self.assertEqual(plan_for({"prompt":text, "readonly":True}).intent, "inspect")

    def test_mentioning_a_fix_is_not_a_request_for_changes(self):
        for text in [
            "检查修复结果是否正确",
            "检查代码并给出修复建议",
            "Review the implementation and suggest a fix.",
            "Review the patch and report any failures.",
        ]:
            with self.subTest(prompt=text):
                self.assertEqual(classify(text, DEFAULTS)[0], "review")
