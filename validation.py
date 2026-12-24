"""Fast, non-executing diagnostics returned in the tool observation."""
import ast
import json
from pathlib import Path
import sqlite3
import re
from contextlib import closing


def check_source(path: Path, schema: str = "") -> str:
    if path.suffix not in (".py", ".json", ".sql") or path.stat().st_size>512000:
        return ""
    if path.suffix==".sql" and not schema:
        companion=path.with_name("schema.sql")
        if (companion==path or not companion.is_file() or companion.is_symlink()
                or companion.stat().st_size>32000):
            return ""
        schema=companion.read_text(encoding="utf-8-sig")
        if not re.fullmatch(r"\s*CREATE\s+TABLE\s+\w+\s*\([\w\s,()]+\)\s*;?\s*",schema,re.I):
            return ""
    try:
        text=path.read_text(encoding="utf-8-sig")
        if path.suffix==".py":
            ast.parse(text)
        elif path.suffix==".json":
            json.loads(text)
        elif schema and re.match(r'\s*(?:SELECT|WITH)\b',text,re.I):
            # Only a trusted schema supplied by the caller. Never execute the candidate.
            with closing(sqlite3.connect(":memory:")) as db:
                db.execute(schema)
                db.set_authorizer(lambda op,*args: sqlite3.SQLITE_OK if op in
                    {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION} else sqlite3.SQLITE_DENY)
                db.execute("EXPLAIN "+text)
        else:
            return ""
    except (ValueError, SyntaxError, sqlite3.Error, RecursionError) as exc:
        return f"[error] File saved but validation failed: {exc}. Fix the file and recheck."
    return "Syntax checked. No further read-back needed."
