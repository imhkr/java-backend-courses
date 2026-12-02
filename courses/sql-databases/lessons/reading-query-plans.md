# Reading Query Plans

The Java endpoint that lists Northstar’s open orders starts timing out on Monday morning. It still returns at most 50 orders, and the same request for a small customer finishes quickly. The first guess is that PostgreSQL needs another index.

You run the endpoint’s SQL with the Northstar customer ID. The database returns 50 orders, but it reads far more than 50 rows to find them. The response size tells you how much data left the database, not how much work the database did.

Instead of adding an index on a guess, you compare what PostgreSQL expected to read with what it actually read. You find two separate problems: the database underestimates how many of Northstar’s orders are open, and its chosen index does not deliver those orders in the requested order.

You give PostgreSQL better information about Northstar’s orders and test an index that can produce the newest matches first. Then you run the same comparison for the small customer and check both from Java. The fix has to work for the endpoint, not just for one query pasted into a console.

**A query plan is PostgreSQL’s tree of operations for executing a SQL statement, with estimates of the work it expects and, when you ask it to run the statement, measurements of the work it did.**

## Read the Tree Before Reading the Times

An operation in a plan is called a *node*. A scan node reads rows from a table or through an index. A sort node arranges the rows it receives. A limit node stops asking for rows once it has enough. Rather than read these as three independent log messages, ask what each parent needs from its child before it can return anything.

Consider a possible plan for Northstar before the fix. The table has an index on `customer_id` but no index that can find this customer’s open orders in newest-first order. The arrows below show the direction rows travel, not the direction in which the operations are called.

```mermaid
flowchart BT
    Scan["Customer index scan"] --> Sort["Newest-first sort"]
    Sort --> Limit["Limit 50"]
```

1. **Customer index scan** uses the customer ID to find matching table rows. In this plan the scan also rejects rows that are not open. It passes only qualifying rows to **Newest-first sort**.
2. **Newest-first sort** consumes all qualifying rows from **Customer index scan** before it can say which 50 are newest. PostgreSQL can use a bounded sort that retains only the best candidates, but it still has to inspect all the input.
3. **Limit 50** requests rows from **Newest-first sort** and stops after receiving 50 or exhausting the input. That caps the result, not the work the sort already requested.

PostgreSQL’s `EXPLAIN` reports the plan without running the query’s operations. Each node has a startup cost, a total cost, an estimated row count, and an estimated row width. Startup cost estimates the work before the first row can be returned. Total cost estimates the work to return all rows from that node. These costs are in planner units, not milliseconds. Row width is the estimated average size in bytes of a row emitted by the node, not the table’s row size on disk.

The distinction matters for `LIMIT`. A sort that must inspect every candidate can be expensive before the first row. An index that already produces the requested order can start returning rows quickly. A child’s displayed total cost and row estimate still describe that child running to completion; the planner can account for the fact that the parent expects to consume only part of it.

Start with the access and filtering conditions. `Index Cond` tells you which conditions the scan can apply using the index. `Filter` tells you which conditions are tested on rows the node obtains. A filter can save work for the parent without saving the scan from visiting candidates. If PostgreSQL shows a `Recheck Cond` on a bitmap heap scan, it identifies the condition that can be tested again against table rows; it does not mean every candidate required an index recheck. A bitmap heap scan first collects candidate locations, then visits table pages, rather than delivering rows in index order.

**Key points**
- Read the tree to see what each node needs from its children.
- A small `LIMIT` saves little work if a sort must consume all candidates first.
- Planner costs are not times, and estimated rows are rows emitted, not rows inspected.

## Measure the Query Java Actually Sends

Use the following fixture in a disposable PostgreSQL database. Here *skew* means some values are much more common than others, and *correlation* means knowing one value changes what you should expect for another. Customer `42`, Northstar, owns 60,000 orders, 54,000 of them open. Customer `7` owns 1,000 orders, only 20 of them open. The rest belong to one-time customers whose orders are closed. The common and rare cases use the same SQL but can demand very different work.

```sql
CREATE TABLE purchase_orders (
    order_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_id bigint NOT NULL,
    status text NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
    created_at timestamptz NOT NULL
);

INSERT INTO purchase_orders (customer_id, status, created_at)
SELECT CASE
           WHEN series.number <= 60000 THEN 42
           WHEN series.number <= 61000 THEN 7
           ELSE 1000 + series.number
       END,
       CASE
           WHEN series.number <= 54000 THEN 'OPEN'
           WHEN series.number BETWEEN 60001 AND 60020 THEN 'OPEN'
           ELSE 'CLOSED'
       END,
       TIMESTAMPTZ '2026-01-01 00:00:00+00'
           + series.number * INTERVAL '1 second'
FROM generate_series(1, 500000) AS series(number);

CREATE INDEX purchase_orders_customer_idx
    ON purchase_orders (customer_id);

ANALYZE purchase_orders;
```

`ANALYZE purchase_orders` collects statistics about the table’s data. Do that after loading the fixture so you are comparing plans based on the data you inserted, not on statistics from an empty table. This standalone command is different from the `ANALYZE` option of `EXPLAIN`, which executes a statement and instruments its operations.

Keep the SQL and the parameter types close to what the application sends. This repository uses Spring’s `JdbcClient`, which binds named parameters to a JDBC prepared statement. It returns a list of order IDs and creation times, with a unique order ID to break timestamp ties. Without the tie breaker, the database could choose any order among rows with identical timestamps.

```java
package com.example.orders;

import java.time.OffsetDateTime;
import java.util.List;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderQueries {
    private final JdbcClient jdbc;

    public OrderQueries(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public List<OrderSummary> newestByStatus(long customerId, String status) {
        return jdbc.sql("""
                SELECT order_id, created_at
                FROM purchase_orders
                WHERE customer_id = :customerId AND status = :status
                ORDER BY created_at DESC, order_id DESC
                LIMIT 50
                """)
                .param("customerId", customerId)
                .param("status", status)
                .query((row, rowNumber) -> new OrderSummary(
                        row.getLong("order_id"),
                        row.getObject("created_at", OffsetDateTime.class)))
                .list();
    }

    public record OrderSummary(long orderId, OffsetDateTime createdAt) {}
}
```

```mermaid
flowchart LR
    App["OrderQueries"] --> Bind["Typed parameter values"]
    Bind --> Plan["PostgreSQL execution plan"]
    Plan --> Rows["Up to 50 order summaries"]
```

1. **OrderQueries** defines the filters, the result order, and the limit. Those are the requirements the plan must satisfy.
2. **Typed parameter values** supply a numeric customer ID and a text status without changing the SQL’s structure. Record the values and types when reproducing an incident.
3. **PostgreSQL execution plan** chooses how to get to matching rows and whether to sort them. A different customer, session setting, or cached plan can change that choice.
4. **Up to 50 order summaries** is the result Java maps. This count does not reveal the work performed to produce it.

For the first pass, use plain `EXPLAIN`. The second statement adds actual row counts and buffer counters. A buffer is a slot holding a database page; the counters tell you about page accesses. `TIMING OFF` avoids reading the clock at each instrumented node, reducing measurement overhead while retaining the overall execution time.

```sql
EXPLAIN
SELECT order_id, created_at
FROM purchase_orders
WHERE customer_id = 42 AND status = 'OPEN'
ORDER BY created_at DESC, order_id DESC
LIMIT 50;

EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT order_id, created_at
FROM purchase_orders
WHERE customer_id = 42 AND status = 'OPEN'
ORDER BY created_at DESC, order_id DESC
LIMIT 50;
```

Repeat both statements with customer `7`. Compare the scan node, not just the top-level `Limit`. If the scan ran to completion, compare its estimated rows with its actual rows to see whether PostgreSQL expected the right number of open orders. For Northstar the fixture contains 54,000 matches; do not expect to see 54,000 emitted by a scan that stops early. Also note each run’s buffer counts, whether a sort appears, and whether the plan had to inspect rows that it later rejected. Those observations make the next experiment explainable.

**Key points**
- Capture the exact SQL shape, parameter types, and representative values.
- Use plain `EXPLAIN` for estimates and `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` for measured work.
- Compare a large and a small case before changing the index or query.

## Under the Hood

For a fresh, uncached planning case, PostgreSQL goes from SQL text to a tree representing what the statement means, then builds candidate ways to execute it. A *path* is one candidate for producing rows, carrying information such as cost and whether the rows come out in a useful order. The planner compares paths and turns the chosen one into an executable plan. `EXPLAIN` prints that plan; with `ANALYZE`, it also initializes and drives the executor to measure it.

```mermaid
sequenceDiagram
    participant Client as SQL client
    participant Parse as Parse and rewrite
    participant Plan as Planner
    participant Exec as Executor
    participant Scan as Scan state
    Client->>Parse: Submit EXPLAIN ANALYZE
    Parse->>Plan: Pass rewritten query
    Plan-->>Exec: Chosen plan tree
    Exec->>Scan: Request next row
    Scan-->>Exec: Return row or exhaustion
    Exec-->>Client: Report measured plan
```

1. **SQL client** submits `EXPLAIN ANALYZE`. PostgreSQL analyzes and rewrites the enclosed query, resolving names and types and applying rewrite rules where relevant.
2. **Parse and rewrite** supplies the resulting query to **Planner**, which uses table information, statistics, and available indexes to evaluate candidate paths.
3. **Planner** produces the chosen plan tree. The `EXPLAIN` command uses **Executor** to initialize runtime state for that tree because `ANALYZE` was requested.
4. **Executor** asks for rows at the root. That request travels through parent nodes until **Scan state** is asked for a row. In the example, the parent can ask repeatedly because a sort needs all candidates.
5. **Scan state** returns a row or signals exhaustion. Its parents process the rows, counters accumulate, and the root eventually reaches 50 rows or runs out.
6. **Executor** finishes and supplies its measurements to `EXPLAIN`, which formats the measured plan for **SQL client** instead of returning the query’s normal result rows.

### What the Planner Knows

The planner gathers row-count and page estimates and uses column statistics to predict *selectivity*: the fraction of rows expected to pass a condition. PostgreSQL exposes summaries of column statistics through `pg_stats`. Among them are common values and their approximate frequencies, as well as histogram bounds for other values where applicable. These are summaries collected by `ANALYZE`, not a fresh count performed every time Java executes a query.

The two predicates in this lesson are a trap for a model based on separate columns. Across the fixture, about 12% of rows belong to Northstar and about 11% of rows are open. Treating those conditions as independent would suggest roughly 6,500 matches in 500,000 rows. The true count is 54,000. That arithmetic illustrates the gap; it is not a prediction of the exact number PostgreSQL will print, because statistics are sampled and the planner can have additional information.

An underestimated row count changes the apparent cost of downstream work. Sorting 6,500 rows looks cheaper than sorting 54,000. In a join, a wrong estimate can change which input PostgreSQL chooses to read first or how it combines the inputs. Fix the first consequential estimate error before assuming that the last expensive-looking operation is the root cause.

Paths also describe ordering. For this query, a B-tree index with equality on the first two keys and the requested ordering on the next two gives the planner a path that can avoid sorting. That path is valuable because the limit can stop it early, not simply because an index appears in the plan.

### What the Executor Measures

PostgreSQL initializes a runtime state tree from the chosen plan when it starts execution. A client connection normally has a server process that executes the query; parallel plans can additionally use worker processes. The Java request thread waits for JDBC, but it is not the thread reading database pages. The executor’s node states track such things as scan position, sort state, and instrumentation counters. In the original plan, the sort consumes its scan before returning the first sorted result. In the ordered-index plan, the limit can keep requesting one row at a time until it is satisfied.

In `EXPLAIN ANALYZE`, `actual rows` is the average number of rows emitted per execution of the node, rounded for display, and `loops` is the number of executions. A nested loop join, which requests work from its inner input for each row of its outer input, makes this easy to misread. If an inner scan reports `actual rows=3 loops=2000`, it returned roughly 6,000 rows across all those executions. Compare estimated rows with the per-loop actual figure; multiply by loops to understand the total work. If a node was never executed, there is no actual row count to compare with its estimate.

When node timing is enabled, the `actual time` pair is the average time to first row and to completion for an execution of that node, in milliseconds. Parent measurements include time spent in child calls. Do not add every node’s time to get query latency. Likewise, buffer counters on a parent already include accesses by its children. A shared hit means the page was already in PostgreSQL’s shared buffers. A shared read means it had to be brought into those buffers, but the operating system could still have supplied it from its own cache. Neither number is a count of distinct pages.

### See It Yourself

Run these statements in the same disposable session used for the fixture. Inspect the two statistics rows, then reenable per-node timing for one trace so you can read the first-row and completion times. Look for the sort and any `Rows Removed by Filter` on a scan. Write down the scan’s estimated rows, actual rows and loops before looking for the longest elapsed time.

```sql
SELECT attname, n_distinct, most_common_vals, most_common_freqs
FROM pg_stats
WHERE schemaname = current_schema()
  AND tablename = 'purchase_orders'
  AND attname IN ('customer_id', 'status')
ORDER BY attname;

EXPLAIN (ANALYZE, BUFFERS)
SELECT order_id, created_at
FROM purchase_orders
WHERE customer_id = 42 AND status = 'OPEN'
ORDER BY created_at DESC, order_id DESC
LIMIT 50;
```

**Key points**
- Statistics describe the data; paths describe alternative ways to get the result.
- Compare estimated and actual rows per execution, then use `loops` to judge repeated work.
- Do not add times or buffer counts across parent and child nodes.

## Fix the Cause, Then Test Under Load

Divide the work into two experiments. First, improve the estimates without changing the available access paths. Then add a path that meets both the filter and the order. Keeping the changes separate tells you whether you corrected a bad decision or gave PostgreSQL a better option than it had before.

```mermaid
flowchart TD
    Compare["Compare estimate and work"] --> Estimate["Large estimate error"]
    Compare --> Access["Accurate estimate but heavy work"]
    Estimate --> Stats["Measure with joint statistics"]
    Access --> Index["Test an ordered access path"]
    Stats --> Retest["Retest both customers"]
    Index --> Retest
```

1. **Compare estimate and work** starts with the earliest consequential row-count comparison and the operations that dominate the work.
2. **Large estimate error** suggests that the planner misunderstands the data. **Measure with joint statistics** tests whether information about common combinations improves the estimate.
3. **Accurate estimate but heavy work** means the database can still be doing expensive work it predicted correctly. **Test an ordered access path** checks whether the same result can be produced with less scanning and no separate sort.
4. Both experiments lead to **Retest both customers**. Northstar tests the expensive case; customer `7` helps you see whether the change also behaves well for a small input.

### Separate Better Estimates from Less Work

Extended statistics are statistics about multiple columns together. A multicolumn most-common-values statistic lets PostgreSQL record frequent combinations such as customer `42` and status `OPEN`. After creating the statistics object, run `ANALYZE` to populate it, then rerun the measurement before adding an index. A better estimate may change the plan, but statistics alone cannot make the original customer-only index return rows in the required order.

```sql
CREATE STATISTICS purchase_orders_customer_status_mcv (mcv)
    ON customer_id, status
    FROM purchase_orders;

ANALYZE purchase_orders;

EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
SELECT order_id, created_at
FROM purchase_orders
WHERE customer_id = 42 AND status = 'OPEN'
ORDER BY created_at DESC, order_id DESC
LIMIT 50;
```

A tempting fix is to index the remaining filter column by itself. Depending on the costs, PostgreSQL could combine it with the customer index using bitmaps, but a bitmap scan would not provide the requested order. An index on status alone might be useful for other queries; it does not give this query an ordered stream of matches.

```sql
-- Wrong target: this does not provide newest-first rows for one customer.
CREATE INDEX purchase_orders_status_trial_idx ON purchase_orders (status);

-- Remove the trial index before comparing the ordered path.
DROP INDEX purchase_orders_status_trial_idx;

-- Both equality filters come before the keys needed for the order.
CREATE INDEX purchase_orders_customer_status_newest_idx
    ON purchase_orders (customer_id, status, created_at DESC, order_id DESC);
```

Rerun the measured query for both customers. If PostgreSQL chooses the composite index to supply the order, look for both equality predicates in `Index Cond` and no separate `Sort`. Northstar’s matching index range has enough rows for the limit to stop early, while customer `7` exhausts its range after 20 matches. An index-only scan is possible here because the index contains every required column. It can still fetch table rows to check visibility when pages are not marked all-visible; if that node appears, read `Heap Fetches` rather than assuming the table was never visited.

This index is not free. It occupies storage and takes work to maintain as orders are inserted or change status. Running a plain index build on a busy production table can block writes. PostgreSQL also supports `CREATE INDEX CONCURRENTLY`, which permits ordinary writes during the build but requires more work and cannot run inside a transaction block. Test the build as a deployment operation, not just the query as a read operation. Keep the original customer index until you have checked the other queries that use it.

### Check Parameter-Sensitive Plans

A prepared statement can use a *custom plan*, made with the current parameter values, or a *generic plan*, reusable without knowing those values. The first can account for a customer like Northstar; the second avoids replanning but cannot make the same value-specific estimates. A literal query in a SQL client may match your custom case and miss the generic plan encountered by a long-lived application connection.

Use `PREPARE` and compare the two modes explicitly in a test session. The local setting lasts only until the transaction ends. Run the comparison before and after the index change. This isolates the planning distinction; it does not establish when your JDBC driver uses server-side preparation or which plans the application actually sees.

```sql
PREPARE recent_orders (bigint, text) AS
SELECT order_id, created_at
FROM purchase_orders
WHERE customer_id = $1 AND status = $2
ORDER BY created_at DESC, order_id DESC
LIMIT 50;

BEGIN;
SET LOCAL plan_cache_mode = force_custom_plan;
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
    EXECUTE recent_orders(42, 'OPEN');
ROLLBACK;

BEGIN;
SET LOCAL plan_cache_mode = force_generic_plan;
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
    EXECUTE recent_orders(42, 'OPEN');
ROLLBACK;

DEALLOCATE recent_orders;
```

Do not force one mode globally because a single query looked better in a test. Replanning costs CPU; a reusable plan that ignores skew can cost far more in reads. Test through Java with the same connection and driver settings, realistic concurrency, and a mix of parameter values. Watch for sorts that spill to temporary files: a spill trades memory for I/O, but increasing `work_mem` globally can make memory pressure worse because it applies to individual operations, not as one shared cap for the whole server. Multiple operations, sessions, and parallel workers can use it at the same time.

**Key points**
- Better statistics repair an estimate; a better access path can remove work.
- Test custom and generic plans before trusting a literal-only reproduction.
- Weigh read savings against index maintenance, deployment cost, and behavior under concurrency.

## What Reading Query Plans Is NOT

```mermaid
flowchart TD
    Question["Question to answer"] --> Estimate["What might PostgreSQL do"]
    Question --> Work["What did this execution do"]
    Question --> Latency["Why did the request wait"]
```

1. **Question to answer** decides what evidence you need. A single plan does not answer every performance question.
2. **What might PostgreSQL do** calls for plain `EXPLAIN`, which shows the chosen operations and their estimates without running them.
3. **What did this execution do** calls for `EXPLAIN ANALYZE`, which runs the operations and adds observations for that execution.
4. **Why did the request wait** calls for evidence across the application and database. The plan may explain database work, but it cannot measure everything on the request path.

### Not a Safe Preview of a Write

The following statement would update rows. Do not run it as a preview.

```sql
-- Wrong for a preview: ANALYZE executes the update.
EXPLAIN (ANALYZE, BUFFERS)
UPDATE purchase_orders SET status = 'CLOSED'
WHERE customer_id = 42 AND status = 'OPEN';
```

Use plain `EXPLAIN` to inspect the proposed write plan without executing the update. To measure a write, prefer a disposable database. A test transaction followed by `ROLLBACK` can undo transactional changes, but it does not prevent the work from happening. While it runs, the statement can acquire locks, generate write-ahead log records that record database changes for recovery, and invoke triggers. Rollback also does not undo effects such as sequence advancement or external actions taken by trigger code.

```sql
-- Right for a preview: estimate the update without executing it.
EXPLAIN
UPDATE purchase_orders SET status = 'CLOSED'
WHERE customer_id = 42 AND status = 'OPEN';
```

### Not a Verdict on Scan Types

A sequential scan reads table pages in physical order rather than locating each match through an index. It can be the cheapest way to read a large fraction of a table. An index scan that visits many scattered table pages can cost more. Conversely, the ordered index in this lesson is useful because it finds a narrow range and can stop after 50 matches. Judge a scan by the data it has to touch and the order it delivers, not by whether its name contains `Index`.

### Not an End-to-End Latency Trace

A measured plan is one execution in one session. It can reflect waits that occurred while the database was executing, but it does not tell you how long Java waited for a pooled connection, how long the normal result took to reach the client, or how long the application spent mapping and serializing it. `EXPLAIN ANALYZE` returns a plan, not the normal result stream. If the plan is cheap but requests are slow, check production wait events and measure each application boundary before changing SQL.

**Key points**
- Plain `EXPLAIN` previews operations; `EXPLAIN ANALYZE` executes them.
- No scan type is inherently good or bad.
- Use plans to explain database work and application measurements to explain request latency.

## Putting It All Together

Your investigation should be reproducible by the engineer on call next week. Record the statement and parameter types, two representative parameter sets, and the state of the schema and statistics when you measured. Keep the before-and-after plans in a machine-readable format if you want to compare them later. This makes it possible to distinguish a change to the plan from a change to the workload.

```mermaid
flowchart LR
    Capture["Capture query and values"] --> Locate["Locate excess work"]
    Locate --> Change["Change one cause"]
    Change --> Verify["Verify both cases"]
    Verify --> Watch["Watch production behavior"]
```

1. **Capture query and values** starts at the Java call. For this lesson, capture the query for open orders and test both customer `42` and customer `7`.
2. **Locate excess work** identifies how many rows the scan produces, what it filters, and whether a sort has to consume those rows before the limit can return anything.
3. **Change one cause** uses joint statistics to test the estimate and the composite index to test the access path. Repeating the measurement between changes lets you attribute the result.
4. **Verify both cases** checks result correctness and the amount of work, including the generic plan where relevant. From Java, also compare request latency with a realistic mix of customers.
5. **Watch production behavior** checks whether the read improvement holds as the distribution changes and whether writes or other endpoints pay an unacceptable cost.

The following command captures Northstar’s measured plan as JSON on the client. `ORDERS_TEST_DSN` is a connection string for your disposable database. The `psql` flags skip local startup configuration and remove normal display formatting, leaving the plan in the redirected file.

```bash
psql "$ORDERS_TEST_DSN" -X -qAt -v ON_ERROR_STOP=1 \
  -c "
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
SELECT order_id, created_at
FROM purchase_orders
WHERE customer_id = 42 AND status = 'OPEN'
ORDER BY created_at DESC, order_id DESC
LIMIT 50;
" > northstar-plan.json
```

The Northstar fix is successful if the endpoint still returns the same newest 50 orders and the database no longer scans and sorts the full set of open orders for that customer. Customer `7` should still return its 20 matches in the same order. Confirm the savings with actual row counts and buffers, then use application measurements under representative load to decide whether the index is worth keeping. You are testing whether the database does less work for the same result, not whether it keeps drawing the same tree forever.

**Key points**
- Preserve inputs, plans, and workload conditions so comparisons can be repeated.
- Verify result correctness and reduced database work before comparing endpoint latency.
- Keep an index when its measured read benefit justifies its write and storage cost.
