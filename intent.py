"""Deterministic, bilingual intent and scope signals for task routing."""
from __future__ import annotations

import re
from learned_route import classify
from dataclasses import dataclass


@dataclass(frozen=True)
class TaskIntent:
    category: str
    evidence: str
    scope: str


_READ_ONLY = re.compile(
    r"(?:禁止|切勿|严禁|请勿|(?<!可)不可(?!以吗)|不得|请别|暂勿|暂缓|先别|先不|别|不许|不必|不要|不用|无需|不需要|不允许|不准|避免|(?<!能)不能)\s*"
    r"(?:(?:直接|实际|真的?|擅自|自行|自动|再|任何|动手|帮我|进行|去|给我|对[^，。；,\n]{1,20}进行)\s*){0,3}"
    r"(?:重构|迁移|编写|改写|写入|覆写|落盘|写代码|更[新改]|变更|改造|更动|调整|重写|"
    r"动(?:我|当前|这个|项目|仓库|任何|源|代码|文件|实现|手)|碰|改(?:动|代码|文件|项目|任何|源码|实现|仓库)?|"
    r"删|移除|移[动走]|清理|清空|替换|覆盖|修(?:理|补|复|好|改|正)|提交|部署|实现|执行|运行|打补丁|安装)|"
    r"(?:仅(?:需|限)?|只(?:需要|需)?)(?:做|进行|给出|给我|列出|提供)?(?:审[查阅核]|核[实验对查]|复[核查]|评审|检查|验收|验证|预览|报告|分析|诊断|定位|排查|评估|建议|解释)|"
    r"\b(?:do\s+not|don['’]t|never|must(?:\s+not|n['’]t)|avoid|no|without)\s+(?:(?:ever|actually|directly|automatically|any|file)\s+){0,3}"
    r"(?:refactor|touch|chang[e]?|modif(?:y|ication)?|writ[e]?|alter|updat[e]?|delet[e]?|remov[e]?|mov[e]?|execut[e]?|deploy|commit|implement|patch|edit|run|fix|renam[e]?)(?:s|ing|ning)?\b|"
    r"\b(?:only\s+(?:audit|review|inspect|diagnose|analy[sz]e|report|describe|explain|verify|suggest)|(?:audit|review|report|analysis|preview)\s+only)\b|"
    r"(?:不(?:要|必|用|需要|允许)?|无需|禁止|别|请?勿)\s*(?:直接)?(?:做|进行)?(?:任何)?(?:修复|修理|修正|修(?!饰|建|订)|改(?:动|写|代码|文件)|修改|编辑|动(?:任何)?文件|写(?:入|文件|代码))|"
    r"\b(?:leave|keep)\s+(?:the\s+)?(?:working tree|worktree|(?:source )?files?|(?:source )?code|workspace|repo(?:sitory)?)\s+(?:unchanged|untouched|as is)\b|"
    r"\b(?:(?:do not|don['’]t|never)\s+(?:fix|repair|patch|write|alter|modify|edit|change|make (?:any )?changes)|without (?:making (?:any )?changes|fixing|writing))\b|"
    r"(?:不许|别|勿|先不|不要|禁止|无需|不允许|不用|没有让你)\s*(?:再|真|实际|擅自|去|随便|给我)?(?:动手|动(?:源)?码|碰(?:源)?代码|改(?:源)?代码|改(?:了|[，。！？,!.?\s]|$)|更改|动(?:项目|仓库|文件|实现)|提交|打补丁)|"
    r"只(?:读|做(?:代码)?审查|列出|看不改)|禁止(?:写入|修改)|(?:不要|无需|不|别)(?:修改|写入|动代码)|"
    r"\b(?:no (?:edits?|changes?)|comments? only|without (?:changing|editing|modifying))\b|"
    r"只(?:想|读)?(?:审阅|审查|分析|检查|排查|看看|诊断)|"
    r"\b(?:review.only|read.only|(?:do not|don't) (?:edit|change|modify))\b|只给(?:清单|建议)", re.I,
)
_SIGNALS = {
    "migration": r"数据库迁移|数据迁移|迁移(?:到|至)|Schema\s*迁移|跨服务重构|\bmigrat(?:e|ion|ing)\b|\bre-?platform\b",
    "debug": r"修复|排查|调试|报错|故障|白屏|黑屏|闪退|卡住|崩溃|异常|回归|\b(?:fix|repair|debug|investigate|crash|regression|fails?|broken)\b",
    "build": r"新建|从零|搭建|创建|做(?:一个|个|一套|一款)|开发(?:一|个)|实现(?:一|个)|生成|\b(?:build|create|make|implement|generate)\b",
    "iterate": r"新增|加上|增加|补上|优化|调整|改造|扩展|改成|\b(?:add|extend|improve|refactor|update|rename)\b",
    "explain": r"解释|讲解|为什么|如何|原理|区别|\b(?:explain|compare|what is|why does)\b",
    "inspect": r"^\s*(?:(?:请|帮我|麻烦)\s*)?(?:审阅|审查|检查)|^\s*(?:please\s+)?(?:review|audit|inspect)\b",
}
_HIGH_SCOPE = re.compile(
    r"多租户|微服务|分布式|架构重构|跨服务|跨系统|滚动升级|全链路|"
    r"\b(?:multi[- ]?(?:tenant|service)|distributed|architecture overhaul|breaking change|production architecture)\b",
    re.I,
)
_SMALL_SCOPE = re.compile(
    r"单(?:页|文件)|静态页面|小工具|新增一个|番茄钟|计算器|"
    r"\b(?:single[- ](?:page|file|html)|timer|calculator|pomodoro|todo|periodic table)\b", re.I,
)


def local_reference_request(prompt: str) -> bool:
    """Fallback for requests that bypass the desktop preview, e.g. a queued task."""
    if len(prompt) > 600 or re.search(r"代码|实现|开发|编写|脚本|项目中|重构|构建|测试用例|依赖|编译", prompt):
        return False
    return bool(
        re.search(r"引用|配置|关联|场景|素材|图片源|图像源|设置里|壁纸路径|图片路径|字幕路径", prompt)
        and re.search(r"缺失|不存在|找不到|失联|无法加载|加载不了|去掉|移除|清空|取消关联|解除|删掉|删除|替换|重新指定|换成|改为", prompt)
        and re.search(r"图片|素材|文件引用|这个引用|这条引用|图像|视频|音频|字幕|壁纸|背景图|路径|贴图|水印|图标|字体|logo|\.(?:png|jpe?g|webp|gif|ico|mp4|mkv|mov|mp3|wav|srt|ttf|otf|onnx)\b", prompt, re.I)
    )


# Rights are interpreted independently of role/SVM confidence and before
# removing completed or quoted clauses. Limit the gap to one clause.
_SCOPE_RESTRICTION = re.compile(
    r"(?:切勿|请勿|严禁|禁止|不可以|不准|不要|别(?:再)?|请别|先别|不许|不允许|不需要|不希望|不想|"
    r"无需|不必|不得|不授权|未授权|没有授权|不能|不准许|不让|避免|先不|暂不)"
    r"(?!只是?|光|仅(?:仅)?|是|单单|止|限于)(?<!能不能)(?<!可不可以)"
    r"[^，。；！？,;!?\n]{0,38}?"
    r"(?:修改|改动|改写|写入|编辑|更改|覆盖|变更|调整|自动修|修复|落盘|重构|移动|删除|移除|清空|写代码|改代码|改文件|"
    r"提交|打补丁|重写|新建|创建|部署|安装|执行|运行|调用命令|动[^，,；。！？\n]{0,18}(?:文件|源?代码|项目|仓库))|"
    r"(?:保留|保持|维持|让)[^，,；。！？\n]{0,42}(?:不变|原样|不动|不被修改|不受影响|无改动|完好无损)|"
    r"(?:代码|文件|仓库|项目|工作区|工作树|源码)[^，,。；！？\n]{0,12}(?:别动|不要动|保持原状|维持现状)|"
    r"\b(?:leave|keep)\s+[^.!?;,\n]{1,88}?\s+(?:unchanged|unmodified|intact|untouched|as[- ]is)\b|"
    r"\b(?:do\s+not|don['’]t|must(?:\s+not|n['’]t)|never|without|no)\s+"
    r"(?!(?:just|only|merely)\b)(?:[a-z-]{1,16}\s+){0,5}"
    r"(?:implementations?|execution|execution rights|code changes?|modifications?|edits?|editing|modify|modifying|changes?|changing|write|writing|overwrit\w*|patch\w*|delete|deleting|touch\w*|updates?|fix\w*)\b",
    re.I,
)


# A design question may mention editing and even a severe defect. The
# requested outcome (options/analysis versus implementation) controls access.
# Detect the question *before* scoring it. Always honour separate prohibitions.
# "How to inspect and fix" describes the requested guidance. A later,
# separate instruction to implement it is checked independently.
_GUIDANCE = re.compile(
    r"(?:(?:该|应当|应该|可以|能|要)?(?:怎样|如何|怎么)(?:才能|能|去|才可以|来)?(?:检查|审查|排查|分析|定位|识别|验证|评估|解决|修复|修好|改进|修改|实现|重构|处理|选择|设计|避免|调整|部署|接入|写入)|"
    r"(?:给我|提供|给出|想听|谈谈|需要|请教)(?:一些|点|几条|你的|一个|一份|些)?(?:思路|建议|意见|指导|方法|方案)|"
    r"\b(?:how (?:can|do|could|should|would) (?:we|i|one)|how to|advice (?:about|on)|tips (?:for|on)|"
    r"(?:walk me through|explain|suggest|show me) how)\b)"
    r"(?:(?!(?:然后|随后|接着|再请|\b(?:and then|then|afterwards|finally)\b))[^,，。;；?!！？\n]){0,150}", re.I,
)

_DISCUSS = re.compile(
    r"(?:权衡|取舍|优缺点|优劣(?:势)?|利弊|优点和缺点|好处和坏处|各自的?代价|孰优孰劣|哪种(?:方式|做法|方案|更)|"
    r"(?:应不应该|该不该|值不值得|要不要|是否应该|要怎么|该怎么|可以怎么|究竟怎么|咋(?:样)?(?:给|把|弄|做|办|让|能|改|实现))|"
    r"(?:用|采用|选择?|走|做成|适合|究竟|到底|应该|考虑|是)[^。，；!?！？,\n]{1,55}还是[^。，；!?！？,\n]{1,55}|"
    r"(?:(?:怎样|如何|怎么)(?:才能|能|设计|规划|选择|减少|避免|解决|改进|实现|处理)))|"
    r"\b(?:should\s+(?:we|i|the|a|an|this|our|you)|would\s+(?:it|you)\s+(?:be|recommend|prefer)|"
    r"should\s+[^.?!\n]{1,72}\s+or\s+|how\s+(?:can|could|would|should)\s+(?:we|i|you|one)|"
    r"(?:decide|choos\w*|compar\w*|weigh\w*)\b[^.?!\n]{0,80}\b(?:options?|alternatives?|between|approaches|trade[ -]?offs?|strategies)|"
    r"(?:trade[ -]?offs?|advantages and disadvantages|pros and cons))\b", re.I,
)
_DELIVERY = re.compile(
    r"(?:然后|接着|之后|完成后|选好后|选定后|最后|同时|并且?|先|再|按此|直接|顺便|实际|动手|现在|立即|帮我|给我|帮忙|麻烦|请你?)"
    r"(?:帮我|去|直接|顺便|把.{0,24}|按.{1,12})?(?:写入|实现|集成|新建|创建|提交|部署|落地|做出来|新增|接入|修复|修好|改成|修改|重构|更新|改掉|改好|加上)|"
    r"^(?:实现|修复|修好|开发|重构|创建|新增|修改|补上|做个|设计并)|"
    r"\b(?:then|and|please|now|next|afterwards|finally)\s+(?:please\s+|actually\s+|also\s+)?"
    r"(?:implement|build|apply|write|fix|replace|commit|deploy|make the change|add|refactor)\b|"
    r"^\s*(?:implement|build|apply|fix|refactor|add|remove)\b", re.I,
)


_EVALUATE_ONLY = re.compile(
    r"(?:干跑|空跑|静态(?:检查|分析|扫描)|代码走查|走读|过目|检视|体检|找茬|挑刺|挑错|查错|挑毛病|找毛病|验收|把关|核查|复查|复核|排查隐患|看.{0,4}哪里不对|"
    r"(?:找[找出下]?|排查|搜寻|识别|筛查|检查|审查|列[举出]|挑[出挑]?|分析|梳理|发现|定位|看看|确认)[^。！？\n]{0,42}?"
    r"(?:边界(?:问题|情况)?|不足|异常|缺陷|问题|疏漏|失误|毛病|风险|隐患|薄弱点|潜在|漏项|盲点|漏洞|根因|原因|哪里|哪[些里]不|哪[些里]有|错误|不合理|不对|可能|崩溃点|BUG))|"
    r"\b(?:dry[ -]?run|static analysis|walk[ -]?through|take a look|audit|diagnose|look for|"
    r"(?:find|report|flag|identify|locate|hunt for|spot|check for|point out|pinpoint|highlight|list)\s+[^.!?\n]{0,56}?"
    r"(?:defects?|mistakes?|problems?|exceptions?|risks?|weaknesses|flaws?|oversights?|regressions?|failures?|bugs?|issues?|errors?|gaps?|root causes?))\b",
    re.I,
)
_SHIP = re.compile(
    r"(?:(?:随后|接着|然后|[再并且后也和]|转而|直接|顺手|顺带|顺便|帮[忙我]|麻烦|请)[^，,。！？;\n]{0,22}?"
    r"(?:修复|修正|修掉|修好|修一下|改好|改掉|解决|纠正|处理掉|修改|改成|改为|重写|重构|写入|实现|开发|加上|补上|变更|添加|新增|部署|接入|执行|打补丁))|"
    r"(?:^|[，,。；;\n])\s*(?:修[好复正掉]|改[掉好]|处理掉|解决|写入|实现|重构|新增|接入|开发)|"
    r"\b(?:(?:and|then|also|please|subsequently|now|afterwards|finally|can you|could you)\s+"
    r"(?:(?:actually|also|then|please|directly)\s+){0,3}(?:fix|repair|patch|update|edit|apply|deploy|commit|rework|implement|resolve|correct|add|write|modify|change|ship|replace|develop)|"
    r"(?:fix|repair|resolve|correct|patch)\s+(?:it|them|that|any|those|all|what|everything|whatever|this|the))\b", re.I,
)
_CHOICES = re.compile(
    r"(?:^|[;；,，。!?！？\n])[^.。!?！？\n]{1,80}(?:\s+or\s+|\s+vs\.?\s+|还是|或是|抑或|二选一)[^.。!?！？\n]{1,92}[?？]|"
    r"\b(?:choose|pick|preference|which|better)\b[^.?!\n]{0,64}\b(?:or|vs\.?|between)\b", re.I,
)


def assessment_request(prompt: str):
    # Requests for a diagnosis and "check, then fix" are different. Do not
    # turn an inspection into implementation based on a confident topic score.
    matched = _EVALUATE_ONLY.search(prompt)
    if not matched:
        return None
    if _DELIVERY.search(prompt) or _SHIP.search(prompt):
        return None
    return matched


def discussion_request(prompt: str):
    """Design and tradeoff questions stay read-only even on a forced stage."""
    match = _DISCUSS.search(prompt) or _CHOICES.search(prompt) or _GUIDANCE.search(prompt)
    if not match:
        return None
    # A quoted UI label is not an instruction. Assess the words outside quotes.
    raw = re.sub(r'[“「『][^”」』\n]{1,120}[”」』]|"[^"\n]{1,100}"|\x60[^\x60\n]{1,100}\x60', ' ', prompt)
    guidance = _GUIDANCE.search(raw)
    actions = _GUIDANCE.sub(" ", raw) if guidance else raw
    return None if _DELIVERY.search(actions) or _SHIP.search(actions) else (_DISCUSS.search(raw) or _CHOICES.search(raw) or guidance)


def readonly_constraint(prompt: str):
    # "Produce a read-only SQLite SELECT" describes the artifact, not workspace access.
    # Mask only that narrowly scoped phrase, preserving any separate user prohibition.
    permissions = re.sub(
        r"\b((?:write|produce|generate|implement)\s+(?:exactly\s+)?(?:one|a|an)\s+)read[- ]only(?=\s+(?:sqlite\s+|sql\s+)?(?:select|query)\b)",
        r"\1", prompt, flags=re.I,
    )
    # "别" is also the last character of common nouns and verbs.
    permissions = re.sub(r"(?<=[识分特级个类性判鉴区辨告离])别", "□", permissions)
    return (_READ_ONLY.search(permissions) or _SCOPE_RESTRICTION.search(permissions)
            or discussion_request(permissions) or assessment_request(permissions))


def recognize_intent(prompt: str, existing: bool = False) -> TaskIntent:
    # Exclude explicit non-goals from scope, while allowing read-only instructions
    # in those clauses to determine whether the user expects edits.
    scope_text = re.sub(
        r"(?:不(?:要|用|需要|考虑|做|涉及)|无需|暂不|\b(?:do not|don't|no|without|exclude)\b)[^，。；,;.\n]*",
        "", prompt, flags=re.I,
    )
    read_only = readonly_constraint(prompt)
    # The fix is the object of a review, or a suggestion, not an instruction to edit.
    # Preserve any separate action requested later, e.g. "then fix the bug".
    if re.match(r"^\s*(?:(?:请|帮我|麻烦|先)\s*)*(?:审阅|审查|检查|验收|复核)|^\s*(?:please\s+)?(?:review|inspect|audit|verify)\b", scope_text, re.I):
        scope_text = re.sub(
            r"修复(?:的)?(?:结果|效果|情况|建议|方案|补丁)|"
            r"\b(?:suggest|recommend|propose)\s+(?:(?:a|the|possible|potential)\s+)*(?:fix(?:es)?|patch(?:es)?|repair)\b|"
            r"\b(?:the|this|that|a|our|my)\s+fix(?:es)?\b",
            "", scope_text, flags=re.I,
        )
    migration = re.search(_SIGNALS["migration"], scope_text, re.I)
    # An explanation can be read-only without implying a workspace inspection.
    if read_only and read_only.re is _GUIDANCE and re.match(
        r"^\s*(?:(?:can|could|would) you\s+|please\s+|请|帮我|请你)*(?:explain\b|walk me through\b|show me how\b|解释|说明|讲解)", scope_text, re.I
    ):
        category, evidence = "explain", read_only.group()
    elif read_only:
        category, evidence = "inspect", read_only.group()
    elif (re.match(r"^\s*(?:请|帮我)?(?:解释|说明)?(?:一下)?\s*(?:为什么|why\b)", scope_text, re.I)
          and not re.search(r"然后|修复|修好|改为|解决|(?:并且?|帮我|再)(?:修改|实现|更新|添加|优化|新增)|\b(?:then|fix|repair|implement)\b", scope_text, re.I)):
        category, evidence = "explain", "原因说明"
    elif local_reference_request(prompt):
        category, evidence = "inspect", "本机配置引用，需在本机预览确认"
    elif migration:
        category, evidence = "migration", migration.group()
    else:
        signals = []
        for label, pattern in _SIGNALS.items():
            signal = re.search(pattern, scope_text, flags=re.I)
            if signal:
                signals.append((signal.start(), label, signal.group()))
        mutations = [signal for signal in signals if signal[1] in {"build", "debug", "iterate"}]
        _, category, evidence = min(mutations or signals, default=(0, "unclear", ""))
    # Bare confirmations refer to context and have no standalone task category.
    if category == "unclear" and not re.fullmatch(
        r"\s*(?:please\s+)?(?:do (?:it|this|that)|go ahead|proceed|继续|就这么做|就这样)[.!。！\s]*",
        scope_text, re.I,
    ):
        prediction = classify(scope_text)
        if prediction:
            category, evidence = prediction
    if category == "build" and existing and re.search(r"在现有|基于现有|\bin (?:the|this|our) (?:existing )?(?:repo|project|app)\b", scope_text, re.I):
        category = "iterate"

    high = _HIGH_SCOPE.search(scope_text)
    small = _SMALL_SCOPE.search(scope_text)
    chinese = len(re.findall(r"[\u3400-\u9fff]", scope_text))
    words = len(re.findall(r"\b[A-Za-z]+\b", scope_text))
    length = chinese / 2 + words
    if category == "migration" or high:
        scope = "high"
        if high and not evidence:
            evidence = high.group()
    elif small or (category in {"debug", "iterate", "explain"} and length <= 35):
        scope = "small"
    elif length > 120:
        scope = "high"
    elif length <= 18 and scope_text.count("、") < 2:
        scope = "small"
    else:
        scope = "medium"
    return TaskIntent(category, evidence, scope)
