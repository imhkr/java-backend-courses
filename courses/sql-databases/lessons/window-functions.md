# Window Functions

Your operations team wants a queue report for a Java service. For each team, it needs the two slowest jobs completed on November 12, 2026, with the team’s total runtime next to each job. If two jobs took the same time, the lower job ID should come first.

You start with `GROUP BY team_id`. That gives you one total per team, but the job IDs are gone. You add `job_id` to the grouping and get the job IDs back, but now each total covers only one job.

You could fetch every completed job and build the report in Java. That works with a small fixture, but it sends rows across the network that the report will never show. The database already has the rows and can compare them before returning the result.

With a window function, you keep one output row per job while you calculate its position and its team’s total. Then an outer query keeps the two rows you want. The total still includes the jobs you leave out of the report.

**A window function calculates a value for each input row using a group of related rows defined by an `OVER` clause, without collapsing that group into one output row.**

## Keep the Rows, Add the Context

The rows a window can see come from the query that contains it. In our first query, `WHERE` keeps only jobs completed during the UTC day. The window splits those rows into *partitions*, which are groups that it processes independently. `PARTITION BY team_id` means that a job on team 10 never contributes to a window calculation for team 20. A window partition is not a separate table or a way of storing data.

The `OVER` clause tells PostgreSQL how to partition the rows, what order to use inside each partition, and, for functions that use it, which part of the partition to read for the current row. That last part is the *frame*. You can omit the window order and frame for a team total. You need a window order to give jobs a meaningful position.

```mermaid
flowchart LR
    Jobs["All jobs"] --> Day["Jobs in the UTC day"]
    Day --> Teams["One partition per team"]
    Teams --> Values["Position and total on each job"]
    Values --> Top["At most two jobs per team"]
    Top --> Report["Ordered report"]
```

1. **All jobs** is the saved table, including jobs outside the report period.
2. **Jobs in the UTC day** removes out-of-period rows so they cannot contribute to any team total or position.
3. **One partition per team** groups the remaining jobs for calculation without merging any rows.
4. **Position and total on each job** adds a number for the job’s position and repeats the team total on every job in that partition.
5. **At most two jobs per team** drops rows with a position greater than two. Their runtimes are already included in the totals.
6. **Ordered report** sorts the surviving rows for display. The order inside `OVER` is not a promise about the order of the query result.

Use this fixture in a scratch PostgreSQL database. `timestamptz` stores an instant; the explicit `+00` offsets make the input independent of the session’s time zone. `runtime_ms` is the duration of a single completed job in milliseconds.

```sql
CREATE TABLE job_run (
    job_id      bigint PRIMARY KEY,
    team_id     bigint NOT NULL,
    finished_at timestamptz NOT NULL,
    runtime_ms  integer NOT NULL CHECK (runtime_ms >= 0)
);

INSERT INTO job_run (job_id, team_id, finished_at, runtime_ms) VALUES
    (101, 10, '2026-11-12 09:00:00+00', 900),
    (102, 10, '2026-11-12 09:00:00+00', 900),
    (103, 10, '2026-11-12 10:00:00+00', 250),
    (104, 10, '2026-11-12 11:00:00+00', 100),
    (201, 20, '2026-11-12 09:30:00+00', 500),
    (202, 20, '2026-11-12 10:30:00+00', 300),
    (203, 20, '2026-11-12 11:30:00+00', 200),
    (999, 10, '2026-11-13 00:00:00+00', 5000);
```

Now calculate both values in a common table expression, or CTE. A CTE gives an intermediate query a name for use within the statement. Here, `scored` separates the calculation from the filter that reads its result.

```sql
WITH scored AS (
    SELECT team_id, job_id, runtime_ms,
           row_number() OVER (
               PARTITION BY team_id
               ORDER BY runtime_ms DESC, job_id  -- Break duration ties.
           ) AS position,
           sum(runtime_ms) OVER (
               PARTITION BY team_id  -- No order: use the whole partition.
           ) AS team_total_ms
    FROM job_run
    WHERE finished_at >= TIMESTAMPTZ '2026-11-12 00:00:00+00'
      AND finished_at <  TIMESTAMPTZ '2026-11-13 00:00:00+00'
)
SELECT team_id, job_id, runtime_ms, position, team_total_ms
FROM scored
WHERE position <= 2
ORDER BY team_id, position;
```

Team 10 returns jobs 101 and 102, both with a total of 2,150 ms. Team 20 returns jobs 201 and 202, both with a total of 1,000 ms. Job 103 contributes to team 10’s total even though it is not displayed. Job 999 does not contribute: the upper time bound is exclusive. With adjacent daily reports, a job at midnight belongs to exactly one day.

**Key points**
- `GROUP BY` returns one row per group; a window function adds values without collapsing the rows it receives.
- Filter source rows before the window and filter calculated positions after it.
- Use the outer `ORDER BY` to guarantee report order.

## Choose the Order and Frame

A *peer* is another row with the same values for **every** expression in the window’s `ORDER BY`. With `ORDER BY runtime_ms DESC`, jobs 101 and 102 are peers because both ran for 900 ms. With `ORDER BY runtime_ms DESC, job_id`, they are not peers because their IDs differ.

Before choosing a ranking function, ask what should happen when values tie. `row_number()` assigns a different consecutive number to each row. `rank()` assigns peers the same number and leaves a gap afterward. `dense_rank()` also gives peers the same number, but does not leave a gap. These are different report rules, not interchangeable spellings.

```mermaid
flowchart TD
    Rule["What does two mean?"] --> Rows["At most two rows"]
    Rule --> Slots["First two rank positions"]
    Rule --> Values["Top two distinct durations"]
    Rows --> Number["row_number with job ID"]
    Slots --> Rank["rank by duration"]
    Values --> Dense["dense_rank by duration"]
```

1. **What does two mean?** asks whether the cutoff counts rows, rank positions, or distinct durations.
2. **At most two rows** leads to **row_number with job ID**. Each row consumes one number, and the ID determines which tied row comes first.
3. **First two rank positions** leads to **rank by duration**. Peers share a rank, and every tied row consumes a position, so a rank can be skipped.
4. **Top two distinct durations** leads to **dense_rank by duration**. Peers share a rank, and each distinct duration advances the rank by one.

```sql
SELECT job_id, runtime_ms,
       row_number() OVER (
           ORDER BY runtime_ms DESC, job_id  -- Position must be unique.
       ) AS row_position,
       rank() OVER (
           ORDER BY runtime_ms DESC  -- Equal durations must stay peers.
       ) AS duration_rank,
       dense_rank() OVER (
           ORDER BY runtime_ms DESC
       ) AS duration_band
FROM job_run
WHERE team_id = 10
  AND finished_at >= TIMESTAMPTZ '2026-11-12 00:00:00+00'
  AND finished_at <  TIMESTAMPTZ '2026-11-13 00:00:00+00'
ORDER BY runtime_ms DESC, job_id;
```

For jobs 101, 102, 103, and 104 in that order, the row positions are `1, 2, 3, 4`, the ranks are `1, 1, 3, 4`, and the dense ranks are `1, 1, 2, 3`. A dense rank of at most two includes job 103. If a third job also took 900 ms, filtering for rank at most two would return all three tied jobs, while filtering for row position at most two would still return only two. Keep `job_id` out of the `rank()` window when equal runtimes are supposed to tie. You can still use it in the outer `ORDER BY` to put tied rows in a predictable display order.

A frame answers a different question: which rows in the current partition contribute to this calculation? Suppose the operations team adds a cumulative runtime column in completion order. With a window `ORDER BY` and no explicit frame, PostgreSQL’s default is `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`. In `RANGE` mode, that ending boundary includes all of the current row’s peers. If you order only by completion time, both 09:00 jobs see the same cumulative total of 1,800 ms.

If the report must advance one job at a time, specify a `ROWS` frame, which uses positions in the window order, and make that order unique. The frame starts at the first row in the partition and ends at the current job. Adding `ROWS` without adding the ID would still leave the order of the two 09:00 jobs unspecified.

```sql
SELECT job_id, finished_at, runtime_ms,
       sum(runtime_ms) OVER (
           ORDER BY finished_at  -- Wrong for one increment per job.
       ) AS total_through_timestamp,
       sum(runtime_ms) OVER (
           ORDER BY finished_at, job_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW  -- One job at a time.
       ) AS total_through_job
FROM job_run
WHERE team_id = 10
  AND finished_at >= TIMESTAMPTZ '2026-11-12 00:00:00+00'
  AND finished_at <  TIMESTAMPTZ '2026-11-13 00:00:00+00'
ORDER BY finished_at, job_id;
```

Job 101 shows 1,800 ms through its timestamp but 900 ms through the job itself. Job 102 shows 1,800 ms in both columns. The first calculation is not inherently wrong; it answers “How much work had finished by this timestamp?” rather than “How much work had finished through this job in report order?”

The default frame also matters for `last_value()`. Its name means “last row in the frame,” not “last row in the partition.” To repeat the final job ID on every row in the partition, make the end of the frame explicit.

```sql
SELECT job_id,
       last_value(job_id) OVER (
           PARTITION BY team_id
           ORDER BY finished_at, job_id  -- Default frame stops at this job.
       ) AS last_in_default_frame,
       last_value(job_id) OVER (
           PARTITION BY team_id
           ORDER BY finished_at, job_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
       ) AS last_in_team_day
FROM job_run
WHERE finished_at >= TIMESTAMPTZ '2026-11-12 00:00:00+00'
  AND finished_at <  TIMESTAMPTZ '2026-11-13 00:00:00+00'
ORDER BY team_id, finished_at, job_id;
```

For job 101, the default-frame expression returns 101, and the full-frame expression returns 104. Asking for the end of the partition can also change how much input PostgreSQL needs to read before it can emit the first row.

**Key points**
- Use `row_number()` for a fixed row cap and `rank()` or `dense_rank()` when ties belong in the result.
- A tie-breaker in the window order changes peer groups; one in the final output order does not.
- Use an explicit `ROWS` frame and a unique order for a per-row running total.
- `last_value()` reads the last row of its frame, not necessarily of its partition.

## Under the Hood

Follow the report from `PreparedStatement.executeQuery()` in Java to a returned row. A PostgreSQL *plan* is a tree of operations chosen for one SQL statement. Execution nodes in that tree pass rows to their parents on request. `WindowAgg` is the plan node that evaluates window functions; you can see it by name in `EXPLAIN`.

The sequence shows the inner report calculation in a plan that reuses one input order for both windows. For readability, **Windows** represents two `WindowAgg` nodes, and **Input** represents the path that supplies ordered rows. The exact input path and the placement of any output sort are decisions made by the planner.

```mermaid
sequenceDiagram
    participant Java as Java
    participant Server as Server
    participant Plan as Planner
    participant Win as Windows
    participant Input as Input
    Java->>Server: Run report with UTC bounds
    opt Statement needs parsing or analysis
        Server->>Server: Parse or analyze SQL as needed
    end
    opt A new plan is needed
        Server->>Plan: Plan the analyzed query
        Plan-->>Server: Return a plan tree
    end
    Server->>Win: Request report rows
    Win->>Input: Request ordered jobs
    Input-->>Win: Supply jobs in key order
    Win-->>Server: Supply positions and totals
    Server-->>Java: Send filtered ordered rows
```

1. **Java** executes the prepared statement with the inclusive start and exclusive stop of the report period. The JDBC driver supplies the time bounds and sends the SQL text when needed. It can refer to an existing server-side prepared statement instead of resending the SQL. Java does not iterate through jobs to assign positions.
2. **Server** parses and analyzes new SQL, resolving table and column names and checking where window expressions may appear. It can reuse valid analysis from a server-side prepared statement. Reusing that analysis does not guarantee reusing the execution plan.
3. When a new plan is needed, **Planner** chooses how to read matching rows, how to supply the order required by each window, and how to apply the outer filter and final ordering. It returns the plan tree to **Server**.
4. **Server** executes the tree. Its upper nodes request rows from **Windows** as needed to build the report.
5. **Windows** requests rows from **Input**. One window needs rows ordered by team ID, descending runtime, and job ID. The team total only needs jobs for a team to be contiguous.
6. **Input** supplies jobs in key order. A scan that already provides the order can avoid an explicit sort; a scan that does not can feed a `Sort` node. The same full key order can satisfy the shorter team-only requirement.
7. **Windows** supplies rows carrying positions and totals. The report’s two specifications remain distinct after optimization, so they use separate `WindowAgg` nodes even though they can share the input order.
8. **Server** returns the filtered, ordered result to **Java**. The JDBC driver exposes those rows as a `ResultSet`; Java never needs to receive job 103 to show the total that includes it.

The order of SQL evaluation explains why the outer filter exists. At a single query level, `WHERE` decides which rows are available to the window. If that same `WHERE` could test `row_number()`, the function would need to number rows before the filter while also seeing only the rows after the filter. PostgreSQL rejects a window expression in `WHERE`. A second query level makes the two operations unambiguous. The CTE expresses that boundary; it does not require PostgreSQL to write the intermediate rows to a separate table.

```sql
-- Wrong: WHERE at this level cannot use a window expression.
SELECT job_id
FROM job_run
WHERE row_number() OVER (
    PARTITION BY team_id ORDER BY runtime_ms DESC, job_id
) <= 2;
```

```sql
-- Right: the outer WHERE reads a column computed by the inner query.
SELECT team_id, job_id, position
FROM (
    SELECT team_id, job_id,
           row_number() OVER (
               PARTITION BY team_id ORDER BY runtime_ms DESC, job_id
           ) AS position
    FROM job_run
) AS numbered
WHERE position <= 2
ORDER BY team_id, position;
```

Inside the executor, `WindowAgg` consumes ordered tuples, PostgreSQL’s internal form of rows. It finds a partition boundary by comparing the partition keys in that ordered stream. PostgreSQL uses a *tuplestore*, an executor buffer that supports reading stored tuples at different positions, because a window function may need to look backward or forward rather than just read the current tuple.

How far the node must read depends on the function and its frame. `row_number()` can get a position from the current row’s offset in the partition. The full-partition `sum(runtime_ms)` cannot produce the correct total for the first job until it has seen the last job for that team. The executor can reuse that aggregate result for other rows with the same frame; repeating the total in the output does not mean running a separate scan for every job. PostgreSQL exposes a `WindowObject` interface to window functions that need to access rows or positions within the partition.

These operations run on the database server, not on a Java request thread. The client thread can still wait for the result, and its connection stays occupied during the call. PostgreSQL may use worker processes for parts of a parallel plan, but adding `PARTITION BY team_id` does not assign each team a worker. One large team can still make an otherwise modest-looking report expensive.

### See It Yourself

Run the report with `EXPLAIN (ANALYZE, BUFFERS)`. `ANALYZE` here means PostgreSQL executes the query and measures its plan nodes. `BUFFERS` adds information about page activity, including temporary I/O where reported. Use the fixture first; run against a larger representative dataset only where the execution cost is acceptable.

```sql
EXPLAIN (ANALYZE, BUFFERS)
WITH scored AS (
    SELECT team_id, job_id, runtime_ms,
           row_number() OVER (
               PARTITION BY team_id ORDER BY runtime_ms DESC, job_id
           ) AS position,
           sum(runtime_ms) OVER (PARTITION BY team_id) AS team_total_ms
    FROM job_run
    WHERE finished_at >= TIMESTAMPTZ '2026-11-12 00:00:00+00'
      AND finished_at <  TIMESTAMPTZ '2026-11-13 00:00:00+00'
)
SELECT team_id, job_id, runtime_ms, position, team_total_ms
FROM scored
WHERE position <= 2
ORDER BY team_id, position;
```

Read from the scan upward. Find the day filter, then the path that provides ordered jobs, then the `WindowAgg` nodes. If you see a window run condition, PostgreSQL has recognized a predicate it can use to limit some window work; it has not made the full-partition sum independent of the other jobs. Compare actual input rows with rows emitted by the report rather than judging the cost from the four returned rows.

**Key points**
- `WindowAgg` receives sorted input and uses a tuplestore when calculations need access to partition rows.
- Compatible window orders can share a sort even when the windows need separate execution nodes.
- The frame affects when the first row can be returned and how much input the executor needs to retain.
- Inspect rows entering the window nodes, not just rows returned to Java.

## Budget for the Rows You Read

Imagine a team imports a backlog and completes a large batch just before midnight. The report still returns two jobs for that team, but the total now depends on every job in the batch. If you monitor only the response size, the request looks unchanged. If you monitor query time and connection occupancy, you can see the difference.

*Skew* means that work is unevenly distributed across groups. Here, your largest team partition may matter more for buffering than the average team size. The amount of work required to sort the input also depends on the number of qualifying rows and the order in which the scan supplies them.

```mermaid
flowchart TD
    Day["Read matching jobs"] --> Order["Provide window order"]
    Order --> Window["Compute partition values"]
    Window --> Report["Filter, order, and return top jobs"]
    Order -. If sorting .-> Fits{"Does this operation's working data fit?"}
    Window -. While buffering .-> Fits
    Report -. If sorting .-> Fits
    Fits -->|Yes| Memory["Continue in memory"]
    Fits -->|No| Disk["Use temporary files"]
```

1. **Read matching jobs** applies the report bounds so only jobs from the requested day enter the calculation.
2. **Provide window order** uses a suitable existing order or sorts rows into the order required by the windows.
3. **Compute partition values** numbers jobs and sums runtimes, buffering partition data as required.
4. **Filter, order, and return top jobs** applies the position cutoff and produces the presentation order.
5. **Does this operation's working data fit?** is a working-storage decision for each sort or window buffer, marked by dashed arrows. It is not a separate step in the row stream.
6. **Continue in memory** and **Use temporary files** describe how an operation stores its data. Spilling can add I/O without changing which rows the report returns or their order.

`work_mem` is PostgreSQL’s base memory budget for operations such as sorts and window buffering before they use temporary files. It is not a cap for the whole query or the whole database connection. A plan can contain multiple such operations, and concurrent queries can consume their own budgets. Raising it globally because one report spilled can trade report latency for memory pressure across the server.

For a controlled comparison, set it only for a transaction in a diagnostic session. Run the same `EXPLAIN (ANALYZE, BUFFERS)` before and during the test, against comparable data. A `Sort` that reports disk use or a node that reports temporary block activity gives you evidence about where to investigate. No spill in the eight-row fixture proves nothing about the report after a large import.

```sql
BEGIN;
SET LOCAL work_mem = '32MB';  -- Diagnostic value, not a production default.
-- Run the report's EXPLAIN (ANALYZE, BUFFERS) here.
ROLLBACK;
```

An index on the time column gives the planner a way to find a narrow date range without reading unrelated jobs. It does not put those jobs in team and runtime order. Conversely, an index starting with team and runtime can provide the desired window order, but a report across all teams cannot use that leading key order to jump directly to one contiguous time interval. Measure with representative report ranges instead of assuming that an index that removes a sort is always faster.

```sql
CREATE INDEX job_run_finished_at_idx
    ON job_run (finished_at);  -- Helps select a narrow time range, not rank jobs.
```

Keep the input to the window narrow. Our query carries IDs and numbers, not descriptions or job payloads. If the report needs a large payload, consider looking it up by job ID after selecting the top jobs. That keeps large values out of the sorting and buffering path when the plan can defer those lookups.

Be careful when an optimization changes the input population. For example, adding `runtime_ms >= 500` to the inner `WHERE` would make the candidate set smaller, but team 10’s total would drop from 2,150 to 1,800 ms. If you need a minimum runtime for displayed rows only, put that test in the outer query. If identical daily reports become a regular source of load, consider storing computed reports instead, with an explicit rule for how late-arriving jobs update them.

**Key points**
- Two rows per team is an output limit, not a bound on database work.
- Watch for large partitions, wide rows, and temporary I/O under concurrent load.
- An index for the date filter and an index for the window order solve different problems.
- Move filters earlier only when the excluded rows should not contribute to the calculations.

## What a Window Function Is NOT

```mermaid
flowchart TD
    Need["What should the query return?"] --> Team["One summary row per team"]
    Need --> Jobs["Jobs with team context"]
    Need --> OneList["One globally capped list"]
    Team --> Group["GROUP BY"]
    Jobs --> Window["Window function"]
    OneList --> Limit["ORDER BY with LIMIT"]
```

1. **What should the query return?** starts with the result’s shape, not with a preference for a SQL feature.
2. **One summary row per team** leads to **GROUP BY** because no job-level rows need to survive.
3. **Jobs with team context** leads to **Window function** because the calculation needs multiple rows but the report still identifies individual jobs.
4. **One globally capped list** leads to **ORDER BY with LIMIT** because the cutoff applies once to the entire ordered result.

### Not a Replacement for `GROUP BY`

If a dashboard needs only total runtime by team, group once and send one row per team. A window calculation repeats the total on each job, which the dashboard would then have to discard. Conversely, grouping by team to calculate a total does not preserve individual jobs. Without a window function, you could join the grouped totals back to the jobs or use a correlated aggregate subquery.

```sql
SELECT team_id, sum(runtime_ms) AS team_total_ms
FROM job_run
WHERE finished_at >= TIMESTAMPTZ '2026-11-12 00:00:00+00'
  AND finished_at <  TIMESTAMPTZ '2026-11-13 00:00:00+00'
GROUP BY team_id  -- One row per team is the desired result.
ORDER BY team_id;
```

### Not a Global Limit

`LIMIT 2` keeps the first two rows of the final result, not two for every team. This query is useful if an operator asks for the two slowest jobs across the service. It is wrong for the team report: both rows come from team 10 in the fixture. For a per-team cap, reset the row number with `PARTITION BY team_id`, then filter those numbers outside the window query.

```sql
SELECT team_id, job_id, runtime_ms
FROM job_run
WHERE finished_at >= TIMESTAMPTZ '2026-11-12 00:00:00+00'
  AND finished_at <  TIMESTAMPTZ '2026-11-13 00:00:00+00'
ORDER BY runtime_ms DESC, job_id
LIMIT 2;  -- Two overall, not two per team.
```

### Not a Sort for the Result

`OVER (PARTITION BY team_id ORDER BY runtime_ms DESC, job_id)` defines how the window assigns positions. It does not define the row order the client receives. A plan can produce the desired order by coincidence, then stop doing so when the planner picks a different path or another query wraps the report. The `ORDER BY team_id, position` in the outer report query is the instruction that guarantees the layout.

**Key points**
- Use `GROUP BY` when the result needs only one row per group.
- Use `LIMIT` for a global cap and an outer position filter for a per-partition cap.
- Treat window order and presentation order as separate requirements.

## Putting It All Together

Put the report in one SQL statement and give its Java method a clear contract: one UTC day, at most two jobs per team, and a total covering every job in that team for that day. Java owns the time bounds and the result mapping. PostgreSQL owns the ranking, aggregation, and ordering.

```mermaid
flowchart LR
    Day["Report day"] --> Java["Java repository"]
    Java -->|Bind UTC bounds| SQL["PostgreSQL report query"]
    SQL -->|Return top rows| Map["Map result rows"]
    Map --> Result["Daily team report"]
```

1. **Report day** is the calendar date requested by the caller. This report interprets that date in UTC.
2. **Java repository** converts the date to two UTC midnights and binds them as query parameters.
3. **PostgreSQL report query** reads the jobs between those bounds, computes team totals and positions, then returns only the requested rows in presentation order.
4. **Map result rows** reads named SQL columns into Java values so the caller does not depend on column order.
5. **Daily team report** is the returned list. Its totals include jobs not displayed, and a day with no jobs produces an empty list.

The repository accepts a JDBC `DataSource`, which supplies database connections. Supply one configured for PostgreSQL through your application’s existing wiring. The method binds `OffsetDateTime` values for the `timestamptz` column and uses `long` for PostgreSQL’s `row_number()` and `sum(integer)` results. Try-with-resources closes the result set, statement, and connection even if execution or mapping fails.

```java
package com.example.jobreport;

import java.sql.SQLException;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;

public final class SlowJobReportRepository {
    private static final String SQL = """
            WITH scored AS (
                SELECT team_id, job_id, runtime_ms,
                       row_number() OVER (
                           PARTITION BY team_id
                           ORDER BY runtime_ms DESC, job_id
                       ) AS position,
                       sum(runtime_ms) OVER (PARTITION BY team_id) AS team_total_ms
                FROM job_run
                WHERE finished_at >= ?
                  AND finished_at < ?
            )
            SELECT team_id, job_id, runtime_ms, position, team_total_ms
            FROM scored
            WHERE position <= 2
            ORDER BY team_id, position
            """;

    private final DataSource dataSource;

    public SlowJobReportRepository(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public List<ReportRow> findForUtcDay(LocalDate day) throws SQLException {
        OffsetDateTime start = day.atStartOfDay().atOffset(ZoneOffset.UTC);
        OffsetDateTime stop = start.plusDays(1); // Exclusive UTC midnight.

        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(SQL)) {
            statement.setObject(1, start);
            statement.setObject(2, stop);

            try (var resultSet = statement.executeQuery()) {
                var rows = new ArrayList<ReportRow>();
                while (resultSet.next()) {
                    rows.add(new ReportRow(
                            resultSet.getLong("team_id"),
                            resultSet.getLong("job_id"),
                            resultSet.getInt("runtime_ms"),
                            resultSet.getLong("position"),
                            resultSet.getLong("team_total_ms")));
                }
                return List.copyOf(rows);
            }
        }
    }

    public record ReportRow(
            long teamId, long jobId, int runtimeMs, long position, long teamTotalMs) {
    }
}
```

Check behavior using the fixture before tuning the plan. For November 12, assert the returned job IDs in order: 101, 102, 201, and 202. Assert that job 101 precedes job 102 despite their equal durations, that team 10’s total is 2,150 rather than 1,800, and that job 999 does not appear. Add a team with one qualifying job to verify it returns one row, not two, and use an empty day to verify the empty result.

When the contract changes, change the clause that implements it. If the team asks for the two highest distinct durations, change the ranking rule and keep equal durations as peers. If it asks for a running total, specify the frame and its order. If it needs only one total per team, remove the window and group the rows. Those are three different questions, and the SQL should make the answer to each one visible.

**Key points**
- Keep the time filter, window calculations, and output filter in separate logical steps.
- Verify ties, omitted rows that still contribute, and the exclusive time boundary.
- Make Java map the report rather than recompute it, and size the database work using the input plan.
