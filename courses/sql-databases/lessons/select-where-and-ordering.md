# SELECT, WHERE and Ordering

At 9 a.m., Maya opens the order dashboard and sees yesterday’s shipments mixed in with work that still needs attention. The page shows every field on every order. To find the five orders she can work on next, she scrolls past customer emails and shipment details she never looks at.

The Java service is doing much the same thing. It asks PostgreSQL for every order, brings the results into Java, drops the shipped orders, sorts what remains, and keeps five. It works with eight sample orders. With a busy warehouse, each dashboard refresh repeats that work and moves data the page will never display.

The team changes the request to the database: return the order number, status, and creation time for paid orders from June 1 onward. Put the newest first. If two orders have the same creation time, put the higher order number first. Stop after five.

Maya still sees five orders, but now every row earns its place. The Java service reads only the requested fields, and orders with the same creation time no longer trade places just because PostgreSQL found them in a different order.

**A `SELECT` query asks a database to return specific columns, optionally restrict the rows with `WHERE`, and arrange the result with `ORDER BY`.**

## From a Screen to a Query

A table stores data in named columns. Each row represents one record. In `customer_order`, one row represents one order, and `id` uniquely identifies it. The dashboard does not need every column of that row. It needs enough information to identify the order and explain why it is on the screen.

Turn the screen into four questions: Which table has the records? Which rows qualify? Which values should each result row contain? In what order should those rows appear, and how many should the database return?

```mermaid
flowchart TD
    A["FROM: customer_order"] --> B["WHERE: paid and created at or after the cutoff"]
    B --> C["SELECT: three columns"]
    C --> D["ORDER BY: newest first, then highest id"]
    D --> E["LIMIT: up to five rows"]
```
1. `FROM: customer_order` identifies the table that supplies the rows.
2. `WHERE: paid and created at or after the cutoff` keeps only rows with `PAID` status and a creation time at or after midnight UTC on June 1.
3. `SELECT: three columns` defines the shape of each result row: order number, status, and creation time.
4. `ORDER BY: newest first, then highest id` puts later creation times first and uses the order number to resolve ties.
5. `LIMIT: up to five rows` takes the first five in that order, or all qualifying rows if there are fewer than five.

This is a way to reason about the result, not a promise about the order in which PostgreSQL physically performs the work. SQL is *declarative*: you describe the result, and PostgreSQL chooses how to produce it. You write `SELECT` first even though it is often easier to start reading at `FROM`.

To try the examples, run the following in a disposable PostgreSQL database. `bigint` stores whole numbers, `text` stores character data, and `timestamptz` stores an instant in time. The `+00` in each timestamp literal makes the input’s UTC offset explicit. `NOT NULL` rules out missing values in these columns. The nullable `shipped_at` column records a shipment time when one is known.

```sql
CREATE TABLE customer_order (
    id bigint PRIMARY KEY,
    customer_email text NOT NULL,
    status text NOT NULL,
    created_at timestamptz NOT NULL,
    shipped_at timestamptz
);

INSERT INTO customer_order (id, customer_email, status, created_at, shipped_at)
VALUES
    (201, 'buyer-a@example.com', 'PAID',    '2026-06-01 08:00:00+00', NULL),
    (202, 'buyer-b@example.com', 'PAID',    '2026-06-01 09:00:00+00', NULL),
    (203, 'buyer-c@example.com', 'SHIPPED', '2026-06-01 10:00:00+00', '2026-06-02 07:00:00+00'),
    (204, 'buyer-d@example.com', 'PAID',    '2026-06-02 10:00:00+00', NULL),
    (205, 'buyer-e@example.com', 'PAID',    '2026-06-02 10:00:00+00', NULL),
    (206, 'buyer-f@example.com', 'PENDING', '2026-06-02 11:00:00+00', NULL),
    (207, 'buyer-g@example.com', 'PAID',    '2026-05-31 16:00:00+00', NULL),
    (208, 'buyer-h@example.com', 'PAID',    '2026-06-02 12:00:00+00', NULL);
```

Here is the dashboard query. A *predicate* is a condition that can evaluate to true, false, or unknown. `AND` requires both predicates here to be true. `DESC` means descending order: later dates and larger numbers come first. The second sort column applies only when the first sort column ties. If you omit the direction on a sort column, the default is `ASC`, or ascending.

```sql
SELECT id AS order_id, status, created_at
FROM customer_order
WHERE status = 'PAID'
  AND created_at >= TIMESTAMPTZ '2026-06-01 00:00:00+00' -- Include the cutoff.
ORDER BY created_at DESC, id DESC
LIMIT 5;
```

The result contains order IDs `208`, `205`, `204`, `202`, and `201`, in that order. Order `206` is newer than all but `208`, but its status is `PENDING`. Order `207` is paid but too old. Orders `204` and `205` have the same creation time, so the higher ID goes first. `AS order_id` gives the result column a label; it does not rename the table column.

**Key points**
- `FROM` identifies the source, `WHERE` decides which rows qualify, and `SELECT` defines which values come back.
- Each additional `ORDER BY` column is compared only when the earlier sort keys tie. Rows that tie on every key have no guaranteed relative order.
- `LIMIT` sets a maximum, not a promise that the database will find that many rows.

## Write the Query Your Code Needs

The dashboard needs a shortlist, not a copy of the table. The shortcut `SELECT *` asks for all columns from the table. It is useful when you are inspecting a small sample by hand. It is a poor contract for this endpoint: it includes `customer_email`, which the dashboard does not need, and it picks up new columns when the table changes.

```sql
-- Wrong for the dashboard: includes unused fields and has no row limit.
SELECT *
FROM customer_order
WHERE status = 'PAID';
```

This query also omits the cutoff and the ordering. Java could apply the cutoff, sort by both keys, and keep up to five rows, but PostgreSQL would still send the full result of this query. Keep the filtering, ordering, and limit in SQL. Let Java turn each result row into an object the dashboard can use.

Java Database Connectivity, or JDBC, is Java’s standard API for sending SQL to a database and reading results. A JDBC `DataSource` supplies a `Connection`. A `PreparedStatement` contains SQL with placeholders for values. Calling `setString`, `setObject`, or `setInt` supplies those values without treating them as SQL text. A `ResultSet` is the JDBC interface for moving through the returned rows and reading their columns.

```mermaid
flowchart LR
    A["Dashboard service"] --> B["OrderQueries"]
    B --> C["PreparedStatement"]
    C --> D["PostgreSQL"]
    D --> E["ResultSet"]
    E --> F["OrderSummary list"]
```
1. `Dashboard service` decides which status, cutoff, and maximum row count the screen needs.
2. `OrderQueries` holds the SQL and obtains a connection from the `DataSource` passed to its constructor.
3. `PreparedStatement` pairs the fixed query text with the requested values in placeholder order.
4. `PostgreSQL` evaluates the filters and returns the requested columns in the requested order.
5. `ResultSet` exposes those values by row and column label.
6. `OrderSummary list` keeps the same row order and can be used after the database resources are closed.

This class expects an already configured PostgreSQL `DataSource` and a PostgreSQL JDBC driver at runtime. It uses the standard JDBC interfaces so the lesson can focus on the query. `OffsetDateTime` is a Java date and time with a UTC offset; the example uses one for both the cutoff and the returned creation time. The application sets a maximum of 100 rows for this method so a caller cannot turn the shortlist into an export.

```java
package com.example.orders;

import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import javax.sql.DataSource;

public final class OrderQueries {
    private static final String RECENT_ORDERS = """
            SELECT id AS order_id, status, created_at
            FROM customer_order
            WHERE status = ?
              AND created_at >= ?
            ORDER BY created_at DESC, id DESC
            LIMIT ?
            """;

    private final DataSource dataSource;

    public OrderQueries(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource);
    }

    public List<OrderSummary> findRecent(
            String status, OffsetDateTime cutoff, int maxRows) throws SQLException {
        Objects.requireNonNull(status, "status");
        Objects.requireNonNull(cutoff, "cutoff");
        if (maxRows < 1 || maxRows > 100) {
            throw new IllegalArgumentException("maxRows must be between 1 and 100");
        }

        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(RECENT_ORDERS)) {
            statement.setString(1, status); // Bind the value, not SQL text.
            statement.setObject(2, cutoff);
            statement.setInt(3, maxRows);

            try (var rows = statement.executeQuery()) {
                var orders = new ArrayList<OrderSummary>();
                while (rows.next()) {
                    orders.add(new OrderSummary(
                            rows.getLong("order_id"),
                            rows.getString("status"),
                            rows.getObject("created_at", OffsetDateTime.class)));
                }
                return List.copyOf(orders);
            }
        }
    }

    public record OrderSummary(long orderId, String status, OffsetDateTime createdAt) {}
}
```

`javax.sql.DataSource` belongs to Java SE’s JDBC API, not Jakarta EE. The placeholder numbers start at 1 and follow the order of the question marks. `rows.next()` moves to the first row on the first call and returns `false` when there are no more rows. If nothing matches, the method returns an empty list. The try-with-resources blocks close the result, statement, and connection even if reading a row fails.

Keep column names and sort directions in the SQL text. A bound value can stand for `'PAID'`, but it cannot stand for the column name `created_at` or the keyword `DESC`. If a later screen offers two sort options, choose between two fixed order clauses in code rather than inserting the caller’s text into SQL.

**Key points**
- Select the fields your Java code reads and give computed or renamed columns clear result labels.
- Bind data values; choose approved SQL columns and keywords in code.
- Read the result in database order and close the JDBC resources when you finish.

## Under the Hood

Creating an `OrderQueries` object stores a reference to the `DataSource`. It does not send SQL or build a PostgreSQL execution plan. `RECENT_ORDERS` is a compile-time string constant; class initialization does not compute the SQL text. A connection, statement, and result belong to a call to `findRecent`; the driver and server may reuse preparation work across calls, but the Java constant itself does not cause that reuse.

PostgreSQL needs more than the text of the query to decide how to run it. An *execution plan* is a tree of operations: one may read rows, another may sort them, and another may limit the output. A table *scan* reads table rows. An *index* is a separate structure that can help the database find rows or visit them in an order without starting with a scan of the whole table. PostgreSQL chooses among the paths it can use for a particular query.

```mermaid
sequenceDiagram
    participant App as OrderQueries
    participant Driver as JDBC driver
    participant DB as PostgreSQL
    App->>Driver: Prepare SQL and bind values
    App->>Driver: Execute query
    Driver->>DB: Send query and values
    DB->>DB: Analyze SQL and choose plan
    DB->>DB: Run scan, order and limit
    DB-->>Driver: Send columns and rows
    Driver-->>App: Return ResultSet
    App->>Driver: Advance and read columns
    App->>Driver: Close query resources
```
1. `OrderQueries` calls the `JDBC driver` through `Connection.prepareStatement` and the setter methods. The driver records the query and binds each dashboard value to its placeholder.
2. `OrderQueries` calls `executeQuery()` on the `JDBC driver`. This is the point where the application asks to run the query, not just construct it.
3. The `JDBC driver` sends the query and values to `PostgreSQL` as needed. If a prepared statement already exists on that connection, the driver can reuse it rather than send a new copy of the SQL text.
4. `PostgreSQL` analyzes the query and selects a plan. This includes resolving the table and columns, determining types, and deciding how to find and order the matching rows. Previously prepared work can be reused.
5. `PostgreSQL` runs the plan. On this small table, a typical path reads the table, checks the predicates, sorts the matching rows by the two keys, and keeps at most five.
6. `PostgreSQL` sends column information and result rows to the `JDBC driver`. The rows are sent in the specified order.
7. The `JDBC driver` exposes the result to `OrderQueries` through a `ResultSet`.
8. `OrderQueries` asks the `JDBC driver` to advance through the rows and read the three column values, adding each mapped object to the list.
9. `OrderQueries` closes the query resources through the `JDBC driver`. Closing the connection handle either releases the connection or returns it to a pool, depending on the supplied `DataSource`.

### From SQL Text to a Plan

When PostgreSQL parses fresh SQL text, it first checks the grammar and builds a tree representing the statement. Analysis resolves names such as `customer_order` and `created_at` against the database’s catalogs, which describe tables, columns, types, and other database objects. It checks that the comparison makes sense for the types involved. `created_at >= ...`, for example, compares time values rather than comparing strings that happen to resemble dates.

PostgreSQL then applies any applicable rewrite rules before planning. The example reads a plain table, so there is no view definition to expand. The planner uses information such as table size and estimated filter selectivity, the fraction of rows expected to match, to compare candidate plans. Those estimates let it decide whether a path that starts cheaply is more useful than one whose advantage appears only after reading many rows.

For a fresh prepared query using PostgreSQL’s extended protocol, the server receives protocol messages named `Parse`, `Bind`, and `Execute`. `Parse` establishes the prepared statement. `Bind` supplies the values for one execution and creates a *portal*, the server-side handle for that execution. At bind time, PostgreSQL selects the plan for this execution. It can plan using the current values or reuse a valid cached generic plan if it chooses one. `Execute` runs the portal. These are protocol steps, not a promise of three separate network round trips; the driver can send messages together, and reuse can omit a fresh `Parse`.

### From the Plan to the Rows

The PostgreSQL executor runs the chosen plan. Consider a plan whose top node is `Limit`, with `Sort` below it and `Seq Scan` below that. Read it both ways. The `Limit` node asks `Sort` for rows, and `Sort` asks `Seq Scan` for input. Data travels back up: `Seq Scan` visits rows and applies the filter, `Sort` compares creation times and then IDs, and `Limit` passes on no more than the requested number.

If the rows arrive unordered, the database still needs to examine the eligible input before it knows which rows belong in the first five. PostgreSQL can use a bounded sort that keeps only the strongest candidates instead of sorting every matching row into one complete list. That can reduce memory and sorting work, but it does not make the input scan disappear. If a suitable plan can read rows in the requested order, it may instead stop reading as soon as it finds enough matches.

The Java calling thread waits inside the JDBC call while the database does its work. PostgreSQL normally handles the session in a server process. The small query does not need parallel workers; larger queries may get plans that use additional PostgreSQL processes. Those processes are not Java threads. Moving the query to a different Java thread does not reduce the database work.

The JDBC loop is also not a network round trip for every `rows.next()`. In this example, the PostgreSQL JDBC driver’s default behavior is to collect the result rather than fetch it one row at a time from the server. Iterating advances through that returned data. The SQL limit keeps both that result and the Java list small; it says nothing by itself about how many table rows PostgreSQL had to examine.

### See It Yourself

Use `EXPLAIN` to inspect the planned operations. Add `ANALYZE` to execute the query and see actual row counts and timings. With `ANALYZE`, PostgreSQL reports buffer activity by default, including shared buffer hits and reads. Writing `BUFFERS` explicitly requests the same information. Run this on the sample data first. `ANALYZE` does real work, so do not treat it as a harmless preview of an expensive production query.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id AS order_id, status, created_at
FROM customer_order
WHERE status = 'PAID'
  AND created_at >= TIMESTAMPTZ '2026-06-01 00:00:00+00'
ORDER BY created_at DESC, id DESC
LIMIT 5;
```

Start at the lowest node. If you see `Seq Scan`, look at the filter and the count of rows removed by it. Then check whether `Sort` appears and whether it lists both sort keys. Finally, look at the actual row count on `Limit`. With the unchanged sample data, the query returns five rows, but the particular plan and timings are not part of the result contract.

**Key points**
- Java constructs and binds the request; PostgreSQL analyzes, plans, and executes it.
- Read a plan from the lowest node up to trace where rows come from and which operations change them.
- Five result rows can require far more than five rows of database work.

## Where Correct Queries Go Wrong

Most dashboard bugs here come from an unstated assumption: that equal timestamps sort themselves, that missing values compare like normal values, or that a date on a screen also defines a database cutoff. Make those decisions in the query, where they can be tested against a small set of rows.

```mermaid
flowchart TD
    A["Dashboard rule"] --> B["Equal creation times"]
    A --> C["Missing shipment time"]
    A --> D["One calendar day"]
    B --> E["Add unique id to ORDER BY"]
    C --> F["Use IS NULL"]
    D --> G["Use inclusive start and exclusive end"]
```
1. `Dashboard rule` is the business requirement. Read it for cases where the usual interpretation is ambiguous.
2. `Equal creation times` means sorting by time alone leaves two or more rows tied. `Add unique id to ORDER BY` resolves the tie because each order has a different ID.
3. `Missing shipment time` means there is no timestamp to compare. `Use IS NULL` explicitly tests whether the value is missing.
4. `One calendar day` needs two instants in a chosen time zone. `Use inclusive start and exclusive end` includes the first instant of the day and excludes the first instant of the next day.

### Equal Sort Values

An `ORDER BY` that leaves ties is enough if you only care about broad groups. It is not enough when you care which rows make a shortlist. On the sample data, the first query below is effectively asking PostgreSQL to choose either `204` or `205` for the second slot. The second query chooses `205`.

```sql
-- Wrong for a repeatable shortlist: the second slot is tied.
SELECT id, created_at
FROM customer_order
WHERE status = 'PAID'
ORDER BY created_at DESC
LIMIT 2;

-- Right: the unique id breaks the tie.
SELECT id, created_at
FROM customer_order
WHERE status = 'PAID'
ORDER BY created_at DESC, id DESC
LIMIT 2;
```

Both queries put `208` first. Only the second guarantees IDs `208`, `205` for these data. A tie-breaker makes the ordering repeatable for the same visible rows. It does not freeze the result across requests: a newly paid order can still move into the top two.

### Missing Values

`NULL` represents a missing or unknown value. With PostgreSQL’s default `transform_null_equals` setting off, `shipped_at = NULL` evaluates to unknown, even when the column contains `NULL`. Because `WHERE` retains only rows for which its condition is true, the first query returns no rows under that setting. The second query explicitly tests for a missing shipment timestamp and does not depend on that setting.

```sql
-- Wrong under default settings: = NULL evaluates to unknown.
SELECT id
FROM customer_order
WHERE shipped_at = NULL
ORDER BY id;

-- Right: test for a missing value explicitly.
SELECT id
FROM customer_order
WHERE shipped_at IS NULL
ORDER BY id;
```

In the sample, `IS NULL` keeps every order except `203`, including the pending order `206`. A missing shipment time is not the same business rule as “paid and ready to ship.” If both are required, write both conditions with `AND`. Use `IS NOT NULL` when you want rows with a known shipment time.

### Calendar Boundaries

If the dashboard means “created on June 2 in UTC,” it needs a start and an end. `BETWEEN` includes both endpoints, so using the next midnight as its upper endpoint also includes orders placed at exactly the start of June 3. Picking an artificial last instant of June 2 is unnecessary and can miss values with fractional seconds.

```sql
-- Wrong for June 2 only: BETWEEN also includes June 3 at midnight.
SELECT id, created_at
FROM customer_order
WHERE created_at BETWEEN TIMESTAMPTZ '2026-06-02 00:00:00+00'
                     AND TIMESTAMPTZ '2026-06-03 00:00:00+00'
ORDER BY created_at DESC, id DESC;

-- Right: include the start and exclude the next day's start.
SELECT id, created_at
FROM customer_order
WHERE created_at >= TIMESTAMPTZ '2026-06-02 00:00:00+00'
  AND created_at <  TIMESTAMPTZ '2026-06-03 00:00:00+00'
ORDER BY created_at DESC, id DESC;
```

If the warehouse defines a day in its local time zone, use the start of that local date and the start of the following local date, then bind the resulting instants. Do not assume a local day always lasts 24 hours. This query includes all statuses on purpose: deciding *when* is a separate decision from deciding *which status*.

### Load Makes Costs Visible

Under load, the same SQL can remain correct while becoming slow. A fixed limit bounds the response, but hundreds of refreshes can still repeat a large scan. A sort that needs more memory than the database permits for that operation can write temporary data to disk. A call waiting for its query to finish holds its connection. Other calls may still be waiting to acquire a pooled connection and do not hold one yet.

Measure with a representative number of rows and a realistic mix of statuses. If a plan examines many rows to return five, inspect the filter and sort before raising limits or asking Java to do more work. Keep the query narrow and the response bounded. Evaluate indexing separately once the plan shows where the work is going.

**Key points**
- Use a unique final sort key when tied rows can change which records reach the screen.
- Use `IS NULL` or `IS NOT NULL` to test for missing values.
- For a calendar window, include its start and exclude the start of the next window.
- Bound the response and measure the database work separately.

## What SELECT, WHERE and Ordering Is NOT

The clauses are small, but each has a separate job. Knowing what they do *not* promise keeps a correct-looking query from turning into a misleading application contract.

```mermaid
flowchart LR
    A["Read query"] --> B["Returns chosen columns"]
    A --> C["Returns chosen rows"]
    A --> D["Returns rows in stated order"]
```
1. `Read query` names the source and asks for a result. The choices describe that result, not changes to the stored table.
2. `Returns chosen columns` describes the row shape. Listing two columns does not combine rows whose displayed values happen to match.
3. `Returns chosen rows` describes eligibility. A matching row is included in the result subject to other clauses such as `LIMIT`; it is not updated or moved.
4. `Returns rows in stated order` describes the output. The clause does not rearrange stored records or define an order for a different query.

### Not a Way to Remove Duplicates

`SELECT status FROM customer_order` returns one status per input row, so `PAID` appears more than once. Choosing fewer columns makes the result narrower, not shorter. If you want each distinct status once, ask for `DISTINCT`. It changes the meaning of the result and can add work, so use it because the screen needs unique values, not because repeated values look suspicious.

```sql
SELECT status
FROM customer_order
ORDER BY status;

SELECT DISTINCT status -- One result row per distinct status.
FROM customer_order
ORDER BY status;
```

### Not a Change to the Table

A plain `SELECT` with `WHERE` does not mark orders as processed. Maya and another operator can both run the dashboard query and see `208`. That is fine for displaying work. A workflow where only one operator may claim an order needs a separate database operation that enforces that rule; adding filters or a limit to this query does not claim anything.

```sql
-- Shows the first candidate; it does not claim the order.
SELECT id
FROM customer_order
WHERE status = 'PAID'
ORDER BY created_at DESC, id DESC
LIMIT 1;
```

### Not an Implicit Order

Rows may appear in the same order for several runs without an `ORDER BY`. That is an observation about those runs, not a guarantee. Insertion order, primary key order, and the order from a previous request do not carry over to this query. A different plan can return the same matching rows in a different order. With a limit, it can return a different subset too.

```sql
-- Wrong if "latest" is part of the requirement.
SELECT id
FROM customer_order
WHERE status = 'PAID'
LIMIT 2;
```

**Key points**
- Choosing fewer columns does not remove duplicate result rows.
- Reading a qualifying row does not claim or change it.
- Only the current query’s `ORDER BY` defines its result order.

## Putting It All Together

Write the requirement in one sentence before you write SQL: “Show up to five paid orders created at or after midnight UTC on June 1, 2026, newest first, using the higher order ID to break ties.” Now you have a rule you can test instead of a screen you can only judge by eye.

```mermaid
flowchart LR
    A["Dashboard rule"] --> B["Filter paid orders created at or after cutoff"]
    B --> C["Return id, status and time"]
    C --> D["Sort by time and id"]
    D --> E["Keep up to five"]
    E --> F["Check result and plan"]
```
1. `Dashboard rule` fixes the meaning of “recent,” names the time zone, and states how many rows the screen can show.
2. `Filter paid orders created at or after cutoff` checks for `PAID` status and uses `>=` to include orders created exactly at the cutoff.
3. `Return id, status and time` makes the result useful to Java without fetching email or shipment details.
4. `Sort by time and id` puts later orders first and resolves equal times using the unique ID.
5. `Keep up to five` caps the ordered result and allows a shorter result when fewer orders qualify.
6. `Check result and plan` verifies two different things: which rows the query returns, and how much work PostgreSQL does to return them.

Run the final query as a person would inspect it in a SQL session. It should have the same rules as `findRecent` when Java binds `PAID`, the June 1 cutoff, and `5`.

```sql
SELECT id AS order_id, status, created_at
FROM customer_order
WHERE status = 'PAID'
  AND created_at >= TIMESTAMPTZ '2026-06-01 00:00:00+00'
ORDER BY created_at DESC, id DESC
LIMIT 5;
```

Start by checking the exact ID sequence: `208`, `205`, `204`, `202`, `201`. Then check the boundaries. Move the cutoff to `2026-06-02 10:00:00+00`; orders `204` and `205` should both remain because the comparison includes equality. Change the limit to `2`; you should get `208`, `205`. Move the cutoff to June 3 at midnight UTC; the unchanged sample should return no rows. Each check isolates a different part of the contract.

Once the result is right, look at the plan on data that resembles what the warehouse will actually have. A query can pass every boundary check and still scan too much under repeated requests. Conversely, a cheap query with the wrong cutoff is still wrong. Verify the result first, then decide whether the work to produce it fits the endpoint.

**Key points**
- State the row filter, output columns, ordering, and maximum size before writing the query.
- Check the exact order, tied values, cutoff equality, and empty results with small, deliberate data.
- Use the execution plan to check database work, not to infer the business meaning of the query.
