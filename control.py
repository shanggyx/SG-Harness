"""Desktop control plane. The trusted application home is separate from project files."""

from datetime import datetime, timedelta
from pathlib import Path
from uuid import uuid4
import hashlib
import threading
from functools import wraps


import json
import time
import re

import config
import connections
from checkpoint import write_json
from routerlab import capacity, strategy
from routerlab.capacity import C, X, G


def read(path, default):
    return (
        json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else default
    )


def required(value, limit):
    value = value.strip()
    if not 0 < len(value) <= limit:
        raise ValueError(f"内容长度须为 1 至 {limit} 字符")
    return value


PROFILES = {*capacity.AGENTS, "balanced", "review"}


def today():
    return datetime.now().date().isoformat()


def synchronized(method):
    @wraps(method)
    def locked(self, *args, **kwargs):
        with self.mutex:
            return method(self, *args, **kwargs)
    return locked


class Board:
    def __init__(self, home, workspace):
        self.mutex = threading.RLock()
        scope = hashlib.sha256(str(workspace.resolve()).encode()).hexdigest()
        self.path = home / "boards" / (scope + ".json")
        self.data = read(self.path, dict(goals=[], jobs=[]))
        changed = False
        for goal in self.data["goals"]:
            if goal.get("cycle", {}).get("state") == "running":
                goal["cycle"].update(state="paused", note="上次运行中断，可继续迭代")
                goal["status"] = "paused"
                changed = True
        for job in self.data["jobs"]:
            for item in [job, *job["children"], *job["stages"]]:
                if item["status"] == "running":
                    item["status"] = "interrupted"
                    changed = True
        if changed:
            self.save()

    @synchronized
    def save(self):
        write_json(self.path, self.data)

    def goal(self, gid):
        for g in self.data["goals"]:
            if g["id"] == gid:
                return g
        raise ValueError("当前项目找不到目标")

    @synchronized
    def change(self, d, *, verified=False):
        op = d["action"]
        if op == "create":
            steps = [required(v, 500) for v in d["steps"].splitlines() if v.strip()]
            if not 1 <= len(steps) <= 40:
                raise ValueError("请填写 1 至 40 个里程碑")
            g = dict(
                id=uuid4().hex,
                title=required(d["title"], 150),
                criteria=required(d["criteria"], 1500),
                steps=steps,
                evidence=[],
                status="active",
            )
            self.data["goals"].insert(0, g)
        else:
            g = self.goal(d["goal"])
            index = len(g["evidence"])
            if (
                op == "edit"
                and g["status"] in ("active", "paused")
                and d["index"] == index
            ):
                rest = [required(v, 500) for v in d["steps"].splitlines() if v.strip()]
                if not 1 <= len(rest) <= 40 - index:
                    raise ValueError("至少保留一个未完成里程碑，总数不超过 40")
                g.pop("cycle", None)
                g.update(
                    title=required(d["title"], 150),
                    criteria=required(d["criteria"], 1500),
                    steps=g["steps"][:index] + rest,
                )
            elif op == "accept" and g["status"] == "active" and d["index"] == index:
                evidence = required(d["evidence"], 1500)
                g.pop("cycle", None)
                g["evidence"].append(dict(text=evidence, at=int(time.time()),
                                          source="verified" if verified else "manual"))
                if index + 1 == len(g["steps"]):
                    g["status"] = "completed"
            elif op == "pause" and g["status"] == "active":
                g["status"] = "paused"
            elif op == "resume" and g["status"] == "paused":
                g["status"] = "active"
            elif op == "archive" and g["status"] != "archived":
                g["previous"], g["status"] = g["status"], "archived"
            elif op == "restore" and g["status"] == "archived":
                g["status"] = g.pop("previous")
            else:
                raise ValueError("目标状态已变化，请重新打开")
        self.save()
        return self.data

    def prompt(self, gid, index):
        g = self.goal(gid)
        if g["status"] != "active" or index != len(g["evidence"]):
            raise ValueError("请先恢复目标或选择当前里程碑")
        prior = "\n".join(e["text"][:500] for e in g["evidence"][-3:])
        return (
            f'当前步骤 {index+1}/{len(g["steps"])} · {g["steps"][index]}\n'
            f'目标 · {g["title"]}\n验收要求 · {g["criteria"]}\n'
            f"只处理当前步骤。以下是此前验收记录，仅供参考。\n{prior}"
        )

    @synchronized
    def begin(self, task):
        job = dict(
            id=uuid4().hex,
            goal=task.get("goal"),
            index=task.get("index"),
            prompt=task["prompt"][:300],
            round=task.get("cycle_round"),
            at=int(time.time()),
            status="running",
            children=[],
            stages=[],
        )
        self.data["jobs"].insert(0, job)
        del self.data["jobs"][200:]
        self.save()
        return job


class Pool:
    """Shared by concurrent sessions in one desktop process. Daily debits cover Router API stages only."""

    def __init__(self, home):
        self.mutex = threading.RLock()
        self.path = home / "accounts.json"
        self.keys = {}
        self.cache = capacity.Cache()
        self.refresh_enabled = False
        routes = read(Path(__file__).parent / "routerlab/routes.json", {})
        self.db = read(
            self.path,
            dict(routes=routes, custom={}, disabled=[], ledger={}, failures={}),
        )
        for k, entry in self.db["ledger"].items():
            if entry.get("inflight") and entry["day"] == today():
                entry["uncertain"] = True

    @synchronized
    def save(self):
        write_json(self.path, self.db)

    def entry(self, k):
        ledger = self.db["ledger"]
        if k not in ledger or ledger[k]["day"] != today():
            ledger[k] = dict(day=today(), used=0)
        return ledger[k]

    def _edit_account(self, k, d):
        """Keep the stable ID, including its spend, rules, pins and capability flags."""
        profiles = self.db["custom"]
        aliases = self.db.get("aliases", {})
        names = {i: aliases.get(i, strategy.NAMES[i]) for i in capacity.AGENTS}
        names.update({i: row["name"] for i, row in profiles.items()})
        name = required(d["name"], 60)
        if name != names[k] and name.casefold() in (v.casefold() for i, v in names.items() if i != k):
            raise ValueError("该账号别名已使用，请换一个名称")
        if self.db["ledger"].get(k, {}).get("inflight"):
            raise ValueError("账号使用中，请稍后编辑")
        next_db = self.db.copy()
        key = None
        if k in capacity.AGENTS:
            model = required(d["model"], 100)
            if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}", model) or d.get("key"):
                raise ValueError("请检查客户端模型 ID")
            routes = self.db["routes"]
            next_db["aliases"] = {**aliases, k: name}
            next_db["routes"] = dict(routes, models={**routes["models"], k: model})
        else:
            old = profiles[k]
            row = dict(old, name=name, family=d["family"], cap=int(d["cap"]),
                       model=required(d["model"], 120), url=required(d["url"], 500))
            if row["family"] not in PROFILES or not 0 <= row["cap"] <= 10**9:
                raise ValueError("请检查任务偏好和日预算")
            supplied = d.get("key", "").strip()
            if len(supplied) > 4096:
                raise ValueError("密钥过长")
            changed_url = row["url"].rstrip("/") != old["url"].rstrip("/")
            if not changed_url:
                row["url"] = old["url"]
            if changed_url or row["model"] != old["model"] or supplied:
                if old["provider"] == "configured":
                    if d.get("detach") is not True or not supplied:
                        raise ValueError("修改项目连接请确认转为独立 API 并提供新密钥")
                    row["provider"] = "api"
                # Never forward an existing secret to a different endpoint.
                key = supplied or ("" if changed_url else self.keys.get(k, ""))
                if row["provider"] == "api" and not key:
                    raise ValueError("请为该服务重新填写 API Key")
                client, _ = connections.endpoint(dict(row, key=key))
                client.close()
            next_db["custom"] = {**profiles, k: row}
        write_json(self.path, next_db)
        self.db = next_db
        if key is not None:
            self.keys[k] = key

    @synchronized
    def configure(self, d):
        op = d["action"]
        k = d.get("id")
        profiles = self.db["custom"]
        if op == "configured":
            client, model = connections.endpoint({"provider": "configured"})
            client.close()
            if any(a["provider"] == "configured" for a in profiles.values()):
                raise ValueError("项目 API 已加入")
            profiles[uuid4().hex] = dict(
                provider="configured",
                model=model,
                url=config.BASE_URL,
                name="项目 API",
                family="balanced",
                cap=180000,
            )
        elif op == "add":
            family = d["family"]
            if family not in PROFILES or d["provider"] not in ("api", "local"):
                raise ValueError("未知账号类型")
            item = dict(
                provider=d["provider"],
                model=required(d["model"], 120),
                url=required(d["url"], 500),
                name=required(d["name"], 60),
                family=family,
                cap=int(d["cap"]),
            )
            if not 0 <= item["cap"] <= 10**9 or any(
                a["name"] == item["name"] for a in profiles.values()
            ):
                raise ValueError("请使用不同账号名称和有效日预算")
            key = d.get("key", "").strip()
            client, _ = connections.endpoint(dict(item, key=key))
            client.close()
            k = uuid4().hex
            profiles[k] = item
            self.keys[k] = key
        elif op == "rules":
            r = d["routes"]
            strategy.validate_policy(r["policy"])
            targets = set(capacity.AGENTS) | profiles.keys()
            if (
                set(r["models"]) != set(capacity.AGENTS)
                or r["fallback"] not in targets
            ):
                raise ValueError("请保留原生模型映射，并选择有效的默认账号")
            for m in r["models"].values():
                if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}", m):
                    raise ValueError("模型名称无效")
            rules = []
            for rule in r["rules"]:
                if rule.get("role", "auto") not in ("auto", "chat", *strategy.ROLES):
                    raise ValueError("请选择有效的任务类别")
                if rule["provider"] not in targets or not isinstance(
                    rule["keywords"], list
                ):
                    raise ValueError("请检查规则中的 provider 和 keywords")
                rules.append(
                    dict(
                        provider=rule["provider"],
                        role=rule.get("role", "auto"),
                        keywords=[required(v, 80) for v in rule["keywords"]],
                        name=required(rule["name"], 100),
                        min=int(rule["min"]),
                    )
                )
            self.db["routes"] = dict(
                policy=r["policy"],
                fallback=r["fallback"],
                models=r["models"],
                rules=rules,
            )
        elif k not in (*capacity.AGENTS, *profiles):
            raise ValueError("账号已失效")
        elif op == "edit":
            return self._edit_account(k, d)
        elif op == "toggle":
            disabled = self.db["disabled"]
            if k in disabled:
                disabled.remove(k)
            else:
                disabled.append(k)
        elif k in profiles and op == "remove":
            del profiles[k]
            routes = self.db["routes"]
            routes["rules"] = [rule for rule in routes["rules"] if rule["provider"] != k]
            if routes["fallback"] == k:
                routes["fallback"] = C
            self.db["failures"].pop(k, None)
            self.keys.pop(k, None)
            if k in self.db["disabled"]:
                self.db["disabled"].remove(k)
        elif k in profiles and profiles[k]["provider"] == "api" and op == "unlock":
            self.keys[k] = required(d["key"], 4096)
        elif k in profiles and op == "forget":
            self.keys.pop(k, None)
        elif k in profiles and op == "preference":
            if d["family"] not in PROFILES:
                raise ValueError("未知任务偏好")
            profiles[k]["family"] = d["family"]
        elif k in profiles and op == "audio":
            profiles[k]["audio"] = not profiles[k].get("audio", False)
        elif k in profiles and op == "vision":
            profiles[k]["vision"] = not profiles[k].get("vision", True)
        elif k in profiles and op == "limit":
            cap = int(d["cap"])
            if not 0 <= cap <= 10**9:
                raise ValueError("预算无效")
            profiles[k]["cap"] = cap
        elif k in profiles and op == "reconcile":
            used = int(d["used"])
            if not self.entry(k).get("uncertain") or used < self.entry(k)["used"]:
                raise ValueError("核对后累计用量不得小于原记录")
            self.entry(k).update(used=used, uncertain=False, inflight=False)
        else:
            raise ValueError("操作无效")
        self.save()

    @synchronized
    def clients(self):
        # The desktop and quota panel share the same short-lived installation
        # snapshot. Run/login still resolve their executable at invocation.
        if time.monotonic() >= getattr(self, "_probe_until", 0):
            pending = getattr(self, "_discovery", None)
            self._discovery = None
            self._installed = pending.result() if pending else connections.available()
            self._probe_until = time.monotonic() + 15
        return self._installed

    @synchronized
    def mark_missing(self, provider):
        # A failed executable lookup says nothing about other clients or login.
        if getattr(self, "_installed", {}).get(provider):
            self._installed = {**self._installed, provider: None}

    @synchronized
    def view(self, *, target=None, planned_provider=None):
        """Rank from the shared snapshot, or recheck a single selected account."""
        def selected(items):
            if target is None:
                return items.items()
            return [(target, items[target])] if target in items else ()

        now = time.time()
        if target is None and self.refresh_enabled:
            snap = self.cache.get()
        else:
            with self.cache.lock:
                snap = dict(self.cache.data, busy=self.cache.busy)
        # A stage must not trigger full discovery or quota polling, even if
        # the UI snapshot expired. command() resolves its CLI just before spawn.
        if target is None:
            installed = self.clients()
        elif time.monotonic() < getattr(self, "_probe_until", 0):
            installed = self._installed
        else:
            installed = None

        rows = {}
        for k, model in selected(self.db["routes"]["models"]):
            if k == X:
                # Cursor has two possible transports. Keep the approved one
                # after expiry, otherwise resolve only this account's choice.
                if installed is not None:
                    provider = "cursor" if installed.get("cursor") else "t3"
                elif planned_provider in ("cursor", "t3"):
                    provider = planned_provider
                else:
                    provider = "cursor" if connections.locate("cursor")[0] else "t3"
            else:
                provider = {C: "codex", G: "agy"}[k]
            info = capacity.relevant(k, model, snap, now)
            if installed is not None and not installed.get(provider):
                info["blocked"] = "未安装客户端"
            rows[k] = dict(name=self.db.get("aliases", {}).get(k, strategy.NAMES[k]), family=k, provider=provider, **info)
        midnight = (
            datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
            + timedelta(days=1)
        ).timestamp()
        for k, item in selected(self.db["custom"]):
            e = self.entry(k)
            left = item["cap"] - e["used"] if item["cap"] else None
            locked = item["provider"] == "api" and not self.keys.get(k)
            blocked = (
                "请为当前账户保存 API 密钥"
                if locked
                else (
                    "异常退出，请核对用量"
                    if e.get("uncertain") else "预算账号使用中" if e.get("inflight")
                    else "日预算用尽" if left is not None and left <= 0 else ""
                )
            )
            if item["provider"] == "configured" and (
                not config.API_KEY
                or item["url"] != config.BASE_URL
                or item["model"] != config.MODEL
            ):
                blocked = "项目配置已变化，请移除后重新加入"
            windows = (
                []
                if left is None
                else [
                    dict(
                        label="本地日预算",
                        percent=100 * max(0, left) / item["cap"],
                        reset=midnight,
                    )
                ]
            )
            rows[k] = dict(
                item,
                source="本机",
                windows=windows,
                blocked=blocked,
                locked=locked,
                used=e["used"],
                remaining=left,
                uncertain=e.get("uncertain", False),
            )
        for k, row in rows.items():
            row.update(
                id=k,
                disabled=k in self.db["disabled"],
                recent=now - self.db["failures"].get(k, 0) < 300,
            )
            if row["disabled"]:
                row["blocked"] = "已停用"
        return dict(
            rows=rows,
            routes=self.db["routes"],
            notes=snap["notes"],
            at=snap["at"],
            busy=snap["busy"],
        )

    @staticmethod
    def input_block(task, row):
        if task.get("audio") and (not row.get("audio") or row["provider"] not in ("api", "local", "configured")):
            return "不支持音频输入"
        if task.get("vision") and (not row.get("vision", True) or row["provider"] not in ("configured", "api", "local", "codex")):
            return "不支持图片输入"
        return ""

    @synchronized
    def reserve(self, step, task):
        """Check the selected endpoint and reserve its budget in one lock."""
        k = step["id"]
        row = self.view(target=k, planned_provider=step["provider"])["rows"].get(k)
        if not row or any(row.get(field) != step.get(field) for field in ("provider", "model", "url")):
            raise ValueError("账号或模型配置已变化，请重新确认")
        blocked = row["blocked"] or self.input_block(task, row)
        if blocked:
            raise ValueError(f"{row['name']} · {blocked}，未自动切换账号")
        self.begin(k)
        return dict(provider=row["provider"], model=row["model"], url=row.get("url"),
                    key=self.keys.get(k, ""), remaining=row.get("remaining"))

    @synchronized
    def begin(self, k):
        if k in self.db["custom"]:
            entry = self.entry(k)
            if entry.get("inflight"):
                raise ValueError("此预算账号正在执行任务，请稍后重试")
            entry["inflight"] = True
            self.save()

    @synchronized
    def finish(self, k, tokens, failed):
        if k in self.db["custom"]:
            e = self.entry(k)
            e.update(used=e["used"] + tokens, inflight=False, last=time.time())
        # Local access errors settle the budget without changing provider health.
        if failed:
            self.db["failures"][k] = time.time()
        elif failed is False:
            self.db["failures"].pop(k, None)
        self.save()

    @synchronized
    def plan(self, task, *, quick=False):
        pin = task.get("pin", "auto")
        # A pinned quick send does not need a list of alternatives.
        if quick and task.get("flow") == "single" and pin != "auto":
            view = self.view(target=pin)
        else:
            view = self.view()
        cfg = view["routes"]
        p = cfg["policy"]
        prompt = task["prompt"]
        from intent import readonly_constraint
        # Permissions also apply when planning directly, without the desktop preview.
        restricted = bool(task.get("readonly") or readonly_constraint(task.get("subject") or prompt))
        role, detail, hard = strategy.classify(
            (task.get("subject") or prompt)[:6000], p
        )
        flow = task.get("flow", "single")
        stage = task.get("stage", "auto")
        if flow not in ("single", "chain", "pair", "child") or stage not in (
            "auto",
            *strategy.ROLES,
        ):
            raise ValueError("无效阶段")
        if flow in ("chain","pair") and (
            stage != "auto" or pin != "auto" or restricted
        ):
            raise ValueError("协作包含实施阶段，请取消强制只读并使用自动分配")
        pins = task.get("pins") or {}
        if not isinstance(pins, dict) or set(pins) - {"ideas", "build", "review"} or (pins and flow not in ("chain","pair")):
            raise ValueError("仅协作模式支持分阶段指定账号")
        if stage != "auto":
            role = stage
        if flow == "child":
            role = "review"

        chat = bool(task.get("direct_chat") and task.get("readonly") and flow == "single")
        inspection = (flow == "single" and stage == "auto" and not chat and not task.get("goal")
                      and role == "build" and not re.search(strategy.BUILD, prompt, re.I)
                      and (task.get("readonly") or re.search(r"^(?:请|帮我|麻烦|再)*(?:查看|解释|检查|分析|梳理|列出|读取|介绍|看看|inspect\b|explain\b|list\b)", prompt.strip(), re.I))
                      and not re.search(r"修改|再改|并改|改成|删除|创建|然后|并写|写入|并做|新增|提交|安装|更新|\b(?:change|edit|delete|create|write|update)\b", prompt, re.I))
        if inspection:
            role = "review"

        prefer = None
        reason = ""
        category = "chat" if chat else role
        if flow == "single" and pin == "auto" and stage == "auto":
            subject = task.get("subject") or prompt
            for rule in cfg["rules"]:
                if rule.get("role", "auto") not in ("auto", category):
                    continue
                if detail["score"] >= rule["min"] and (
                    not rule["keywords"] or any(w.casefold() in subject.casefold() for w in rule["keywords"])
                ):
                    prefer, reason = rule["provider"], rule["name"]
                    break
            if (not prefer and role == "build" and not chat and not hard
                    and cfg["fallback"] != C and not re.search(strategy.BUILD, subject, re.I)):
                prefer, reason = cfg["fallback"], "默认偏好"

        candidates = []
        def pick(kind, exclude=None):
            bases = strategy.priorities(kind, hard)
            # A separate Codex profile can also act as a fallback reviewer.
            bases.setdefault(C, 60)
            bases["balanced"] = 82
            bases["review"] = 100 if kind == "review" else 65
            if chat:
                bases.update({G: 96, X: 85, C: 78})
            readonly = bool(restricted or kind in ("ideas", "review"))
            fixed = pins.get("build" if kind=="small" else kind, pin)
            ranked = []
            for k, row in view["rows"].items():
                report = dict(role=kind, id=k, name=row["name"], model=row["model"], provider=row["provider"])
                candidates.append(report)
                blocked = row["blocked"] or self.input_block(task, row)
                if not blocked:
                    if k == exclude:
                        blocked = "须与实施账号分离"
                    elif fixed not in ("auto", k):
                        blocked = "未指定"
                    elif row["provider"] == "t3" and (flow != "single" or readonly):
                        blocked = "T3 只能单次派发实施"
                    elif flow == "child" and k not in self.db["custom"]:
                        blocked = "子任务需要 API 或本地模型"
                if blocked:
                    report["blocked"] = blocked
                    continue
                # A local spending cap is not expiring provider credit. Keep
                # the depletion penalty without rewarding spend near midnight.
                windows = [
                    (w, w["reset"] - time.time() if w["reset"] and k not in self.db["custom"] else None)
                    for w in row["windows"]
                ]
                # Legacy native IDs were family preferences. Prefer the exact account,
                # retaining an older family match only if its native client is absent.
                preferred = prefer == k or (prefer in capacity.AGENTS and prefer == row["family"]
                                             and view["rows"][prefer]["blocked"])
                base = 129 if preferred else bases[row["family"]]
                direct = row["provider"] in ("api", "local", "configured")
                if fixed == "auto" and direct and not preferred and not chat and base == 100:
                    base += 3
                if chat and direct and not preferred and fixed == "auto":
                    # A low daily budget or a recent failure can still outweigh this bonus.
                    base = 125
                adjust = strategy.budget(windows, p, detail["score"])
                penalty = 50 if row["recent"] else 0
                report.update(score=round(base + adjust - penalty, 2), base=base, budget=adjust, penalty=penalty)
                ranked.append(
                    dict(
                        id=k,
                        name=row["name"],
                        provider=row["provider"],
                        model=row["model"],
                        url=row.get("url"),
                        source=row["source"],
                        windows=row["windows"],
                        role=kind,
                        label="对话" if chat else "只读查看" if inspection else strategy.ROLES[kind],
                        inspection=inspection,
                        why=("手动指定账号" if fixed != "auto" else "路由规则 · " + reason if preferred else
                             "偏好账号不可用或降权，按评分改派" if prefer else
                             "纯对话，优先直连模型" if chat and direct else
                             "纯对话，按可用额度和近期状态选择客户端" if chat else
                             "只读项目问题，优先使用审查通道" if inspection else
                             strategy.ROLES[kind] + " · 按擅长任务、额度和近期状态选择"),
                        readonly=readonly,
                        base=base,
                        adjust=adjust,
                        penalty=penalty,
                        score=round(base + adjust - penalty, 2),
                    )
                )
            if not ranked:
                if fixed != "auto":
                    account = view["rows"].get(fixed)
                    if not account:
                        raise ValueError("指定账号已移除，请重新选择模型")
                    if account["blocked"]:
                        raise ValueError(account["name"] + " · " + account["blocked"])
                if view["rows"] and all(row.get("blocked") == "未安装客户端" for row in view["rows"].values()):
                    raise ValueError("没有可用账号。请在「账号额度」添加 API 或本地模型，或安装并登录支持的客户端后重启应用。")
                if task.get("audio"):
                    raise ValueError("没有可用的音频通道。请在账号额度中为支持声音的 API 开启音频输入，视频还需开启图文模式，或选择仅画面")
                if task.get("vision"):
                    raise ValueError("没有可用的图片通道，请启用 Codex 或添加支持视觉的 API")
                raise ValueError(
                    strategy.ROLES[kind]
                    + " 没有可用账号，请检查额度、只读支持及独立复核条件"
                )

            def rank(a):
                e = self.db["ledger"].get(a["id"], {})
                return a["score"], -e.get("last", 0)

            return max(ranked, key=rank)

        if flow in ("chain","pair"):
            build = pick("small" if role == "small" else "build")
            steps = ([pick("ideas")] if flow=="chain" else []) + [build, pick("review", build["id"])]
        else:
            steps = [pick(role)]
        return dict(
            candidates=candidates, category=category, steps=steps, score=detail["score"], reasons=detail["reasons"], rule=reason
        )
