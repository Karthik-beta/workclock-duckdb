# SPDX-FileCopyrightText: 2026 Karthik P
# SPDX-License-Identifier: MIT

"""Time business_time over a million rows, and print a Markdown summary."""

import json
from pathlib import Path
from statistics import median
from time import perf_counter

import duckdb

ROWS = 1_000_000
RUNS = 7
EXTENSION = Path(__file__).parent / "build" / "release" / "workclock.duckdb_extension"
SCHEDULE = json.dumps(
    {
        "spec": 1,
        "schedule": {
            "type": "rules",
            "zone": "Europe/London",
            "workdays": [
                {
                    "start": "09:00",
                    "end": "17:00",
                    "days": ["mon", "tue", "wed", "thu", "fri"],
                }
            ],
        },
    }
)

connection = duckdb.connect(config={"allow_unsigned_extensions": "true", "threads": 1})
connection.execute(f"LOAD '{EXTENSION.as_posix()}'")
# Starts spread over a year, and spans of up to 30 days.
connection.execute(
    "CREATE TABLE spans AS "
    "SELECT a, a + to_minutes(i * 11 % 43200) AS b FROM ("
    "SELECT i, TIMESTAMPTZ '2026-01-01 00:00:00+00' + to_minutes(i * 7 % 525600) AS a "
    f"FROM range({ROWS}) r(i))"
)

times = []
for _ in range(RUNS):
    started = perf_counter()
    row = connection.execute(
        "SELECT count(worked), max(worked) > INTERVAL 0 HOURS "
        "FROM (SELECT business_time(?, a, b) AS worked FROM spans)",
        [SCHEDULE],
    ).fetchone()
    times.append(perf_counter() - started)
    assert row == (ROWS, True)

print(f"""### business_time, {ROWS:,} rows, one constant schedule

DuckDB {duckdb.__version__}, 1 thread, {RUNS} runs. The time includes the scan and \
the aggregate around the call.

| | Milliseconds | Rows per second |
| --- | ---: | ---: |""")
for name, seconds in (("Median", median(times)), ("Fastest", min(times))):
    print(f"| {name} | {seconds * 1000:,.1f} | {ROWS / seconds:,.0f} |")
