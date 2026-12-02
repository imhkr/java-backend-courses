# Grouping and Aggregation

At 9 a.m., Maya opens the orders dashboard. Finance wants one row per sales region: how many paid orders came in yesterday, how many of those orders have a recorded amount, and how much money they represent. The dashboard currently pulls every order into Java and calculates the totals there.

The original code worked with a few dozen orders. Now the dashboard transfers thousands of rows to return three numbers per region. Worse, it treats an order whose amount hasn’t arrived as an order worth zero. Finance can’t tell an incomplete total from a real zero.

Maya moves the calculation into PostgreSQL. She gives the database the same date and payment filters, then asks it to return one row per region. She counts paid orders and recorded amounts separately, so the dashboard can see when a total is incomplete.

The result is smaller, but the database still has to read the qualifying orders. The key question is not just “Which function adds these amounts?” It’s “Which input rows belong together, and what should one output row mean?”

**Grouping and aggregation turn many input rows into one result row per group by calculating summaries such as counts, sums, and averages.**

## Decide What One Row Means

The **grain** of a result is what one row represents. In the `orders` table, one row represents one order. In Maya’s report, one row represents one region with at least one paid order on the requested date. Write that sentence before writing the query. It tells you what to group by and what a missing row means.

Use this fixture in a disposable PostgreSQL database. The amount is in integer cents, and all orders use the same currency. `NULL` marks a missing amount; `0` is a recorded amount. The `order_day` column is the business date assigned when the order is recorded, so this example does not derive a date from a timestamp at query time.

```sql
CREATE TABLE orders (
    order_id bigint PRIMARY KEY,
    order_day date NOT NULL,
    region text NOT NULL,
    status text NOT NULL,
    amount_cents integer CHECK (amount_cents >= 0)
);

INSERT INTO orders (order_id, order_day, region, status, amount_cents)
VALUES
    (101, DATE '2026-11-30', 'North', 'PAID', 1200),
    (102, DATE '2026-11-30', 'North', 'PAID',  800),
    (103, DATE '2026-11-30', 'North', 'PAID', NULL),
    (104, DATE '2026-11-30', 'South', 'PAID',    0),
    (105, DATE '2026-11-30', 'West',  'PAID', NULL),
    (106, DATE '2026-11-30', 'East',  'PENDING', 900),
    (107, DATE '2026-11-29', 'North', 'PAID', 5000);
```

An **aggregate function** summarizes the rows in a group. `COUNT(*)` counts every row, `COUNT(amount_cents)` counts only rows with a recorded amount, and `SUM(amount_cents)` adds the recorded amounts. `GROUP BY region` defines which rows go into the same group.

```mermaid
flowchart LR
    Input["Orders"]
    Filter["Paid on November 30"]
    North["North: 1200, 800, NULL"]
    South["South: 0"]
    West["West: NULL"]
    Report["One report row per region"]
    Input --> Filter
    Filter --> North
    Filter --> South
    Filter --> West
    North --> Report
    South --> Report
    West --> Report
```
1. `Orders` starts with seven rows, one per order.
2. `Paid on November 30` keeps five rows. It excludes the pending East order and the earlier North order before grouping.
3. `North: 1200, 800, NULL` collects three North rows; the missing amount does not exclude its order from the group.
4. `South: 0` keeps the South order, whose amount is known to be zero.
5. `West: NULL` keeps the West order, whose amount is unknown.
6. Each of the three groups contributes one row to `One report row per region`. East contributes none because no East row passed the filter.

```sql
SELECT region,
       COUNT(*) AS paid_orders,
       COUNT(amount_cents) AS priced_orders,
       SUM(amount_cents) AS known_total_cents
FROM orders
WHERE order_day = DATE '2026-11-30'
  AND status = 'PAID'
GROUP BY region
ORDER BY region;
```

| region | paid_orders | priced_orders | known_total_cents |
|---|---:|---:|---:|
| North | 3 | 2 | 2000 |
| South | 1 | 1 | 0 |
| West | 1 | 0 | `NULL` |

North’s `2000` is the **known** total, not a claim that all three orders are accounted for. South’s zero is a real total. West’s `NULL` means there were no known amounts to add. East is absent, which is different from either zero or `NULL`.

`ORDER BY region` makes the order of the report explicit. `GROUP BY region` decides membership, not presentation. A query that happens to return sorted groups in your local database can return them in a different order under a different execution plan.

**Key points**
- Define the result grain before choosing grouping columns or aggregate functions.
- `COUNT(*)` counts rows; `COUNT(column)` counts non-`NULL` values.
- A missing group, an unknown total, and a known zero mean different things.
- Use `ORDER BY` when the consumer depends on the order of the results.

## Filter Rows and Groups Separately

Finance now asks for regions with at least two paid orders. There are two decisions in that sentence: which orders are paid, and which regions have enough of them. `WHERE` answers the first question for individual rows. `HAVING` answers the second for completed groups.

This query is wrong because it asks `WHERE` to use a count that does not exist at row-filtering time:

```sql
SELECT region, COUNT(*) AS paid_orders
FROM orders
WHERE order_day = DATE '2026-11-30'
  AND status = 'PAID'
  AND COUNT(*) >= 2  -- Wrong: WHERE cannot test an aggregate.
GROUP BY region;
```

Put the count condition in `HAVING`. Keep the date and status conditions in `WHERE`, where they define the input to every aggregate.

```sql
SELECT region,
       COUNT(*) AS paid_orders,
       COUNT(amount_cents) AS priced_orders,
       SUM(amount_cents) AS known_total_cents
FROM orders
WHERE order_day = DATE '2026-11-30'
  AND status = 'PAID'
GROUP BY region
HAVING COUNT(*) >= 2  -- Right: test the completed group's count.
ORDER BY region;
```

North is the only result: three paid orders, two recorded amounts, and `2000` known cents. If the requirement is two **recorded amounts**, write `HAVING COUNT(amount_cents) >= 2`. Both conditions happen to keep North for this fixture, but they disagree if a region has two paid orders and only one recorded amount.

```mermaid
flowchart TD
    Rows["Input orders"]
    Where["WHERE: date and status"]
    Groups["GROUP BY: region"]
    Counts["Counts and sums"]
    Having{"HAVING: at least two paid orders?"}
    Show["Keep North"]
    Drop["Discard South and West"]
    Rows --> Where
    Where --> Groups
    Groups --> Counts
    Counts --> Having
    Having -->|"Yes"| Show
    Having -->|"No"| Drop
```
1. `Input orders` contains both dates and both statuses from the fixture.
2. `WHERE: date and status` selects only orders eligible for the report.
3. `GROUP BY: region` puts those orders into North, South, and West groups.
4. `Counts and sums` computes the aggregate values for each group.
5. `HAVING: at least two paid orders?` tests the completed `COUNT(*)` for each region.
6. `Yes` leads to `Keep North` because its count is three.
7. `No` leads to `Discard South and West` because each count is one. Their orders were eligible; their groups did not pass the threshold.

Sometimes the input is right for one measure but not another. Suppose Finance wants all orders and paid orders side by side, including regions with orders but none paid. Use `FILTER (WHERE ...)` to choose the rows that reach a particular aggregate. Do not put the payment condition in the query’s `WHERE`: that would remove pending orders from *both* counts.

```sql
SELECT region,
       COUNT(*) AS all_orders,
       COUNT(*) FILTER (WHERE status = 'PAID') AS paid_orders,
       SUM(amount_cents) FILTER (WHERE status = 'PAID') AS known_paid_cents
FROM orders
WHERE order_day = DATE '2026-11-30'
GROUP BY region
ORDER BY region;
```

East now appears with one order, zero paid orders, and `NULL` for known paid cents. Its pending order created the region group, but it did not reach either paid-only aggregate. A region with no orders that day still does not appear.

**Key points**
- `WHERE` decides which rows enter the grouped calculation.
- `HAVING` decides which completed groups appear in the result.
- `FILTER (WHERE ...)` changes the input to one aggregate without changing the group.
- When two counts describe different things, name them differently in SQL and in Java.

## Under the Hood

The SQL describes which result to produce, not one mandatory algorithm. PostgreSQL can group the same rows by hashing the keys or by processing rows in grouping-key order. The logical explanation stays the same for both: eligible rows feed aggregate calculations, and a group-level condition tests the resulting values.

### From SQL Text to an Execution Plan

When a JDBC `PreparedStatement` executes the report, PostgreSQL receives SQL and, when the protocol uses separate parameters, their bound values. PostgreSQL parses the SQL text, then analyzes the parsed statement. Analysis resolves names such as `orders` and `amount_cents`, determines the types of expressions, and checks grouping rules. This is where a reference to `COUNT(*)` in `WHERE` is rejected, before any order is read for the report.

After analysis, PostgreSQL applies its query rewrite rules, then plans the query. An **execution plan** is a tree of operations, such as scanning a table, grouping rows, and sorting the result. The planner uses table statistics to estimate the number of qualifying rows and groups and compare candidate plans. These estimates are not exact counts. A prepared statement is a way to separate SQL from its values; it does not guarantee that PostgreSQL always uses one fixed plan.

The following diagram traces an execution that uses `HashAggregate`, with plan creation shown for a statement that is not reusing a plan. It omits parallel execution to focus on one scan and aggregate.

```mermaid
sequenceDiagram
    participant J as JDBC
    participant Q as SQL front end
    participant P as Planner
    participant E as Executor
    J->>Q: Submit report statement
    Q->>Q: Parse, analyze, rewrite
    Q->>P: Request a plan
    P-->>Q: Return plan tree
    Q->>E: Start planned execution
    E->>E: Scan and filter orders
    E->>E: Update states by region
    E->>E: Finalize and test groups
    E->>E: Sort report rows
    E-->>J: Send report rows
```
1. `JDBC` submits the report statement to the `SQL front end`, the server stages that accept and prepare SQL for execution.
2. The `SQL front end` parses the SQL, then analyzes the expressions and checks the grouping rules. If analysis succeeds, it applies query rewrite rules.
3. The `SQL front end` asks the `Planner` for an execution plan.
4. The `Planner` returns a plan tree. In this example it calls for a scan, `HashAggregate`, and a final sort for `ORDER BY region`.
5. The `SQL front end` starts the `Executor` with that plan. Execution opens the relations it needs and creates the working state for the plan nodes.
6. The `Executor` scans orders and applies the date and status conditions so ineligible rows do not reach aggregation.
7. The `Executor` finds the group for each qualifying region in a hash table and updates that group’s aggregate state.
8. The `Executor` produces the final values from each group’s state. If the report includes `HAVING`, it tests the condition before emitting a row.
9. The `Executor` sorts the surviving report rows by region to satisfy the requested output order.
10. The server sends the report rows back to `JDBC`, which exposes them through a `ResultSet`.

### What the Executor Keeps in Memory

An **aggregate state** is the working value used to build a result. In PostgreSQL’s executor, the `Agg` plan node is handled by `ExecAgg`. An aggregate uses a **transition function** to update its state as input arrives and, when needed, a **final function** to turn that state into the returned value. That division lets the executor summarize rows without keeping all the original order records for ordinary counts and sums.

For the sample `HashAggregate`, think of each hash-table entry as a region key plus the working states for that region. The North order for `1200` contributes one to both counts and `1200` to the sum. The order for `800` contributes one to both counts and another `800` to the sum. The order with `NULL` contributes one only to `COUNT(*)`. The final result is `3`, `2`, and `2000`, regardless of the order those rows arrived. For West, no non-`NULL` value reaches the sum, so the sum is `NULL`, not zero.

For basic counts and sums, the size of an in-memory hash aggregation depends mainly on the number of distinct group keys and the size of each entry. Five million orders grouped into a few regions are a lot of scan work but only a few group entries. Five million orders grouped by `order_id` may need a group for every order. If the hash aggregation exceeds its memory allowance, PostgreSQL can split the work into batches and use temporary disk space. A response with few rows is not proof that execution used little memory or did little work.

A `GroupAggregate` plan instead consumes input ordered by its grouping keys. It can finish the current group when the key changes. If the input does not already arrive in the required order, PostgreSQL may need a `Sort` before grouping, and that sort can also use temporary disk space. The planner weighs alternatives; `GROUP BY` does not promise hashing or sorting.

### Who Does the Work

For a typical connection PostgreSQL runs the query in a server backend process, not in Java. For a nonparallel plan, that backend scans and aggregates on its own while the calling Java thread waits for JDBC. With a suitable parallel plan, PostgreSQL can use worker processes to calculate partial results and then combine those results. In that case, two workers might each count some North orders, but the final report still has only one North row.

PostgreSQL uses a **snapshot**, a view of which row versions are visible to the statement. The counts and sums in one report use that same view of the orders. Running two separate reports while orders are changing is not equivalent to getting both counts in one statement: at the default `READ COMMITTED` isolation level, successive statements can see different committed data.

### See It Yourself

Run `EXPLAIN (ANALYZE, BUFFERS)` on the fixture. Unlike plain `EXPLAIN`, this runs the statement. Use care with a heavy report: measuring the query still puts the query’s workload on the server.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT region,
       COUNT(*) AS paid_orders,
       COUNT(amount_cents) AS priced_orders,
       SUM(amount_cents) AS known_total_cents
FROM orders
WHERE order_day = DATE '2026-11-30'
  AND status = 'PAID'
GROUP BY region
HAVING COUNT(*) >= 2
ORDER BY region;
```

Read the tree from the scan toward the result. Find the date and status conditions at the scan, then look for an aggregate node and its group key. The aggregate’s filter is the `HAVING` condition. Compare the rows reaching the aggregate with the rows it emits: for this fixture, five orders qualify and one report row survives. The exact node names and sort placement depend on the chosen plan. For larger data sets, inspect actual versus estimated rows and look for reported sort disk use, hash batches, or temporary buffer activity.

**Key points**
- Logical SQL order explains the result; the execution plan explains how PostgreSQL gets it.
- Hash aggregation tracks state by key; ordered aggregation completes groups as keys change.
- A small result can require a large scan, sort, or hash table.
- `EXPLAIN (ANALYZE, BUFFERS)` executes the query and reports what the plan actually did.

## Protect the Totals in Production

One common way to ship a wrong total is to join orders to their line items before summing the order amount. A **one-to-many join** pairs an order with each matching item. If an order has two items, its order amount appears twice in the joined rows. The aggregate is adding exactly what it received; the mistake was changing the input grain.

```sql
CREATE TABLE order_items (
    order_id bigint NOT NULL REFERENCES orders (order_id),
    line_no integer NOT NULL,
    PRIMARY KEY (order_id, line_no)
);

INSERT INTO order_items (order_id, line_no)
VALUES (101, 1), (101, 2), (102, 1);

SELECT orders.region, SUM(orders.amount_cents) AS known_total_cents
FROM orders
JOIN order_items ON order_items.order_id = orders.order_id  -- Repeats order 101.
WHERE orders.order_day = DATE '2026-11-30'
  AND orders.status = 'PAID'
GROUP BY orders.region;
```

North becomes `3200` instead of `2000`: the query adds `1200` twice and `800` once. The join also removes paid orders with no matching items. Both changes matter even if the report shows only one row per region.

If the business rule is “include only orders with at least one item,” use `EXISTS` to ask whether each order has a match without returning item rows. If item presence is not part of the requirement, omit the item table entirely.

```sql
SELECT orders.region, SUM(orders.amount_cents) AS known_total_cents
FROM orders
WHERE orders.order_day = DATE '2026-11-30'
  AND orders.status = 'PAID'
  AND EXISTS (  -- Tests item presence without repeating the order.
      SELECT 1
      FROM order_items
      WHERE order_items.order_id = orders.order_id
  )
GROUP BY orders.region;
```

```mermaid
flowchart LR
    Order["Order 101: 1200 cents"]
    Join["JOIN: two matching rows"]
    Exists["EXISTS: one qualifying order"]
    Twice["Contribution: 2400 cents"]
    Once["Contribution: 1200 cents"]
    Order --> Join
    Order --> Exists
    Join --> Twice
    Exists --> Once
```
1. `Order 101: 1200 cents` is one row at order grain.
2. The `JOIN: two matching rows` path pairs the order with both line items. The `EXISTS: one qualifying order` path tests for any match and preserves the order row.
3. `JOIN: two matching rows` feeds two copies of the amount to `Contribution: 2400 cents`.
4. `EXISTS: one qualifying order` feeds the amount once to `Contribution: 1200 cents`.

`SUM(DISTINCT amount_cents)` is not a repair. `DISTINCT` inside that aggregate removes repeated *values*, not repeated orders. If two different orders both cost `1200`, the correct sum includes both. Preserve or restore the intended grain before calculating the total.

A quieter error is to turn unknown amounts into zero before calculating an average. `AVG(amount_cents)` divides the sum of known amounts by the count of known amounts. For North, that’s `2000 / 2`, or `1000` cents. Substituting a zero for the missing amount changes the denominator to three.

```sql
SELECT AVG(COALESCE(amount_cents, 0)) AS average_with_missing_as_zero, -- Wrong for known amounts.
       AVG(amount_cents) AS average_known_cents                     -- Right: missing stays missing.
FROM orders
WHERE order_day = DATE '2026-11-30'
  AND status = 'PAID'
  AND region = 'North';
```

`COALESCE` returns its first non-`NULL` argument. It can be an intentional output policy, but decide where it belongs. `COALESCE(SUM(amount_cents), 0)` turns an unknown sum into zero **after** aggregation. It still does not create a group for a region with no input rows. If the report must list every configured region, start with the relation that lists regions and join the summaries to it. Decide explicitly which absent measures to display as zero.

Under load, watch rows read, group count, and concurrent executions. A daily report can become expensive when a client requests a year or when a dashboard refreshes it from many sessions at once. Bound the report’s date range to the business need, then measure a representative run. If the same expensive summary keeps running and the business can accept stale numbers, consider storing refreshed summaries. That trades repeated reads for refresh work and an explicit freshness policy. `LIMIT 10` on a report ordered by total does not generally avoid calculating the other groups: PostgreSQL needs their totals to know which ten are largest.

**Key points**
- Check the grain after a join, not just the number of rows in the final report.
- `EXISTS` tests for a match without multiplying the left-hand rows.
- Keep unknown values out of arithmetic unless the business explicitly defines them as zero.
- Measure the work at production data sizes and concurrency, not just the response size.

## What Grouping and Aggregation Is NOT

Three SQL requests can look alike in a dashboard ticket but require different result grains. Decide whether you need unique labels, a summary for each label, or a subtotal attached to every original row.

```mermaid
flowchart TD
    Need["What should the result contain?"]
    Labels["Unique labels: DISTINCT"]
    Summary["One summary per region: GROUP BY"]
    Detail["Every order with a subtotal: window"]
    Need --> Labels
    Need --> Summary
    Need --> Detail
```
1. `What should the result contain?` asks what a consumer needs one result row to represent.
2. `Unique labels: DISTINCT` keeps one copy of each selected label, without calculating a total.
3. `One summary per region: GROUP BY` collapses each region’s eligible input rows into a report row with measures.
4. `Every order with a subtotal: window` keeps the original order grain and adds a value calculated from related rows.

### Not Just Removing Duplicates

If the dashboard needs a list of regions with paid orders on the day, `DISTINCT` expresses the intent directly. It removes duplicate rows of selected values. A `GROUP BY region` without aggregates could produce the same list here, but it does not make the request for uniqueness clearer.

```sql
SELECT DISTINCT region
FROM orders
WHERE order_day = DATE '2026-11-30'
  AND status = 'PAID'
ORDER BY region;
```

Adding `amount_cents` to the `SELECT DISTINCT` list would make uniqueness apply to the pair of values. North could then appear more than once. That is a different result from one count or total per region.

### Not a Way to Pick a Representative Order

This query asks for one row per region but also asks for a specific `order_id`. PostgreSQL rejects it because the region does not determine an order ID. North has multiple orders, and the query gives no rule for choosing one.

```sql
SELECT region, order_id, SUM(amount_cents)  -- Wrong: which order ID?
FROM orders
GROUP BY region;
```

If the report truly needs the lowest ID, say that with `MIN(order_id)`. The ID then describes one statistic about the group. It does not imply that the summed amount belongs to that order, and the lowest ID is not necessarily the earliest order.

```sql
SELECT region,
       MIN(order_id) AS lowest_order_id,  -- Explicit rule, not an arbitrary row.
       SUM(amount_cents) AS known_total_cents
FROM orders
GROUP BY region;
```

### Not a Way to Keep Every Detail Row

When an analyst needs every order with its region’s subtotal alongside it, a **window function** calculates across related rows without collapsing them. The window in this query is the set of eligible orders sharing the current row’s region.

```sql
SELECT order_id,
       region,
       amount_cents,
       SUM(amount_cents) OVER (PARTITION BY region) AS region_known_total_cents
FROM orders
WHERE order_day = DATE '2026-11-30'
  AND status = 'PAID'
ORDER BY region, order_id;
```

The three North orders each display the same `2000` subtotal, including order `103` with its missing amount. That repetition is useful in a detail view. It is not a column to sum again in Java: summing the displayed North subtotals would count the same money three times.

**Key points**
- Use `DISTINCT` when the requirement is unique selected values, not a summary.
- A grouped query needs a rule for every selected value it returns.
- Use a window function when the consumer needs both detail rows and a shared calculation.

## Putting It All Together

The Java boundary should preserve the distinctions the SQL made. Give the report a date and a minimum paid-order count. Map PostgreSQL’s `COUNT` and `SUM(integer)` results from `bigint` to Java `long` or `Long`. Use primitive `long` for the counts because they cannot be `NULL`; use boxed `Long` for the sum because it can. If you use `ResultSet.getLong` for a nullable column, JDBC returns zero for SQL `NULL` unless you also check `wasNull()`. The typed `getObject` call makes the intended mapping explicit.

```mermaid
flowchart LR
    Caller["Dashboard service"]
    Repo["RegionalSalesRepository"]
    DB["PostgreSQL grouped query"]
    JDBC["JDBC result rows"]
    Report["RegionalSales values"]
    Caller -->|"Date and threshold"| Repo
    Repo -->|"Bound parameters"| DB
    DB -->|"One row per surviving region"| JDBC
    JDBC -->|"Preserve nullable sum"| Report
    Report -->|"Report list"| Caller
```
1. `Dashboard service` gives `RegionalSalesRepository` a business date and the minimum number of paid orders a region needs to appear.
2. `RegionalSalesRepository` sends the statement to `PostgreSQL grouped query` with the date and threshold as bound parameters.
3. `PostgreSQL grouped query` reads eligible orders, makes region groups, and returns one row per surviving region as `JDBC result rows`.
4. The repository reads `JDBC result rows` into `RegionalSales values`, preserving a `NULL` sum as Java `null`.
5. The `RegionalSales values` go back to `Dashboard service` in a report list. Java does not regroup them or replace missing totals with zeros.

The repository accepts a `DataSource`, which supplies JDBC connections. Use an application-configured PostgreSQL data source at the call site. The query owns the grain, the count threshold, and the ordering. The repository binds inputs and maps results. Save the following public type in `RegionalSalesRepository.java` if you want to run it with the fixture.

```java
package com.example.sales;

import java.sql.SQLException;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import javax.sql.DataSource;

public final class RegionalSalesRepository {
    private static final String REPORT_SQL = """
            SELECT region,
                   COUNT(*) AS paid_orders,
                   COUNT(amount_cents) AS priced_orders,
                   SUM(amount_cents) AS known_total_cents
            FROM orders
            WHERE order_day = ?
              AND status = 'PAID'
            GROUP BY region
            HAVING COUNT(*) >= ?
            ORDER BY region
            """;

    private final DataSource dataSource;

    public RegionalSalesRepository(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource);
    }

    public List<RegionalSales> findPaidSales(
            LocalDate orderDay, long minimumPaidOrders) throws SQLException {
        Objects.requireNonNull(orderDay);
        if (minimumPaidOrders < 1) {
            throw new IllegalArgumentException("minimumPaidOrders must be positive");
        }

        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(REPORT_SQL)) {
            statement.setObject(1, orderDay);
            statement.setLong(2, minimumPaidOrders);

            try (var rows = statement.executeQuery()) {
                var sales = new ArrayList<RegionalSales>();
                while (rows.next()) {
                    sales.add(new RegionalSales(
                            rows.getString("region"),
                            rows.getLong("paid_orders"),
                            rows.getLong("priced_orders"),
                            rows.getObject("known_total_cents", Long.class)));
                }
                return List.copyOf(sales);
            }
        }
    }

    public record RegionalSales(
            String region, long paidOrders, long pricedOrders, Long knownTotalCents) {
    }
}
```

`javax.sql.DataSource` is part of Java SE’s JDBC API, not a legacy Jakarta EE package. The repository relies on a PostgreSQL JDBC driver at runtime. The two placeholders separate data values from the SQL text. Try-with-resources closes the result set, the statement, and the connection in that order, including when mapping fails.

With `LocalDate.of(2026, 11, 30)` and a threshold of `1`, expect North, South, and West. North has two recorded amounts across three paid orders. South has a total of `0L`; West has a Java `null` total. With a threshold of `2`, expect North only. With a date absent from the fixture, expect an empty list. A grouped query cannot invent a region for an empty input. By contrast, an aggregate query **without** `GROUP BY` can still return one summary row over empty input: its `COUNT(*)` is zero and its `SUM` is `NULL`.

That is the contract to keep when the report changes. If a number seems wrong, work backward: check the output grain, check for rows multiplied by a join, check which rows each aggregate sees, and only then check the Java mapping. A query can be fast, syntactically valid, and still answer the wrong business question.

**Key points**
- Bind report values in Java and let SQL calculate the report at the intended grain.
- Use count comparisons to show incomplete totals without disguising missing amounts as zeros.
- Verify no-input, all-unknown, and known-zero cases separately.
- Tune the execution plan after confirming that the query returns the right numbers.
