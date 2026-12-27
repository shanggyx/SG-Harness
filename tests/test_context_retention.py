"""Regression coverage for conversation boundaries in the packaged engine."""
import copy
import unittest
import context


class ContextRetention(unittest.TestCase):
    def history(self, n=6):
        pinned = [{'role':'system', 'content':'QA session'},
                  {'role':'user', 'pinned':True, 'content':'只检查当前项目，不写入。'}]
        middle = [{'role':('assistant' if i % 2 else 'user'),
                   'content':f'Old {i} ' + '已处理记录，任务已经结束。\n' * 200}
                  for i in range(18)]
        calls = [{'id':f'x{i}', 'type':'function',
                  'function':{'name':'read','arguments':'{"page":%d}' % i}} for i in range(n)]
        latest = [{'role':'assistant','tool_calls':calls,'content':''}]
        latest += [{'role':'tool','tool_call_id':c['id'],
                    'content':f"Check {c['id']} " + '输出记录。' * 2500 + ' 需要复核'} for c in calls]
        return pinned + middle + latest, latest

    def test_last_tool_batch_survives_summary_failure(self):
        original, group = self.history()
        prior = copy.deepcopy(original)
        reduced = context.compact_messages(original, lambda messages: '', role='builder')
        self.assertEqual(reduced[:2], original[:2])
        self.assertEqual(original, prior)
        self.assertLess(len(reduced), len(original))
        self.assertEqual([x.get('tool_call_id') for x in reduced[-len(group):]],
                         [x.get('tool_call_id') for x in group])
        self.assertTrue(reduced[-len(group):] == group)

    def test_last_tool_batch_survives_follow_up(self):
        original, group = self.history()
        question = {'role':'user','content':'最后的检查结果是什么？'}
        result = context.compact_messages(original + [question], lambda _: '', role='fast_coder')
        self.assertEqual(result[-1], question)
        self.assertTrue(result[-1-len(group):-1] == group)

    def test_message_cache_sees_tool_argument_changes(self):
        _, group = self.history(2)
        other = copy.deepcopy(group)
        other[0]['tool_calls'][1]['function']['arguments'] = '{"page":7}'
        self.assertEqual(context.compute_prefix_fingerprint(group),
                         context.compute_prefix_fingerprint(copy.deepcopy(group)))
        self.assertNotEqual(context.compute_prefix_fingerprint(group),
                            context.compute_prefix_fingerprint(other))
        self.assertEqual(context.common_prefix_ratio(group, other), 0.0)

    def test_different_message_boundaries(self):
        a = [{'role':'user','content':'q'},{'role':'assistant','content':'a'}]
        b = [{'role':'user','content':'qassistanta'}]
        self.assertNotEqual(context.compute_prefix_fingerprint(a), context.compute_prefix_fingerprint(b))
