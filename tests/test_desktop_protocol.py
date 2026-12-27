import unittest
from unittest.mock import patch
from types import SimpleNamespace as Obj

from api_protocol import ToolContinuations, needs_responses, response_items, via_responses
from llm_gateway import finish_with_tools, output_parameter


class DesktopTools(unittest.TestCase):
    def test_output_parameter_and_endpoint(self):
        first = Obj(base_url='https://api.openai.com/v1')
        third = Obj(base_url='https://api.openai.com.example.org/api.openai.com')
        with patch.dict('os.environ', {'HARNESS_CHAT_OUTPUT_FIELD': ''}):
            self.assertEqual(output_parameter(first), 'max_completion_tokens')
            self.assertEqual(output_parameter(third), 'max_tokens')
        with patch.dict('os.environ', {'HARNESS_CHAT_OUTPUT_FIELD': 'max_tokens'}):
            self.assertEqual(output_parameter(first), 'max_tokens')
        self.assertTrue(needs_responses(first, "gpt-6.1-terra", [{}], []))
        self.assertFalse(needs_responses(first, "gpt-6.1-terra", [], []))
        self.assertFalse(needs_responses(third, "gpt-6.1-terra", [{}], []))

    def test_tool_result_needs_followup(self):
        self.assertEqual(finish_with_tools("stop", []), "stop")
        self.assertEqual(finish_with_tools("stop", [{}]), "tool_calls")
        self.assertEqual(finish_with_tools("length", [{}]), "length")

    def test_bound_transient_signatures(self):
        google=Obj(base_url='https://generativelanguage.googleapis.com/v1beta/openai/')
        cache=ToolContinuations(google)
        tc={'id':'e','function':{'name':'find','arguments':'{}'}}
        source=[{'role':'assistant','tool_calls':[tc]}]
        cache.remember("gemini", "e", "find", "{}", "opaque-test-value")
        actual=cache.attach("gemini",source)
        self.assertEqual(actual[0]['tool_calls'][0]['extra_content']['google']['thought_signature'],"opaque-test-value")
        self.assertNotIn('extra_content',tc)
        self.assertEqual(cache.attach("other",source),source)
        self.assertEqual(ToolContinuations(google).attach("gemini",source),source)
        other=ToolContinuations(Obj(base_url="https://example.net"))
        other.remember("gemini","e","find","{}","opaque-test-value")
        self.assertEqual(other.attach("gemini",source),source)
        tc["function"]["arguments"]='{"different":true}'
        self.assertEqual(cache.attach("gemini",source),source)

    def test_text_picture_tool_roundtrip(self):
        items=response_items([
            {'role':'system','content':'do not change files'},
            {'role':'user','content':[{'type':'text','text':'question'},{'type':'image_url','image_url':{'url':'data:image/png;base64,AAAA'}}]},
            {'role':'assistant','content':None,'tool_calls':[{'id':'t','function':{'name':'ask','arguments':'{}'}}]},
            {'role':'tool','tool_call_id':'t','content':'answer'}])
        self.assertEqual(items[1]['content'][1]['type'],'input_image')
        self.assertEqual(items[2]['call_id'],items[3]['call_id'])
        self.assertEqual(items[3]['output'],'answer')

    def test_partial_function_is_never_executed(self):
        r=Obj(status="incomplete",incomplete_details=Obj(reason='max_output_tokens'),output_text='',
              output=[Obj(type="function_call",call_id="x",name="edit",arguments="{}")],usage=None,id="i")
        def create(**kw):
            self.assertFalse(kw['store'])
            return r
        c=Obj(responses=Obj(create=create))
        result=via_responses(c, Obj(model='gpt-6',reasoning_effort=None), [], [], 32, None, None, False)
        self.assertEqual(result.tool_calls,[])
        self.assertEqual(result.finish_reason,"length")
