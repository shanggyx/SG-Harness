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
        timeout=22,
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
