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
    r"只(?:读|做(?:代码)?审查|列出|看不改)|禁止(?:写入|修改)|(?:不要|无需|不|别)(?:修改|写入|动代码)|"
    r"\b(?:no (?:edits?|changes?)|comments? only|without (?:changing|editing|modifying)|do not make changes)\b|"
    r"只(?:想|读)?(?:审阅|审查|分析|检查|排查|看看|诊断)|(?:不|不要|无需|不必|别)改(?:动|代码|文件)|"
    r"\b(?:review.only|read.only|(?:do not|don't) (?:edit|change|modify))\b|只给(?:清单|建议)", re.I,
)
_SIGNALS = {
    "migration": r"数据库迁移|数据迁移|迁移(?:到|至)|Schema\s*迁移|跨服务重构|\bmigrat(?:e|ion|ing)\b|\bre-?platform\b",
    "debug": r"修复|排查|调试|报错|故障|白屏|闪退|卡住|崩溃|异常|回归|\b(?:fix|repair|debug|investigate|crash|regression|fails?|broken)\b",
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


def recognize_intent(prompt: str, existing: bool = False) -> TaskIntent:
    # Exclude explicit non-goals from scope, while allowing read-only instructions
    # in those clauses to determine whether the user expects edits.
    scope_text = re.sub(
        r"(?:不(?:要|用|需要|考虑|做|涉及)|无需|暂不|\b(?:do not|don't|no|without|exclude)\b)[^，。；,;.\n]*",
        "", prompt, flags=re.I,
    )
    # "Produce a read-only SQLite SELECT" describes the artifact, not workspace access.
    # Mask only that narrowly scoped phrase, preserving any separate user prohibition.
    permissions = re.sub(
        r"\b((?:write|produce|generate|implement)\s+(?:exactly\s+)?(?:one|a|an)\s+)read[- ]only(?=\s+(?:sqlite\s+|sql\s+)?(?:select|query)\b)",
        r"\1", prompt, flags=re.I,
    )
    read_only = _READ_ONLY.search(permissions)
    migration = re.search(_SIGNALS["migration"], scope_text, re.I)
    if read_only:
        category, evidence = "inspect", read_only.group()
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
    if category == "unclear":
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
