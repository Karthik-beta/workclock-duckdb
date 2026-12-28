// SPDX-FileCopyrightText: 2026 Karthik P
// SPDX-License-Identifier: MIT

// Loads the wasm_eh build into DuckDB-Wasm in a real browser, compares its
// answers with workclock's shared examples, and writes a Markdown summary.
// Usage: node run.mjs <extension file> <chromium | firefox | webkit>

import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import playwright from "playwright";

const ROWS = 1_000_000;
const RUNS = 3;
const TIMEOUT_MS = 5 * 60_000;
const HERE = fileURLToPath(new URL(".", import.meta.url));
const WASM_PACKAGE = "/node_modules/@duckdb/duckdb-wasm";
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };
const FIXTURE_ERRORS = {
  no_working_time: "no working time found",
  out_of_range: "result is outside the supported range",
};

const PAGE = `<!doctype html>
<link rel="icon" href="data:,">
<script type="importmap">
{"imports": {
  "@duckdb/duckdb-wasm": "${WASM_PACKAGE}/dist/duckdb-browser.mjs",
  "apache-arrow": "/node_modules/apache-arrow/Arrow.dom.mjs",
  "flatbuffers": "/node_modules/flatbuffers/mjs/flatbuffers.js",
  "tslib": "/node_modules/tslib/tslib.es6.mjs"
}}
</script>
<script type="module">
import { AsyncDuckDB, VoidLogger } from "@duckdb/duckdb-wasm";
let connection;
window.start = async () => {
  const worker = new Worker("${WASM_PACKAGE}/dist/duckdb-browser-base.worker.js");
  const crashed = new Promise((_, reject) => {
    worker.addEventListener("error", (event) => reject(new Error("worker: " + event.message)));
  });
  const db = new AsyncDuckDB(new VoidLogger(), worker);
  await Promise.race([db.instantiate("${WASM_PACKAGE}/dist/duckdb-base.wasm"), crashed]);
  await db.open({ path: ":memory:", allowUnsignedExtensions: true });
  connection = await db.connect();
};
// The first row as an array, and the time the query took.
window.query = async (sql) => {
  const started = performance.now();
  const table = await connection.query(sql);
  const milliseconds = performance.now() - started;
  const row = table.numRows > 0 ? Object.values(table.get(0).toJSON()) : [];
  return { row: row.map((value) => (typeof value === "bigint" ? Number(value) : value)), milliseconds };
};
window.ready = true;
</script>`;

const [extensionFile, browserName] = process.argv.slice(2);
if (!extensionFile || !["chromium", "firefox", "webkit"].includes(browserName)) {
  throw new Error("usage: node run.mjs <extension file> <chromium | firefox | webkit>");
}
const extension = readFileSync(extensionFile);
const fixture = JSON.parse(
  readFileSync(join(HERE, "../../.workclock/tests/fixtures/design_examples.json"), "utf8"),
);
const packageVersion = JSON.parse(
  readFileSync(join(HERE, WASM_PACKAGE, "package.json"), "utf8"),
).version;

/** What DuckDB reads from the end of the file before it loads it. */
function footer(file) {
  const field = (index) => {
    const start = file.length - 512 + index * 32;
    return file.subarray(start, start + 32).toString("latin1").replaceAll("\0", "");
  };
  return { abi: field(3), extensionVersion: field(4), apiVersion: field(5), platform: field(6) };
}

const requests = [];
let extensionPath;
const server = createServer((request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url, "http://localhost").pathname))
    .replaceAll("\\", "/");
  let body;
  let type = "text/html";
  if (path.startsWith("/repository/")) {
    requests.push(path);
    if (path === extensionPath) {
      body = extension;
      type = TYPES[".wasm"];
    }
  } else if (path === "/") {
    body = PAGE;
  } else if (path.startsWith("/node_modules/")) {
    try {
      body = readFileSync(join(HERE, path));
      type = TYPES[extname(path)] ?? "application/octet-stream";
    } catch {
      // Answered with 404 below.
    }
  }
  response.writeHead(body === undefined ? 404 : 200, { "content-type": type });
  response.end(body);
});

const text = (value) => `'${value.replaceAll("'", "''")}'`;
const instant = (value) => `${text(value)}::TIMESTAMPTZ`;

function node(name) {
  if (name in fixture.schedules) return { type: "rules", ...fixture.schedules[name] };
  const [left, op, right] = fixture.combined_schedules[name];
  return { type: "combined", left: node(left), op, right: node(right) };
}
const schedule = (name) => text(JSON.stringify({ spec: 1, schedule: node(name) }));

/** An amount of a fixture case as an INTERVAL, which is exact to the microsecond. */
function interval({ seconds, nanoseconds = 0 }, sign = 1n) {
  return `to_microseconds(${sign * (BigInt(seconds) * 1_000_000n + BigInt(nanoseconds / 1000))})`;
}

/** One SQL query with one value, and the value or the error it must give. */
function checks() {
  const [a, b] = ["2026-01-05T09:00:00Z", "2026-01-05T10:00:00Z"].map(instant);
  const office = schedule("mf_9_17");
  const list = [
    { id: "NULL schedule", sql: `SELECT business_time(NULL, ${a}, ${b})::VARCHAR`, value: null },
    { id: "NULL start", sql: `SELECT business_time(${office}, NULL, ${b})::VARCHAR`, value: null },
    {
      id: "NULL interval",
      sql: `SELECT business_time_add(${office}, ${a}, NULL)::VARCHAR`,
      value: null,
    },
    {
      id: "invalid schedule",
      sql: `SELECT business_time('{', ${a}, ${b})`,
      error: "invalid schedule JSON",
    },
    {
      id: "unknown time zone",
      sql: `SELECT business_time(${office.replace('"UTC"', '"Mars/Base"')}, ${a}, ${b})`,
      error: "unknown time zone `Mars/Base`",
    },
  ];
  for (const item of [...fixture.cases, ...fixture.combinations]) {
    const { id, op, expect } = item;
    if (op === "between") {
      const call = `business_time(${schedule(item.schedule)}, ${instant(item.a)}, ${instant(item.b)})`;
      list.push({ id, sql: `SELECT ${call}::VARCHAR`, same: interval(expect) });
    } else if (op === "add" || op === "sub") {
      const amount = interval(item, op === "add" ? 1n : -1n);
      const call = `business_time_add(${schedule(item.schedule)}, ${instant(item.t)}, ${amount})`;
      const wanted =
        "error" in expect
          ? { error: FIXTURE_ERRORS[expect.error] }
          : { same: instant(expect.instant) };
      list.push({ id, sql: `SELECT ${call}::VARCHAR`, ...wanted });
    }
  }
  return list;
}

/** Where to look first when a stage fails. */
function likelyCause(stage, message) {
  if (stage === "start DuckDB-Wasm") return "DuckDB-Wasm or this test: no extension was involved yet";
  if (/crashed/.test(message)) return "the browser: its page crashed, perhaps out of memory";
  if (stage === "create a million rows") return "DuckDB-Wasm: this query does not call the extension";
  if (stage !== "load the extension") return "the extension: it loaded, and a query failed";
  if (/could not be fetched/.test(message)) {
    return `this test's server: DuckDB asked for ${requests.join(", ") || "nothing"}`;
  }
  if (/could not be loaded/.test(message)) {
    return "our build, or an Emscripten version that does not match DuckDB-Wasm's: the module did not link";
  }
  if (/built for|C API/i.test(message)) return "the C API version or platform in our build's footer";
  return "not recognised: read the error";
}

const metadata = footer(extension);
const facts = [
  ["DuckDB-Wasm package", packageVersion],
  ["Extension size", `${extension.length.toLocaleString("en")} bytes`],
  ["Extension size, gzip", `${gzipSync(extension).length.toLocaleString("en")} bytes`],
  ["Extension built for", `${metadata.platform}, C API ${metadata.apiVersion} (${metadata.abi})`],
  ["Extension version", metadata.extensionVersion],
];
const problems = [];
let stage = "start DuckDB-Wasm";
let browser;

async function test() {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await playwright[browserName].launch();
  facts.unshift(["Browser", `${browserName} ${browser.version()}`]);
  const page = await browser.newPage();
  page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
  page.on("console", (line) => {
    if (line.type() === "error") problems.push(`console: ${line.text()}`);
  });
  const query = (sql) => page.evaluate((sql) => window.query(sql), sql);

  await page.goto(origin);
  await page.waitForFunction(() => window.ready, undefined, { timeout: 30_000 });
  await page.evaluate(() => window.start());
  const [version] = (await query("SELECT version()")).row;
  const [platform] = (await query("PRAGMA platform")).row;
  facts.push(["DuckDB in DuckDB-Wasm", `${version}, platform ${platform}`]);

  stage = "load the extension";
  extensionPath = `/repository/${version}/${platform}/workclock.duckdb_extension.wasm`;
  await query(`INSTALL workclock FROM '${origin}/repository'`);
  await query("LOAD workclock");
  facts.push(["Loaded from", `\`${requests.join(", ")}\``]);

  stage = "compare answers";
  const list = checks();
  let wrong = 0;
  for (const { id, sql, value, same, error } of list) {
    let wanted = value;
    let got;
    if (same) [wanted] = (await query(`SELECT (${same})::VARCHAR`)).row;
    try {
      [got] = (await query(sql)).row;
    } catch (thrown) {
      got = thrown.message;
      if (error && got.includes(error)) continue;
    }
    if (error || got !== wanted) {
      wrong += 1;
      problems.push(`${id}: expected ${error ?? wanted}, got ${got}`);
    }
  }
  facts.push(["Answers", `${list.length - wrong} of ${list.length} correct`]);
  if (wrong > 0) throw new Error(`${wrong} wrong answers`);

  stage = "create a million rows";
  // The same rows as benchmark.py. Adding an interval to a TIMESTAMPTZ needs
  // the ICU extension, which DuckDB-Wasm would have to download.
  await query(
    `CREATE TABLE spans AS SELECT to_timestamp(a) AS a, to_timestamp(a + i * 11 % 43200 * 60) AS b
     FROM (SELECT i, 1767225600 + i * 7 % 525600 * 60 AS a FROM range(${ROWS}) r(i))`,
  );
  stage = "time a million rows";
  const london = schedule("mf_9_17").replace('"UTC"', '"Europe/London"');
  const times = [];
  for (let run = 0; run < RUNS; run += 1) {
    const { row, milliseconds } = await query(
      `SELECT count(worked), max(worked) > INTERVAL 0 HOURS
       FROM (SELECT business_time(${london}, a, b) AS worked FROM spans)`,
    );
    if (row[0] !== ROWS || row[1] !== true) throw new Error(`unexpected result: ${row}`);
    times.push(milliseconds);
  }
  times.sort((x, y) => x - y);
  facts.push([
    `business_time, ${ROWS.toLocaleString("en")} rows`,
    `median ${times[(RUNS - 1) / 2].toFixed(0)} ms, fastest ${times[0].toFixed(0)} ms, ${RUNS} runs, one constant schedule`,
  ]);
}

let failure;
try {
  await Promise.race([
    test(),
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`no result after ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
    }),
  ]);
} catch (error) {
  failure = error;
}

const summary = [`### ${browserName}: ${failure ? "failed" : "passed"}`, "", "| | |", "| --- | --- |"];
summary.push(...facts.map(([name, value]) => `| ${name} | ${value} |`));
if (failure) {
  summary.push(`| Failed at | ${stage} |`, `| Look first at | ${likelyCause(stage, failure.message)} |`);
  summary.push("", "````text", failure.message, ...problems, "````");
}
console.log(summary.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n")}\n\n`);
}
// Not browser.close(), which can wait for ever after a crash. Playwright stops
// the browser when this process exits.
process.exit(failure ? 1 : 0);
