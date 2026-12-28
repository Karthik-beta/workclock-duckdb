# SPDX-FileCopyrightText: 2026 Karthik P
# SPDX-License-Identifier: MIT

import json
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from typing import Any

import duckdb
import pytest

ROOT = Path(__file__).parents[1]
EXTENSION = ROOT / "build" / "release" / "workclock.duckdb_extension"
FIXTURE = json.loads(
    (ROOT / ".workclock" / "tests" / "fixtures" / "design_examples.json").read_text(
        encoding="utf-8"
    )
)
CASES = FIXTURE["cases"] + FIXTURE["combinations"]
BETWEEN = [case for case in CASES if case["op"] == "between"]
ADD = [case for case in CASES if case["op"] in ("add", "sub")]
MESSAGES = {
    "no_working_time": "no working time found",
    "out_of_range": "result is outside the supported range",
}


def node(name: str) -> dict[str, Any]:
    if name in FIXTURE["schedules"]:
        return {"type": "rules", **FIXTURE["schedules"][name]}
    left, op, right = FIXTURE["combined_schedules"][name]
    return {"type": "combined", "left": node(left), "op": op, "right": node(right)}


def document(name: str) -> str:
    return json.dumps({"spec": 1, "schedule": node(name)})


def amount(parts: dict[str, Any]) -> timedelta:
    # Every example is exact to the microsecond, which is what an INTERVAL holds.
    micros, finer = divmod(parts.get("nanoseconds", 0), 1000)
    assert finer == 0
    return timedelta(seconds=parts["seconds"], microseconds=micros)


def signed_micros(case: dict[str, Any]) -> int:
    micros = amount(case) // timedelta(microseconds=1)
    return micros if case["op"] == "add" else -micros


OFFICE = document("mf_9_17")
MONDAY_9 = "TIMESTAMPTZ '2026-01-05T09:00:00Z'"
MONDAY_10 = "TIMESTAMPTZ '2026-01-05T10:00:00Z'"


@pytest.fixture(scope="module")
def connection() -> Iterator[duckdb.DuckDBPyConnection]:
    config = {"allow_unsigned_extensions": "true"}
    with duckdb.connect(config=config) as connection:
        connection.execute(f"LOAD '{EXTENSION.as_posix()}'")
        yield connection


def value(connection: duckdb.DuckDBPyConnection, sql: str, *parameters: object) -> Any:  # noqa: ANN401
    row = connection.execute(sql, parameters).fetchone()
    assert row is not None
    return row[0]


@pytest.mark.parametrize("case", BETWEEN, ids=[case["id"] for case in BETWEEN])
def test_business_time_matches_design_example(
    connection: duckdb.DuckDBPyConnection, case: dict[str, Any]
) -> None:
    result = value(
        connection,
        "SELECT business_time(?, ?::TIMESTAMPTZ, ?::TIMESTAMPTZ)",
        document(case["schedule"]),
        case["a"],
        case["b"],
    )
    assert result == amount(case["expect"])


@pytest.mark.parametrize("case", ADD, ids=[case["id"] for case in ADD])
def test_business_time_add_matches_design_example(
    connection: duckdb.DuckDBPyConnection, case: dict[str, Any]
) -> None:
    call = "business_time_add(?, ?::TIMESTAMPTZ, to_microseconds(?))"
    arguments = (document(case["schedule"]), case["t"], signed_micros(case))
    expect = case["expect"]
    if "error" in expect:
        with pytest.raises(duckdb.Error, match=MESSAGES[expect["error"]]):
            value(connection, f"SELECT {call}", *arguments)
    else:
        same = f"SELECT {call} = ?::TIMESTAMPTZ"
        assert value(connection, same, *arguments, expect["instant"]) is True


def test_columns_with_changing_schedules_and_nulls(
    connection: duckdb.DuckDBPyConnection,
) -> None:
    connection.execute(
        "CREATE OR REPLACE TEMP TABLE cases "
        "(row INTEGER, schedule VARCHAR, a TIMESTAMPTZ, b TIMESTAMPTZ)"
    )
    rows: list[tuple[str | None, str | None, str | None]] = []
    expected: list[timedelta | None] = []
    for case in BETWEEN:
        text, a, b = document(case["schedule"]), case["a"], case["b"]
        rows += [(text, a, b), (None, a, b), (text, None, b), (text, a, None)]
        rows.append((text, a, b))
        worked = amount(case["expect"])
        expected += [worked, None, None, None, worked]
    connection.executemany(
        "INSERT INTO cases VALUES (?, ?, ?, ?)",
        [(index, *row) for index, row in enumerate(rows)],
    )
    result = connection.execute(
        "SELECT business_time(schedule, a, b) FROM cases ORDER BY row"
    ).fetchall()
    assert [row[0] for row in result] == expected


def test_many_chunks_with_a_constant_schedule(
    connection: duckdb.DuckDBPyConnection,
) -> None:
    result = connection.execute(
        f"SELECT business_time(?, {MONDAY_9}, {MONDAY_9} + to_minutes(i)), "
        "to_minutes(least(i, 480)) FROM range(960) t(i), range(20)",
        [OFFICE],
    ).fetchall()
    assert len(result) == 19_200
    assert all(worked == expected for worked, expected in result)


@pytest.mark.parametrize(
    "arguments",
    [
        f"NULL, {MONDAY_9}, {MONDAY_10}",
        f"'x', NULL, {MONDAY_10}",
        f"'x', {MONDAY_9}, NULL",
    ],
)
def test_null_literal_gives_null(
    connection: duckdb.DuckDBPyConnection, arguments: str
) -> None:
    assert value(connection, f"SELECT business_time({arguments})") is None


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("{", "invalid schedule JSON"),
        (OFFICE.replace('"spec": 1', '"spec": 2'), "unsupported schedule spec version"),
        (OFFICE.replace('"UTC"', '"Mars/Base"'), "unknown time zone `Mars/Base`"),
        (OFFICE.replace('"UTC"', '"a\\u0000b"'), r"unknown time zone `a\\0b`"),
    ],
)
def test_schedule_error_has_the_message_of_workclock(
    connection: duckdb.DuckDBPyConnection, text: str, message: str
) -> None:
    sql = f"SELECT business_time(?, {MONDAY_9}, {MONDAY_10})"
    with pytest.raises(duckdb.Error, match=message):
        value(connection, sql, text)
    assert value(connection, sql, OFFICE) == timedelta(hours=1)


@pytest.mark.parametrize(
    "call",
    [
        f"business_time('x', TIMESTAMP '2026-01-05 09:00:00', {MONDAY_10})",
        f"business_time('x', {MONDAY_9}, TIMESTAMP '2026-01-05 10:00:00')",
        "business_time('x', DATE '2026-01-05', DATE '2026-01-06')",
        "business_time_add('x', TIMESTAMP '2026-01-05 09:00:00', INTERVAL 1 HOUR)",
    ],
)
def test_naive_timestamp_is_an_error(
    connection: duckdb.DuckDBPyConnection, call: str
) -> None:
    with pytest.raises(duckdb.BinderException, match="TIMESTAMP WITH TIME ZONE"):
        value(connection, f"SELECT {call}")


@pytest.mark.parametrize("interval", ["INTERVAL 1 DAY", "INTERVAL 1 MONTH"])
def test_interval_with_days_or_months_is_an_error(
    connection: duckdb.DuckDBPyConnection, interval: str
) -> None:
    with pytest.raises(duckdb.Error, match="without months or days"):
        value(
            connection, f"SELECT business_time_add(?, {MONDAY_9}, {interval})", OFFICE
        )


def test_infinity_is_an_error(connection: duckdb.DuckDBPyConnection) -> None:
    with pytest.raises(duckdb.Error, match="outside the supported range"):
        value(
            connection,
            f"SELECT business_time(?, {MONDAY_9}, TIMESTAMPTZ 'infinity')",
            OFFICE,
        )


def test_microseconds_are_exact_and_nanoseconds_are_not_rounded(
    connection: duckdb.DuckDBPyConnection,
) -> None:
    fine = OFFICE.replace('"09:00"', '"09:00:00.000001"')
    sql = f"SELECT business_time(?, {MONDAY_9}, {MONDAY_10})"
    expected = timedelta(hours=1) - timedelta(microseconds=1)
    assert value(connection, sql, fine) == expected
    finer = OFFICE.replace('"09:00"', '"09:00:00.000000001"')
    with pytest.raises(duckdb.Error, match="not a whole number of microseconds"):
        value(connection, sql, finer)
    with pytest.raises(duckdb.Error, match="not a whole number of microseconds"):
        value(
            connection,
            f"SELECT business_time_add(?, {MONDAY_9}, INTERVAL 1 HOUR)",
            finer,
        )
