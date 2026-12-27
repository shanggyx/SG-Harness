"""Deterministic local routing. Never consult case IDs or reference answers."""

import re

RULES = [
    (
        "算法推理",
        3,
        r"动态规划|状态转移|最优性|复杂度|最短路|路径搜索|算法正确|证明|最优解|dynamic programming|\b(?:dp|proof|prove|knapsack)\b|shortest path|time complexity",
    ),
    (
        "系统设计",
        3,
        r"并发|跨进程|分布式|死锁|竞态|多文件|架构设计|高可用|race condition|concurren\w*|multi.file|distributed|deadlock|system design",
    ),
    (
        "诊断与边界",
        2,
        r"边界条件|调试|异常|重试|状态机|淘汰|排查|超时|越界|debug|failure|edge case|traceback|timeout|retry|stack trace",
    ),
    (
        "组合约束",
        1,
        r"必须|(?<!能)不能|同时|恰好|约束|至少|最多|互不|并列|constraint|\bmust\b|at (?:least|most)|exactly",
    ),
    (
        "代码上下文",
        2,
        r"\x60{3}|def\s+\w+|class\s+\w+|#include|function\s+\w+|public static",
    ),
    (
        "多步分析",
        2,
        r"先.{1,75}再.{1,75}(?:最后|然后)|逐步分析|权衡|对比.{1,30}优缺点|trade.?offs?|step.by.step",
    ),
]
TRANSFORM = re.compile(
    r"^(?:请|帮我|please\s+)*(?:翻译|直译|转为大写|转为小写|translate\b|uppercase\b|lowercase\b)",
    re.I,
)


def route(prompt, threshold):
    reasons = []
    prompt = prompt.strip()
    transform = (
        len(prompt) <= 180
        and TRANSFORM.search(prompt)
        and not re.search(
            r"分析|解释|实现|并给出|explain|implement|analy[sz]e", prompt, re.I
        )
    )
    if transform:
        reasons.append(
            dict(label="短文本转换", weight=0, match="仅转换，不按原文术语加分")
        )
    else:
        for label, weight, pattern in RULES:
            match = re.search(pattern, prompt, re.I | re.S)
            if match:
                reasons.append(dict(label=label, weight=weight, match=match[0][:24]))
    if len(prompt) > 350:
        reasons.append(
            dict(
                label="长上下文",
                weight=4 if len(prompt) > 1200 else 2,
                match=f"{len(prompt)} 字符",
            )
        )
    raw = sum(r["weight"] for r in reasons)
    score = min(raw, 10)
    return dict(
        score=score,
        raw=raw,
        threshold=threshold,
        reasons=reasons,
        route="strong" if score >= threshold else "fast",
    )


def plan(prompt, threshold=3, policy="auto"):
    if not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 6000:
        raise ValueError("请输入 1 至 6000 个字符")
    if (
        type(threshold) != int
        or not 1 <= threshold <= 10
        or policy not in ("auto", "fast", "strong", "compare")
    ):
        raise ValueError("无效策略或阈值")
    decision = route(prompt, threshold)
    selected = (
        ["fast", "strong"]
        if policy == "compare"
        else [decision["route"] if policy == "auto" else policy]
    )
    return dict(**decision, policy=policy, selected=selected)
