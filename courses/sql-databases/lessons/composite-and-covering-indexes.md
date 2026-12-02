# Composite and Covering Indexes

The Java application behind a repair shop’s dashboard has one busy endpoint: show the 50 newest open work orders for a shop. The query filters by shop and status, sorts by creation time, and returns a few fields for each row. On a quiet morning it feels fast. During the afternoon rush, a shop with years of history makes the same endpoint slow.

The table already has separate indexes on `shop_id` and `status`. An index is a separate structure PostgreSQL can use to find rows without reading the entire table. These two indexes can help identify rows, but neither puts one shop’s open orders in newest-first order. A plan that collects matches and sorts them has to consider all qualifying rows before it can return the first 50.

You replace that access path with one index that arranges rows by shop, then status, then newest first. PostgreSQL can now seek to the right group and read it in the requested order. If the plan uses that path, it can stop at 50 visible rows instead of gathering every match for a sort.

The dashboard also needs `priority` and `summary`. Neither field helps locate or order rows, but storing both in the index gives PostgreSQL a chance to return the result without visiting the table for each row. That saves reads when it works, at the cost of a larger index that takes more work to maintain.

**A composite index has more than one key column. A composite B-tree orders entries by those columns. A covering index contains all the column values a particular query needs from the table.**

## Design for the Query

Start with the SQL the application actually sends. Assume `work_order` has a `bigint` primary key named `id`, a `bigint` `shop_id`, a `text` `status`, a non-null `timestamptz` `created_at`, a `smallint` `priority`, and a `varchar(160)` `summary`. The primary key guarantees a unique `id` for each row. The non-null timestamp keeps null placement out of the ordering decision.

```sql
SELECT id, created_at, priority, summary
FROM work_order
WHERE shop_id = 42
  AND status = 'OPEN'
ORDER BY created_at DESC, id DESC
LIMIT 50;
```

The query asks three different things of the index. `WHERE` specifies which group to enter. `ORDER BY` specifies how to walk that group. `SELECT` specifies which values to return. Start with this distinction rather than a list of columns that happen to appear in the SQL.

PostgreSQL’s default index type is a B-tree. For this lesson, think of it as a tree whose bottom level contains entries in key order. A **key column** contributes to that order. In a composite B-tree, PostgreSQL compares the first key column first and consults the next one when the earlier values are equal. It does not maintain a separate global ordering for each column.

```mermaid
flowchart TD
    Query["Dashboard query"] --> Shop["Shop 42"]
    Shop --> Status["OPEN orders"]
    Status --> Time["Newest creation time first"]
    Time --> Id["Higher ID first on ties"]
    Id --> Limit["Stop after 50 visible rows"]
```
1. **Dashboard query** specifies the filters, order, and maximum result size.
2. **Shop 42** is the first key group. The first equality condition says which shop to read.
3. **OPEN orders** is the status group inside that shop. The second equality condition narrows the scan again.
4. **Newest creation time first** describes the useful index order once shop and status are fixed.
5. **Higher ID first on ties** makes the order deterministic even when several orders share a timestamp.
6. **Stop after 50 visible rows** means the query can stop asking for rows when it reaches the limit, provided the plan delivers them in order. A visible row is one the executing statement is allowed to see.

The primary key already gives `id` a separate index, but that doesn't make it part of the ordering of this index. Put `id` immediately after `created_at` in the composite key. Otherwise, PostgreSQL has no guarantee that the index delivers IDs in descending order within a shared timestamp.

For this query, `(status, shop_id, created_at DESC, id DESC)` can also work: the two equalities still identify a group. The choice between the two equality columns is about what else you want the index to support. Putting `shop_id` first gives a shop-only filter a leading key to work with. It does not make a shop-only query sort-free if that query wants newest first across all statuses: within each shop, status still comes before creation time.

Nor is an index useless whenever a query omits its first key. PostgreSQL can sometimes use **skip scan**, where it performs repeated searches across distinct values of a missing leading key to use a condition on a later key. That can pay off when there are few distinct leading values. It does not change the index’s order, and it is not a reason to expect a shop-first index to serve an all-shops query efficiently.

**Key points**
- Equality conditions can select a group whose remaining keys supply the requested order.
- Put a unique tie-breaker in both `ORDER BY` and the index key.
- Choose the order of equality columns with other real queries in mind, not by a blanket rule about which column has more distinct values.

## Build the Index the Dashboard Needs

A natural first attempt is to index the two filter columns separately. Each index may be useful elsewhere. The mistake is expecting the pair to behave like a single index ordered by shop, status, creation time, and ID.

```sql
CREATE INDEX work_order_shop_idx ON work_order (shop_id);
CREATE INDEX work_order_status_idx ON work_order (status);
-- Neither index supplies ORDER BY created_at DESC, id DESC.
```

PostgreSQL can use one index and filter the remaining rows, combine both indexes, or choose a different access path. One way to combine them is a **bitmap scan**: PostgreSQL collects matching table locations into bitmaps, intersects them, and then visits the table pages. That can reduce table reads, but the table visits do not follow the dashboard’s requested order. A sort consumes the matching input before the first page can come back, even if it only retains the best 50 rows.

The following definition adds one ordered access path and stores the two return-only values as **included columns**. PostgreSQL stores those columns in the index’s leaf entries, but does not use them to arrange entries or navigate the tree.

```sql
CREATE INDEX work_order_dashboard_idx
ON work_order (shop_id, status, created_at DESC, id DESC)
INCLUDE (priority, summary); -- Return values, not search keys.
```

```mermaid
flowchart TD
    Index["Dashboard index"] --> Key["Ordered key"]
    Index --> Payload["Included values"]
    Key --> Filters["shop_id and status locate the group"]
    Key --> Order["created_at and id supply order"]
    Payload --> Fields["priority and summary supply values"]
```
1. **Dashboard index** is one physical index with an ordered key and additional stored values.
2. **Ordered key** controls the arrangement of entries. Its columns have distinct jobs in this query.
3. **Included values** are stored with the entries at the bottom of the tree and are available when PostgreSQL reads those entries.
4. **shop_id and status locate the group** because they are the leading keys and the query fixes both values.
5. **created_at and id supply order** because they are the next keys, in the same order and direction as the query.
6. **priority and summary supply values** because the dashboard returns them but does not use them to find or order rows.

A different endpoint might add `AND priority = 1`. With the dashboard index, that predicate can be checked against an included value during an index-only scan, but PostgreSQL cannot seek to a priority group: priority is not a key. If priority is selective, meaning few rows match, PostgreSQL might have to inspect many entries to find 50. Moving `priority` into the key before `created_at` could help that endpoint while breaking the original dashboard’s ability to read in timestamp order across priorities. Treat that as a separate design decision.

The Java application keeps the SQL explicit. This method binds the shop ID as a parameter, leaves `OPEN` fixed because that is the endpoint’s contract, and requests only the four columns the dashboard displays. It uses JDBC, Java’s database access API; the `DataSource` supplies connections.

```java
package com.example.workorders;

import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import javax.sql.DataSource;

public final class WorkOrderDashboard {
    private static final String FIND_LATEST_OPEN = """
            SELECT id, created_at, priority, summary
            FROM work_order
            WHERE shop_id = ?
              AND status = 'OPEN'
            ORDER BY created_at DESC, id DESC
            LIMIT 50
            """;

    private final DataSource dataSource;

    public WorkOrderDashboard(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource);
    }

    public List<Row> findLatestOpen(long shopId) throws SQLException {
        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(FIND_LATEST_OPEN)) {
            statement.setLong(1, shopId);
            try (var result = statement.executeQuery()) {
                var rows = new ArrayList<Row>();
                while (result.next()) {
                    short priorityValue = result.getShort("priority");
                    Short priority = result.wasNull() ? null : priorityValue;
                    rows.add(new Row(
                            result.getLong("id"),
                            result.getObject("created_at", OffsetDateTime.class),
                            priority,
                            result.getString("summary")));
                }
                return List.copyOf(rows);
            }
        }
    }

    public record Row(long id, OffsetDateTime createdAt, Short priority, String summary) {
    }
}
```

`javax.sql.DataSource` is part of the Java platform, not a legacy Java EE API. It does not have a `jakarta.sql` replacement. The database index is also not an application dependency in the same sense as the data source: the query remains correct if PostgreSQL chooses not to use it. The index changes the cost of getting the result, not the result itself.

**Key points**
- Separate indexes can help filter without supplying the order needed for an early stop.
- Put search and ordering columns in the key, and keep small return-only values in `INCLUDE`.
- Bind inputs and select only the columns the endpoint needs; coverage depends on the SQL actually executed.

## Under the Hood

An index build and an index scan are two different operations. When a migration runs `CREATE INDEX`, PostgreSQL reads the existing table rows and builds a persistent B-tree. Its internal pages guide searches to the right part of the tree. Its **leaf pages**, the pages at the bottom, hold ordered entries containing key values, included values, and references to table rows. The index is not rebuilt when the Java process starts. PostgreSQL maintains it as writes create or remove index entries.

At query time, PostgreSQL’s **planner** considers available ways to execute the SQL. It uses statistics about the table and its values to estimate the work. The **executor** runs the chosen plan. The diagram assumes PostgreSQL chose a `Limit` over an `Index Only Scan`, a plan that can return the needed values from the index but may still check the table for visibility.

```mermaid
sequenceDiagram
    participant App as Java app
    participant PG as PostgreSQL
    participant BT as B-tree
    participant VM as Visibility map
    participant Heap as Heap
    App->>PG: Execute dashboard SQL
    PG->>PG: Select and start a plan
    PG->>BT: Seek shop and status
    loop Until limit or range exhaustion
        PG->>BT: Read next entry
        BT-->>PG: Return values and tuple ID
        PG->>VM: Check heap page bit
        VM-->>PG: Return visibility bit
        alt All visible
            PG->>PG: Accept indexed values
        else Visibility unknown
            PG->>Heap: Check row visibility
            Heap-->>PG: Return visibility result
        end
    end
    PG-->>App: Deliver visible result rows
```
1. **Java app** executes the dashboard SQL on its database connection. The shop ID is a bound value.
2. **PostgreSQL** starts the plan. The planner can choose the ordered index path or another plan; this trace follows the index-only path.
3. **PostgreSQL** asks the **B-tree** to seek the shop and status group. The tree’s ordering lets the search skip unrelated groups.
4. For each candidate, **PostgreSQL** reads the next **B-tree** entry. It gets the result values and a tuple ID, which identifies a location in the **Heap**, PostgreSQL’s table storage.
5. **PostgreSQL** checks the **Visibility map**, which records facts about heap pages. The map returns the bit for the page referenced by that tuple ID.
6. In **All visible**, **PostgreSQL** can accept the values in the index entry without visiting the **Heap**. The bit tells it the rows on that page are visible to all transactions.
7. In **Visibility unknown**, **PostgreSQL** checks the **Heap** to determine whether the row version is visible to this statement. An unset bit does not mean the row is invisible; it means the index cannot settle the question alone.
8. The loop stops at the limit or when the group runs out. **PostgreSQL** delivers the visible result rows to the **Java app**. Rows can be sent as execution produces them; the diagram does not imply that PostgreSQL materializes the whole group first.

The extra visibility check exists because PostgreSQL supports concurrent transactions using **multiversion concurrency control**, or MVCC. An update creates a new version of a row, and an older version may still be the one another transaction should see. An index entry carries values and a tuple ID, not all the transaction information needed to decide which version is visible. The visibility map lets the executor skip that check when PostgreSQL already knows the answer for the entire page.

A modification can clear the all-visible bit for the affected heap page. `VACUUM`, PostgreSQL’s cleanup operation, can set it again when the page meets the visibility conditions. This page-level decision explains a common surprise: an untouched order can require a heap check because another order on the same heap page was updated. It also explains why two scans with the same plan can incur different amounts of work.

In the ordinary nonparallel execution shown here, the server process serving the connection runs the plan. Java does not search the tree or read the visibility map. On the server, the B-tree, map, and heap are accessed in pages. A heap check can hit a page already in PostgreSQL’s cache, so a heap visit is not necessarily a physical disk read. It is still work that a usable all-visible bit can avoid.

### See It Yourself

Run this against a representative copy of the data. `EXPLAIN ANALYZE` executes the query and reports what the plan did. `EXPLAIN ANALYZE` reports buffer-access counters by default in PostgreSQL 19, so specifying `BUFFERS` explicitly is valid but redundant. Neither provides a fixed result that every installation should reproduce.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, created_at, priority, summary
FROM work_order
WHERE shop_id = 42
  AND status = 'OPEN'
ORDER BY created_at DESC, id DESC
LIMIT 50;
```

Look for `Limit` over an index scan, with no `Sort` between them. If you see `Index Only Scan` on `work_order_dashboard_idx`, check `Heap Fetches` rather than treating the node name as proof that the heap was skipped. Compare the plan on a recently updated shop with one whose rows have been quiet. If your experiment uses a scratch database, you can run `VACUUM (ANALYZE) work_order;` outside a transaction block and rerun the query. That makes a useful comparison, but it does not guarantee zero heap fetches or reproduce the visibility conditions during a production rush.

**Key points**
- The migration builds the tree; the planner chooses an access path for the query; the executor walks it.
- Covering the requested values makes an index-only scan possible, not heap visits impossible.
- Check the sort, scan type, and heap fetches in the executed plan.

## Pay for the Index on Purpose

The dashboard’s newest orders are also the orders employees change most often. During the rush, they claim work, change its priority, edit its summary, and close it. A test run on historical data may show an index-only scan with almost no heap visits. The live endpoint mostly reads pages that have just been modified. It gets the useful ordering but may not get the heap savings that justified the larger index.

Included values take up space on leaf pages. Wider entries mean fewer entries fit per page and can increase how many pages a scan touches. They also compete for cache space with the rest of the application’s data. Keep a short summary only if measurements justify it. Do not extend this index to hold an unbounded description simply to cover another select list. B-tree entries have a size limit; oversized values can make an index build or a later write fail.

Included values also affect updates. PostgreSQL can sometimes use a **heap-only tuple update**, or HOT update, to create a new row version without adding new index entries. This optimization requires, among other conditions, enough room on the same heap page and no change to a column referenced by a B-tree index. Adding `priority` and `summary` can therefore prevent HOT updates to those fields. A column does not get a cheaper update path merely because it appears in `INCLUDE` instead of the key.

```mermaid
flowchart TD
    Measure["Measure the busy workload"] --> Sort{"Does the query sort many matches?"}
    Sort -->|Yes| Keys["Test ordered keys first"]
    Sort -->|No| Current["Keep the current path for comparison"]
    Keys --> Heap{"Are heap reads a material cost?"}
    Current --> Heap
    Heap -->|Yes| Cover["Test small included columns"]
    Heap -->|No| Stop["Avoid copying return values"]
    Cover --> Compare["Compare read and write costs"]
```
1. **Measure the busy workload** means capturing representative shops, query plans, and write activity, not just timing a quiet database.
2. **Does the query sort many matches?** separates the cost of collecting and ordering matches from the cost of retrieving the displayed fields.
3. On **Yes**, **Test ordered keys first** isolates what you gain from reading rows in order and stopping early.
4. On **No**, **Keep the current path for comparison** preserves the baseline. If the query already gets its result cheaply, there is no need to add another ordered index on principle.
5. Both paths reach **Are heap reads a material cost?** Check whether heap access accounts for enough page activity or latency to matter.
6. On **Yes**, **Test small included columns** measures whether index-only scans actually avoid those reads on active data.
7. On **No**, **Avoid copying return values** keeps the index smaller and avoids paying to maintain extra fields.
8. After testing included columns, **Compare read and write costs** checks whether the improvement survives concurrent updates and is worth the larger index.

Use the key-only index as the comparison candidate. Test it and the covering definition separately when possible, so the experiment does not make writes maintain both and then attribute the combined cost to either one.

```sql
CREATE INDEX work_order_dashboard_key_idx
ON work_order (shop_id, status, created_at DESC, id DESC);
-- Same filtering and order; priority and summary come from the heap.
```

The key-only index still gives PostgreSQL the option to seek and stop early. If `priority` and `summary` change frequently, it also leaves open the possibility of HOT updates for those changes, assuming no other index references those columns and the new version fits on the same page. For the comparison, track query latency, buffers, heap fetches where applicable, index size, and the write workload’s latency or throughput. A faster read measured in isolation is not enough.

Once you choose a definition, plan the build. A regular `CREATE INDEX` blocks writes to the table while it builds. On a live table that cannot tolerate that write outage, consider `CREATE INDEX CONCURRENTLY`. It permits ordinary writes during the build, but does more work, can wait for other transactions, and cannot run inside a transaction block. Use it in a migration that runs this statement outside such a block.

```sql
CREATE INDEX CONCURRENTLY work_order_dashboard_idx
ON work_order (shop_id, status, created_at DESC, id DESC)
INCLUDE (priority, summary);
```

This is the live-build form of the earlier covering definition, not a second statement to run after creating the same index. If the build fails, it can leave an invalid index that the planner cannot use. Inspect the database before retrying; do not assume the failure left nothing behind. Budget for the new index while the old indexes still exist, and review their other consumers before removing them.

**Key points**
- Compare key-only and covering designs under the same read and write workload.
- An included column increases storage and can prevent HOT updates when its value changes.
- A concurrent build avoids the regular build’s write block, but it still needs capacity and a failure plan.

## What Composite and Covering Indexes Are NOT

The three most expensive misunderstandings come from treating the index definition as a promise: a promise about what any filter can find, what any query can return, or what plan PostgreSQL must pick.

```mermaid
flowchart TD
    Index["One index definition"] --> Order["Fixed key order"]
    Index --> Coverage["Coverage depends on the query"]
    Index --> Choice["Plan depends on estimated cost"]
```
1. **One index definition** specifies one physical arrangement and which values it stores.
2. **Fixed key order** means adding another key does not make that column independently ordered across the table.
3. **Coverage depends on the query** means adding a field to the SQL can make a previously covered query need heap values.
4. **Plan depends on estimated cost** means PostgreSQL may choose another scan even when the index can satisfy a query.

### Not an Index for Every Column Combination

The dashboard index can seek efficiently when the query fixes both shop and status. Removing the status condition changes the job. One shop’s orders are now spread across its status groups, and reading those groups in index order does not yield a single newest-first stream.

```sql
SELECT id, created_at, priority, summary
FROM work_order
WHERE shop_id = 42
ORDER BY created_at DESC, id DESC -- Status groups interrupt this order.
LIMIT 50;
```

If a busy all-status endpoint actually needs that order, test a key on `(shop_id, created_at DESC, id DESC)` for it. Do not put `status` between `shop_id` and `created_at` for that query and expect the same benefit. Conversely, if the endpoint is rarely called, accepting a sort may cost less than maintaining a second index on every insert.

### Not a Way to Cover `SELECT *` for Free

Coverage is a property of the relationship between a query and an index. Suppose the application adds an `internal_notes` column to `work_order`. A query that selects every column now asks for data the dashboard index does not store, even if a Java mapper discards it.

```sql
SELECT *
FROM work_order
WHERE shop_id = 42 AND status = 'OPEN'
ORDER BY created_at DESC, id DESC
LIMIT 50; -- May still use index order, but now needs non-indexed values.
```

For the list endpoint, return the explicit four-column result. For order details, where the user really needs the notes, fetch the row by its primary key. These are two different data needs. Copying every detail field into the dashboard index increases its storage and maintenance costs, and edits to those fields can prevent HOT updates, even though the dashboard does not read them.

### Not a Command to the Planner

A covering definition permits an index-only scan. It does not require one. If most rows qualify and the query asks for all of them, reading the table directly can be cheaper than traversing an index and possibly checking many heap pages. The useful counterexample is a large export, not a selective query with a limit of 50.

On an isolated benchmark, inspect the export as a separate shape instead of assuming it inherits the dashboard’s plan. This `EXPLAIN` does not execute the export:

```sql
EXPLAIN
SELECT id, created_at, priority, summary
FROM work_order
WHERE status = 'OPEN'; -- No shop filter, ordering requirement, or early stop.
```

If PostgreSQL chooses differently from what you expected, inspect the query’s actual filters, result size, and estimates before adding another index. The right outcome is a cheap plan for the workload, not a particular scan name.

**Key points**
- A column can be present in an index without providing useful global ordering.
- Changing the select list can change coverage without changing filtering or ordering.
- PostgreSQL chooses a plan for the whole query, not for the index definition in isolation.

## Putting It All Together

For the repair dashboard, solve the ordering problem before trying to eliminate heap access. The query fixes one shop and one status, needs stable newest-first order, and returns at most 50 rows. The four-key index addresses that request directly. The two included columns are a separate purchase: add them only when skipping heap reads is valuable enough to pay for their storage and write costs.

```mermaid
flowchart LR
    SQL["Capture real dashboard SQL"] --> Key["Test ordered keys"]
    Key --> Plan["Check plan and early stop"]
    Plan --> Coverage["Compare key-only and covering"]
    Coverage --> Release["Deploy the measured winner"]
    Release --> Watch["Check after rollout"]
```
1. **Capture real dashboard SQL** records the filters, sort directions, result columns, and limit the Java endpoint sends.
2. **Test ordered keys** uses the two equality columns followed by the timestamp and unique tie-breaker. Leave out included columns initially to isolate the benefit.
3. **Check plan and early stop** verifies that a representative query can use the new order without sorting the matching group. Test a large shop as well as a small one.
4. **Compare key-only and covering** repeats the test with `priority` and `summary` included, while orders are being updated at a representative rate.
5. **Deploy the measured winner** creates just the definition you chose, using a build strategy appropriate to the table’s write traffic.
6. **Check after rollout** repeats the read and write measurements. If the plan, workload, or visibility of the hot pages differs from the experiment, investigate before dropping existing indexes.

Shop 42 is useful for a reproducible example, but do not make it your entire test. Compare a shop with a long open queue, a shop with fewer than 50 matches, and a shop whose open orders are being updated. The long queue tests the value of stopping early. The small queue shows what happens when the scan exhausts its range. The frequently updated shop tests whether the covering index still avoids enough heap work to earn its place.

If the key-only index gets the dashboard within its latency target and the covering index adds little during the rush, stop at the key-only index. If the covering variant measurably improves the reads you care about without worsening writes beyond what the service can accept, keep it. In both cases, the Java query stays the same. That is what makes the two designs useful to compare: they return the same rows in the same order, but ask PostgreSQL to do different amounts of work.

**Key points**
- Match the index key to the query’s equality filters, requested order, and tie-breaker.
- Measure the benefit of ordered access separately from the benefit of returning values from the index.
- Keep the smallest index that meets the read target under representative write load.
