"""Read filesystem identities using the same OS interface as desk.py."""
import json
import os
import sys
from pathlib import Path


def identity(folder):
    st = folder.stat()
    return f"{st.st_dev}:{st.st_ino}" if st.st_ino else ""


def copy_keys(old, stage):
    roots = [Path("projects")]
    if (old / "profiles").is_dir():
        roots.extend(p.relative_to(old) for p in (old / "profiles").glob("*/projects"))
    for root in roots:
        for folder, _, _ in os.walk(stage / root):
            source = old / Path(folder).relative_to(stage)
            before, after = identity(source), identity(Path(folder))
            if before and after and before != after:
                yield before, after


if __name__ == "__main__":
    print(json.dumps(dict(copy_keys(*map(Path, sys.argv[1:])))))
