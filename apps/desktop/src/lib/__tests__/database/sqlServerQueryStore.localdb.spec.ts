import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { sqlServerQueryStorePlanTimelineSql, sqlServerQueryStoreRegressionsSql, sqlServerQueryStoreStatusSql, sqlServerQueryStoreTopQueriesSql } from "@/lib/database/sqlServerQueryStore";

// Opt in with an existing disposable database. The fixture queries only SELECT from inline rowsets.
const instance = process.env.DBX_QUERY_STORE_LOCALDB_INSTANCE;
const database = process.env.DBX_QUERY_STORE_LOCALDB_DATABASE;
const end = "2026-09-05T12:30:00";
const id = "9007199254740993";
const planA = "9007199254740997";
const planB = "9007199254740998";

function run(sql: string): string[][] {
  if (!instance || !/^[\w-]+$/.test(instance) || !database || !/^DbxAccept_\w+$/.test(database)) throw new Error("Specify a disposable DbxAccept_ LocalDB database");
  const command = spawnSync("sqlcmd", ["-S", `(localdb)\\${instance}`, "-d", database, "-E", "-b", "-l", "20", "-t", "30", "-h", "-1", "-W", "-s", "|"], { input: `SET NOCOUNT ON;\n${sql}\nGO\n`, encoding: "utf8", timeout: 55_000 });
  if (command.error) throw command.error;
  if (command.status !== 0) throw new Error(command.stdout + command.stderr);
  return command.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split("|").map((cell) => cell.trim()));
}

const fixtures = `WITH query_store_runtime_stats_interval AS (
  SELECT id AS runtime_stats_interval_id, CONVERT(datetimeoffset, start_utc) AS start_time, CONVERT(datetimeoffset, end_utc) AS end_time
  FROM (VALUES (1, '2026-09-05T10:00:00Z', '2026-09-05T10:30:00Z'), (2, '2026-09-05T10:30:00Z', '2026-09-05T11:30:00Z'),
               (3, '2026-09-05T11:30:00Z', '2026-09-05T12:00:00Z'), (4, '2026-09-05T12:00:00Z', '2026-09-05T13:00:00Z')) AS v(id, start_utc, end_utc)
), query_store_plan AS (
  SELECT CONVERT(bigint, plan_id) AS plan_id, CONVERT(bigint, query_id) AS query_id
  FROM (VALUES (${planA}, ${id}), (${planB}, ${id}), (10, 9007199254740992), (11, 3), (12, 4), (13, 5), (14, 6)) AS v(plan_id, query_id)
), query_store_query AS (
  SELECT DISTINCT query_id, query_id AS query_text_id FROM query_store_plan
), query_store_query_text AS (
  SELECT * FROM (VALUES (${id}, 'regressed'), (9007199254740992, 'improved'), (3, 'missing baseline'), (4, 'missing recent'), (5, 'unchanged'), (6, 'smaller increase')) AS v(query_text_id, query_sql_text)
), query_store_runtime_stats AS (
  SELECT CONVERT(bigint, plan_id) AS plan_id, interval_id AS runtime_stats_interval_id, outcome AS execution_type,
         CONVERT(bigint, n) AS count_executions, CONVERT(float, us) AS avg_duration
  FROM (VALUES (${planA}, 1, 0, 1, 900000), (${planA}, 2, 0, 2, 2000), (${planA}, 3, 0, 2, 10000),
               (${planB}, 4, 0, 1, 10000), (${planB}, 4, 0, 3, 2000), (${planB}, 4, 4, 1, 100000), (${planA}, 4, 3, 1, 500000),
               (10, 2, 0, 5, 30000), (10, 4, 0, 1, 6000), (11, 2, 3, 1, 1), (11, 4, 0, 1, 60000), (12, 2, 0, 1, 1000),
               (13, 2, 0, 1, 3500), (13, 4, 0, 4, 3500), (14, 2, 0, 2, 20000), (14, 4, 0, 1, 21000)) AS v(plan_id, interval_id, outcome, n, us)
)`;

function withFixtures(sql: string) {
  const query = sql.replaceAll("sys.query_store_", "query_store_");
  return query.startsWith("WITH ") ? `${fixtures}, ${query.slice(5)}` : `${fixtures}\n${query}`;
}

describe.skipIf(!instance || !database)("Query Store SQL on LocalDB", { timeout: 120_000 }, () => {
  it("compiles all reports against the actual catalog", () => {
    const [status] = run(sqlServerQueryStoreStatusSql());
    expect(status).toHaveLength(7);
    run(sqlServerQueryStoreTopQueriesSql(24, status[6]));
    run(sqlServerQueryStoreRegressionsSql(24, status[6]));
    run(sqlServerQueryStorePlanTimelineSql(id, 24, "cpu", status[6]));
  });

  it("returns only increases across both windows, ranked by the weighted per-execution increase in ms", () => {
    const rows = run(withFixtures(sqlServerQueryStoreRegressionsSql(1, end)));
    expect(rows.map(([queryId, statement, ...values]) => [queryId, statement, ...values.map(Number)])).toEqual([
      [id, "regressed", 6, 2, 6, 2, 4],
      ["6", "smaller increase", 21, 20, 1, 2, 1],
    ]);
  });

  it("combines current-interval rows per plan, keeps UTC bounds, and includes prior intervals only for comparison", () => {
    const regression = run(withFixtures(sqlServerQueryStorePlanTimelineSql(id, 1, "regressions", end)));
    expect(regression.map(([plan, interval, start, finish, recent, count, avg]) => [plan, interval, start.substring(11, 16), finish.substring(11, 16), +recent, +count, +avg])).toEqual([
      [planA, "2", "10:30", "11:30", 0, 2, 2],
      [planA, "3", "11:30", "12:00", 1, 2, 10],
      [planB, "4", "12:00", "13:00", 1, 4, 4],
    ]);
    const cpu = run(withFixtures(sqlServerQueryStorePlanTimelineSql(id, 1, "cpu", end)));
    expect(cpu.map(([plan, interval, , , , count, avg]) => [plan, interval, +count, +avg])).toEqual([
      [planA, "3", 2, 10],
      [planA, "4", 1, 500],
      [planB, "4", 5, 23.2],
    ]);
  });
});
