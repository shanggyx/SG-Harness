"""One tool-free intent check for desktop leases, quick send and route previews."""
import re

_NO_TOOLS = re.compile(r"(?:不(?:要|用|使用|允许使用)|禁止|无需)(?:调用|使用)?(?:任何)?工具|不访问文件|仅(?:聊天|对话)|(?:仅|只)(?:依据|根据|基于|参考)(?:上述|上文|上下文|以上|前文|历史对话)|\b(?:no tools|do not use tools|only use (?:the )?(?:conversation|chat history))\b", re.I)
_WORK = re.compile(
    r"文件|项目|本地|仓库|附件|工作区|路径|代码库|联网|搜索|执行|命令|修改|创建|打开|读取|运行|检查|修复|测试|工具|"
    r"实现|开发|搭建|写入|提交|部署|改成|改为|加上|安装|重构|新增|更新|排查|删除|新建|定位|报错|当前代码|这个页面|这个函数|"
    r"查一下|查查|最新|天气|股价|https?://|[a-z]:[\\/]|(?:^|\s)\.{0,2}[\\/]|[\w-]+\.(?:py|js|ts|tsx|jsx|css|vue|rs|cpp|java|md|json|pdf|html|sql|yaml)\b|"
    r"\b(?:file[s]?|workspace|repo(?:sitory)?|project|codebase|diff|commit|implement|install|run|edit|fix|modify|delete|open|build|test[s]?|deploy|debug|search|browse|latest|current|weather)\b",re.I)
_TEXT = re.compile(
    r"^(?:(?:请|帮我|麻烦|你能|能不能|给我|可以|能否|请你|please|can you|could you)\s*)*"
    r"(?:描述(?:一下|下)?你(?:自己|是|的|能|有)|你是(?:什么|哪个)(?:大)?模型|你(?:会|能)做什么|"
    r"who are you\b|what (?:model are you|can you do)\b|什么是|为什么|翻译|润色|改写|解释|介绍|讲解|计算|解答|求解|用一句话|总结|概括|归纳|"
    r"写(?:一[封篇段个份首则])?(?:邮件|信|文案|通知|故事|诗|笑话|请假|报告|摘要|提纲)|"
    r"what (?:is|are)\b|why (?:is|are|does|do)\b|translate\b|explain\b|summari[sz]e\b|rewrite\b|write (?:an? )?(?:essay|email|poem|letter|story)\b)|"
    r"有什么区别|区别是什么|怎么算|是什么意思|是什么[？?。 ]*$|怎么理解|翻译成|用.{1,5}解释|"
    r"^(?:你好|您好|谢谢|你是谁|你是(?:什么|哪个)(?:大)?模型|hi|hello)[！!？?。 ]*$", re.I)


def conversation_only(text):
    text = text.strip()
    if _NO_TOOLS.search(text):
        return True
    if not text or text.startswith("/") or _WORK.search(text):
        return False
    return bool(_TEXT.search(text))
