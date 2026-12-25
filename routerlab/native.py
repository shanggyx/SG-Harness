import json, re, shutil, subprocess, time
from datetime import datetime


def epoch(v):
    if isinstance(v, (float, int)):
        return int(v / 1000 if v > 1e11 else v)
    try:
        # Older Python versions only accept 3 or 6 fractional digits.
        return int(
            datetime.fromisoformat(
                re.sub(r"(\.\d{6})\d+", r"\1", v.replace("Z", "+00:00"))
            ).timestamp()
        )
    except (AttributeError, ValueError, OverflowError, OSError):
        return 0


def label(v):
    return v if isinstance(v, str) and re.fullmatch(r"[\w./:+-]{1,90}", v) else ""


def agy_limits():
    exe = shutil.which("agy")
    if not exe:
        raise FileNotFoundError
    result = subprocess.run(
        [exe, "usage", "--json"],
        capture_output=True,
        stdin=subprocess.DEVNULL,
        timeout=10,
        check=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    groups = json.loads(result.stdout)["command"]["data"]["groups"]
    out = []
    for group in groups:
        for b in group.get("buckets", []):
            f = b.get("remaining_fraction")
            if isinstance(f, (float, int)) and 0 <= f <= 1:
                win = {"weekly": "每周", "5h": "5 小时"}.get(
                    b["window"], label(b["window"])
                )
                group_name = (
                    "Gemini"
                    if group["name"] == "Gemini Models"
                    else group["name"].replace("Claude and GPT models", "Claude / GPT")[
                        :32
                    ]
                )
                out.append(
                    dict(
                        name=group_name + " · " + win,
                        percent=round(100 * f, 2),
                        reset=epoch(b.get("reset_time")),
                        at=int(time.time()),
                    )
                )
    if not out:
        raise ValueError("quota unavailable")
    return out


def codex_windows(result):
    limits = (result.get("rateLimitsByLimitId") or {}).get("codex") or result.get("rateLimits") or {}
    windows = []
    for name in ("primary", "secondary"):
        bucket = limits.get(name) or {}
        used = bucket.get("usedPercent")
        if type(used) not in (int, float) or not 0 <= used <= 100:
            continue
        minutes = bucket.get("windowDurationMins")
        caption = {10080: "每周", 1440: "每日", 300: "5 小时"}.get(minutes)
        windows.append(dict(id=name, label=caption or (f"{minutes} 分钟" if minutes else name),
                            percent=round(100-used, 2), reset=epoch(bucket.get("resetsAt")),
                            at=int(time.time())))
    if not windows:
        raise ValueError("Codex 未返回订阅额度")
    return windows


def codex_limits():
    """Use the CLI's own login. No token files, prompts or model turns."""
    import threading
    from connections import locate
    exe, _ = locate("codex")
    if not exe:
        raise FileNotFoundError
    with subprocess.Popen(
        [exe, "app-server", "--listen", "stdio://"], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as proc:
        def send(method, **params):
            proc.stdin.write((json.dumps(dict(method=method, **params)) + "\n").encode())
            proc.stdin.flush()

        def request(i, method, **params):
            send(method, id=i, params=params)
            for line in proc.stdout:
                response = json.loads(line)
                if response.get("id") == i and "method" not in response:
                    if response.get("error"):
                        raise RuntimeError("Codex CLI 未返回额度")
                    return response.get("result") or {}
            raise TimeoutError

        deadline = threading.Timer(10, proc.kill)
        deadline.start()
        try:
            request(1, "initialize", clientInfo=dict(name="sg_harness", title="SG Harness", version="1.0"))
            send("initialized")
            try:
                reply = request(2, "account/rateLimits/read")
            except RuntimeError:
                request(3, "account/read", refreshToken=False)
                reply = request(4, "account/rateLimits/read")
            return codex_windows(reply)
        finally:
            deadline.cancel()
            if proc.poll() is None:
                proc.kill()
