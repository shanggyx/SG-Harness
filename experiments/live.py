"""Opt-in paid tool benchmark. Only generated content, at most five requests per task."""
import argparse
import json
import sqlite3
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import config
import tools
from agents import Agent
from run_context import RunContext
from telemetry import TelemetryTracker
from openai import OpenAI

SCHEMA = "CREATE TABLE sales(id INTEGER PRIMARY KEY, shop TEXT, amount INTEGER, refunded INTEGER);"
CASES = [
    ("sum", "List shop and total amount of non-refunded sales, largest total first, ties by shop ascending.",
     "select shop,sum(amount) from sales where refunded=0 group by shop order by 2 desc,1"),
    ("winner", "Return the id of the largest sale per shop, including refunds. Tie break by smallest id. Sort results by shop.",
     "select id from sales s where id=(select id from sales where shop=s.shop order by amount desc,id limit 1) order by shop"),
    ("running", "Return id and running sum of amount within its shop (ordered by id, refunds count as zero). Include every row, output sorted by id.",
     "select id,sum(amount*(1-refunded)) over(partition by shop order by id) from sales order by id"),
    ("ratio", "List shop and percent refunded by row count (0-100), rounded to 1 decimal. Include only shops with >=2 rows. Order by shop.",
     "select shop,round(100.0*avg(refunded),1) from sales group by shop having count(*)>=2 order by shop"),
    ("second", "Return shop and second largest distinct amount in each shop including refunds. Omit shops with fewer than two distinct values. Order by shop.",
     "select shop,max(amount) from sales s where amount < (select max(amount) from sales where shop=s.shop) group by shop order by shop")
]


def verify(query, gold):
    for i in range(4):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute(SCHEMA)
            rows=[(j,chr(65+(j*j+i)%5),(j*7+i)%9, int((j+i)%4==0)) for j in range(1, 2+i*11)]
            db.executemany("insert into sales values(?,?,?,?)",rows)
            expected=db.execute(gold).fetchall()
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH,100000)
            db.set_progress_handler(lambda: 1,100000)
            db.set_authorizer(lambda op,*args: sqlite3.SQLITE_OK if op in
                {sqlite3.SQLITE_SELECT,sqlite3.SQLITE_READ,sqlite3.SQLITE_FUNCTION} else sqlite3.SQLITE_DENY)
            if db.execute(query).fetchmany(100)!=expected:
                return False
    return True


def run(case):
    name,prompt,gold=case
    row=dict(task=name,passed=False,calls=0)
    with tempfile.TemporaryDirectory() as tmp, OpenAI(api_key=config.API_KEY,base_url=config.BASE_URL,
                                                       timeout=45,max_retries=0) as client:
        ws=Path(tmp)
        (ws/"schema.sql").write_text(SCHEMA,encoding="utf8")
        tel=TelemetryTracker(ws)
        ctx=RunContext(ws,{"CHECK_SOURCE": True,"SQL_SCHEMA":SCHEMA,"MAX_AGENT_ITERATIONS":5,"MODEL":config.MODEL},tel,client)
        schemas=[s for s in tools.TOOL_SCHEMAS if s["function"]["name"] in {"read_file","write_file","edit_file"}]
        events=[]
        def event(kind,payload):
            if kind=="tool.result":
                row.setdefault("tools",[]).append([payload["tool"], payload["result"][:160]])
            if kind=="model.usage":
                events.append(payload)
        agent=Agent("bench","You solve SQLite tasks. Read schema.sql via read_file. Then write one SQLite SELECT statement to answer.sql using write_file. No markdown. Finish briefly. refunded is 1 for refunded, 0 otherwise.",
                    run_context=ctx,tool_schemas=schemas,on_event=event)
        start=time.perf_counter()
        try:
            agent.run(prompt)
            row["sql"]=(ws/"answer.sql").read_text(encoding="utf8")
            row["passed"]=verify(row["sql"],gold)
        except Exception as exc:
            if isinstance(exc,sqlite3.Error):
                row["detail"]=str(exc)
            row.update(error=type(exc).__name__,status=getattr(exc,"status_code",None))
        row.update(elapsed_ms=round((time.perf_counter()-start)*1000),calls=len(events),
                   input_tokens=sum(e["input"] for e in events),
                   cached=sum(e["cached"] for e in events) if events and all(e["cached"] is not None for e in events) else None,
                   first_delta_ms=[round(e["ttft"]) for e in events if e["ttft"] is not None])
    return row


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--paid",action="store_true",required=True)
    parser.add_argument("--start",type=int,default=0)
    parser.add_argument("--limit",type=int,default=5)
    args=parser.parse_args()
    if not config.API_KEY:
        raise SystemExit("Missing OPENAI_API_KEY")
    config.LLM_ATTEMPTS=1
    config.LLM_MAX_OUTPUT=1536
    for case in CASES[args.start:args.start+args.limit]:
        row=run(case)
        print(json.dumps(row),flush=True)
        if row.get("error") and not row["calls"]:
            break
