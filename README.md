# workclock for DuckDB

Working time between two instants, as SQL functions in a
[DuckDB](https://duckdb.org) extension. It runs the
[workclock](https://github.com/Karthik-beta/workclock) engine inside the query.

**Not released yet.** There is nothing to install, and the functions may
change. CI has built it for
[eight platforms](https://github.com/Karthik-beta/workclock-duckdb/actions/runs/52111541401)
and run its tests on five of them: see the [table](#community-extensions) and
[Not verified](#not-verified).

## Example

```sql
SET VARIABLE office = '{
  "spec": 1,
  "schedule": {
    "type": "rules",
    "zone": "Europe/London",
    "workdays": [{"start": "09:00", "end": "17:00", "days": ["mon", "tue", "wed", "thu", "fri"]}]
  }
}';

-- Friday 16:00 to Monday 10:00: 2 hours
SELECT business_time(
    getvariable('office'),
    TIMESTAMPTZ '2026-01-09 16:00:00+00',
    TIMESTAMPTZ '2026-01-12 10:00:00+00'
);

-- 2 working hours after Friday 16:00: Monday 10:00
SELECT business_time_add(
    getvariable('office'),
    TIMESTAMPTZ '2026-01-09 16:00:00+00',
    INTERVAL 2 HOURS
);
```

| Function | Result |
| --- | --- |
| `business_time(schedule, start, end)` | `INTERVAL`, negative when `end` is before `start` |
| `business_time_add(schedule, start, interval)` | `TIMESTAMP WITH TIME ZONE` |

- `schedule` is a document in workclock's
  [schedule format v1](https://github.com/Karthik-beta/workclock/blob/v0.6.0/spec/schedule-v1.md),
  a rule schedule or a combined one.
- `start` and `end` must be `TIMESTAMP WITH TIME ZONE`. DuckDB would cast a
  `TIMESTAMP` or `DATE` in the session's time zone without notice, so those are
  an error. Name the zone with `AT TIME ZONE` first. A plain string such as
  `'2026-01-09 16:00:00+00'` needs a cast or the `TIMESTAMPTZ` prefix.
- A NULL argument gives NULL. An invalid schedule, or an instant outside
  workclock's range, stops the query with an error.
- The result of `business_time` is an `INTERVAL` that holds only microseconds,
  never days or months. A DuckDB interval stores those three
  [separately](https://duckdb.org/docs/stable/sql/data_types/interval), so this
  is exact, and 48 working hours stay 48 hours.
- `business_time_add` rejects an interval with days or months, because a day
  has no fixed amount of working time. Subtracting two timestamps in DuckDB
  gives such an interval.
- Nothing is rounded. A schedule with times finer than a microsecond gives an
  error when the result is not a whole number of microseconds.
- The schedule is parsed again only when its text differs from the row before,
  so a constant schedule is parsed once per chunk.

## DuckDB versions

One build is meant to load in DuckDB 1.5.6 and later, including 2.0. CI tests
the same file in 1.5.6 and in the newest version. An older DuckDB should refuse
to load it.

DuckDB has two C APIs for extensions. This is their state on 27 December 2026:

- **Version 1** is stable. An extension built for version 1.5.6 of it is not
  tied to one DuckDB release: the
  [loader of DuckDB 2.0.1](https://github.com/duckdb/duckdb/blob/v2.0.1/src/main/extension.cpp#L55)
  accepts any stable version up to 1.5.6. Scalar functions are in its
  [stable part](https://github.com/duckdb/duckdb/blob/v2.0.1/src/include/duckdb.h).
- **Version 2** came with DuckDB 2.0. It
  [has no stable part yet](https://github.com/duckdb/duckdb/blob/v2.0.1/src/include/duckdb_extension_v2.h),
  so each build loads in exactly one DuckDB release. DuckDB
  [wants feedback before it calls it stable](https://duckdb.org/2026/10/21/announcing-duckdb-200).
  The official [Rust template](https://github.com/duckdb/extension-template-rs)
  uses this version, through the beta crate `duckdb-neo`.

This extension uses version 1. The risk is that DuckDB drops it: the
[community extensions FAQ](https://duckdb.org/community_extensions/faq) already
calls it the old API, available "in DuckDB 1.1 to 1.5", although 2.0.1 still
loads it. Move to version 2 when it has a stable part.

The bindings are `libduckdb-sys` 1.10506.1, without the `duckdb` crate, which
would add Arrow. The version is fixed because the bindings read every function
that their DuckDB release has. Those made for 2.0.1 read two functions more than
1.5.6 provides, past the end of its table.

## Community extensions

`INSTALL workclock FROM community` needs a pull request to
[duckdb/community-extensions](https://github.com/duckdb/community-extensions)
with one
[`description.yml`](https://duckdb.org/community_extensions/documentation). What
that asks for:

- **Source:** a public, open-source repository on GitHub, named by commit. The
  file states the licence; this one is MIT.
- **Build:** DuckDB's own
  [CI tools](https://github.com/duckdb/extension-ci-tools) build the extension
  with `make`. The documentation names only `cmake` as the build system, but
  83 extensions in the repository say `build: cargo`. The tools need no
  submodule here: DuckDB's workflow
  [checks them out itself](https://github.com/duckdb/extension-ci-tools/blob/e97b2bf7210a29f58546bbdce4e8ac169316377c/.github/workflows/_extension_distribution.yml).
- **Platforms:** Linux, macOS and Windows on x86-64 and ARM, and WebAssembly,
  some of them opt-in. `excluded_platforms` leaves out the ones that do not work.
- **Tests:** SQL files in `test/sql`, which the build runs on some platforms.
- **Updates:** a new version is a pull request with the new commit. DuckDB
  rebuilds every extension for each of its releases, and
  [serves updates only for the latest stable one](https://duckdb.org/community_extensions/development).

[`description.yml`](description.yml) is a draft and has not been submitted. The
[distribution workflow](.github/workflows/distribution.yml) runs DuckDB's own
build with the same settings. Every platform it builds
[passed on 27 December 2026](https://github.com/Karthik-beta/workclock-duckdb/actions/runs/52111541401):

| Platform | DuckDB's build |
| --- | --- |
| `linux_amd64` | builds; the SQL tests run in this repository's CI instead |
| `linux_arm64`, `osx_arm64`, `windows_amd64`, `windows_arm64` | builds and runs the SQL tests |
| `osx_amd64`, `wasm_mvp` | builds only, so nothing shows that the file loads |
| `wasm_eh` | builds; [`tests/browser`](tests/browser/run.mjs) [loads the file](https://github.com/Karthik-beta/workclock-duckdb/actions/runs/52115192091) in DuckDB-Wasm in Chromium, Firefox and WebKit |
| `wasm_threads` | excluded: another Rust extension [reports that it builds but does not load](https://github.com/duckdb/community-extensions/blob/c29fd65a805e00a27a97854ee568474f5d3a0f7b/extensions/laterite_ags4/description.yml) |
| `windows_amd64_mingw` | excluded: its tests are skipped |
| `linux_amd64_musl`, `linux_arm64_musl` | opt-in, not chosen |

On 27 December 2026, a search of the descriptions in the community repository
found no extension that measures working time. The nearest is
[tick](https://github.com/duckdb/community-extensions/blob/main/extensions/tick/description.yml),
which filters timestamps by patterns that can include workdays and hours. It
does not compute durations.

## Speed

`business_time` over one million rows with one constant schedule took a median
of 1.91 seconds, about 523,000 rows per second. That is
[one CI run](https://github.com/Karthik-beta/workclock-duckdb/actions/runs/52111545769) on
27 December 2026, on GitHub's `ubuntu-26.04` x86-64 runner with DuckDB 2.0.1,
one thread and seven repeats. The time includes the scan and the aggregate
around the call. Shared runners vary, so expect other numbers elsewhere.

Starting the CI workflow by hand runs [`benchmark.py`](benchmark.py) again and
writes the times to the job summary.

## Not verified

- The macOS x86-64 and `wasm_mvp` files are built but never loaded.

## Development

Building needs Rust 1.88 or later, Python 3, `make` and a C compiler, which a
build script in the dependencies uses. `tests/` replays the shared examples of
the workclock repository, and `test/sql/` is in DuckDB's test format.

```sh
git clone --depth 1 --branch v0.6.0 https://github.com/Karthik-beta/workclock .workclock
git clone --depth 1 --branch v2.0-cyanoptera https://github.com/duckdb/extension-ci-tools
make configure release
make test_release
uv sync --locked
uv run --no-sync pytest
```

The result is `build/release/workclock.duckdb_extension`. It is not signed, so
DuckDB loads it only with
[`allow_unsigned_extensions`](https://duckdb.org/docs/stable/operations_manual/securing_duckdb/securing_extensions).

Report problems in this repository, and security problems as
[workclock's policy](https://github.com/Karthik-beta/workclock/blob/main/SECURITY.md)
describes.

## Author

Made by [Karthik Parameshwara](https://github.com/Karthik-beta) ([karthik.nz](https://karthik.nz)). [Follow on GitHub](https://github.com/Karthik-beta) for more tools like this.

## Licence

[MIT](LICENSE).
