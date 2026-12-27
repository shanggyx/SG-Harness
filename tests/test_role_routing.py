"""Synthetic desktop prompts outside train_router.py. No provider calls."""
from unittest import TestCase
from unittest.mock import patch

from routerlab import strategy


CASES = {
    'ideas': [
        '同步冲突可以走哪些备选路线',
        '给点主意，通知中心怎样分层',
        '针对日志归档还有什么选择',
        '有没有其他做法能减少延迟',
        'compare approaches for search ranking',
        'suggest other options for export',
        '设计缓存更新方案',
        '讨论实时推送方案',
    ],
    'review': [
        '帮忙看下缓存有没有隐患',
        '挑出结算流程里的潜在问题',
        '这一版还有什么风险',
        '找找这段逻辑有没有坑',
        'spot bugs in the scheduler',
        'check for flaws in payment retries',
        '审查访问控制',
        'review the parser',
    ],
    'small': [
        '整理一下文件末尾的空行',
        '导航栏字体小一号',
        '让标题更简短',
        '统一页脚的缩进',
        'reword the tooltip on checkout',
        'adjust font size in toolbar',
        '按钮对齐',
        'rename the CSS class',
    ],
    'build': [
        '补上扣款失败后的补偿任务',
        '处理视频转码队列',
        '打通告警通知渠道',
        '为同步服务添加远程缓存',
        'add pagination to product search',
        'extend the backup service',
        '修复重试时的竞态问题',
        '重构多线程下载器',
    ],
}


class RoleRouting(TestCase):
    def test_role_backoff(self):
        hits = [0, 0]
        for target, prompts in CASES.items():
            for prompt in prompts:
                with patch.object(strategy, "role_prediction", return_value=None):
                    base = strategy.classify(prompt, strategy.DEFAULTS)[0]
                chosen = strategy.classify(prompt, strategy.DEFAULTS)[0]
                hits[0] += base == target
                hits[1] += chosen == target
                if base == target:
                    self.assertEqual(chosen, target, prompt)
        self.assertGreaterEqual(hits[1], 30, hits)
        self.assertGreaterEqual(hits[1], hits[0], hits)

    def test_no_override_on_explicit_or_complex_work(self):
        for prompt in ["重构订单服务", "帮我检查并修复并发错误", "迁移数据库", "搭建服务然后部署"]:
            with patch.object(strategy, "classify_role", side_effect=AssertionError(prompt)):
                self.assertEqual(strategy.classify(prompt, strategy.DEFAULTS)[0], "build")
