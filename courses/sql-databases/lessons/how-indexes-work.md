# How Indexes Work

A customer opens the activity panel for checkout order `4243`. The Java service asks PostgreSQL for that order’s events. When the table is small, PostgreSQL can read it from beginning to end and still respond quickly.

Months later, the query still returns 30 events, but it runs against a table with hundreds of thousands of rows. During a busy period, several requests read the same table pages to answer questions about different orders. The amount of data returned hasn’t changed; the amount of work needed to find it has.

You add a B-tree on `order_id`, a search structure that keeps keys in order. Now PostgreSQL can find entries for `4243` without first examining rows for every other order. The Java query doesn’t change. What changes is the route PostgreSQL can take to get the rows.

Then you try order `1`, which owns a fifth of the sample table. The same index is available, but going through it one row at a time may cost more than reading the table in page order. The question is no longer “Does this column have an index?” It’s “How much work does this index save for this query and this value?”

**A database index is a separate data structure that helps the database locate rows by their key values without having to inspect every row in the table.**

## Start With the Query

The table stores events such as `SUBMITTED` and `AUTHORIZED`. The activity panel asks for one order’s events, so `order_id` is the **search key**: the value PostgreSQL needs to match. An event’s `id` identifies an individual event. Those two columns answer different questions, even though both contain integers.

A PostgreSQL table’s main storage is called the **heap**. It holds rows in fixed-size blocks called **pages**, without promising to keep them in any particular key order. A **sequential scan** reads the heap pages and tests the rows it can see. It doesn’t organize its work around the value `4243`, so finding 30 matches doesn’t tell it whether there’s a 31st match farther along.

A B-tree keeps search keys in order across its bottom-level **leaf pages**. The pages above the leaves guide a search toward the right key range. The top page is the **root**. The leaves contain keys and references to heap rows, so the database can use the tree to narrow down which heap pages it needs.

```mermaid
flowchart TD
    Query["Find order 4243"] --> Table["Sequential scan"]
    Table --> All["Read heap pages and test rows"]
    Query --> Tree["B-tree lookup"]
    Tree --> Candidates["Find candidate row references"]
    Candidates --> Heap["Visit candidate heap pages"]
```

1. **Find order 4243** states the same requirement for both routes: return visible events whose `order_id` equals `4243`.
2. **Sequential scan** goes directly to **Read heap pages and test rows**. There’s no search structure to tell it which pages could contain the order.
3. **B-tree lookup** goes to **Find candidate row references**. The tree’s ordering lets PostgreSQL skip key ranges that cannot match.
4. **Find candidate row references** leads to **Visit candidate heap pages**. Finding a matching index entry is not the same as fetching a row the query can return.

Use a scratch PostgreSQL database named `checkout`. The following dataset deliberately gives one order many more events than the others. That uneven distribution, called **skew**, lets you see why two values in the same column can justify different scans.

```bash
psql -X -v ON_ERROR_STOP=1 -h localhost -U checkout -d checkout
```

```sql
CREATE TABLE checkout_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id bigint NOT NULL,
    occurred_at timestamptz NOT NULL,
    event_type text NOT NULL
);

INSERT INTO checkout_event (order_id, occurred_at, event_type)
SELECT
    CASE WHEN sample_number % 5 = 0 THEN 1
         ELSE 2 + sample_number % 10000
    END,
    TIMESTAMPTZ '2026-01-01 00:00:00+00'
        + sample_number * INTERVAL '1 second',
    CASE WHEN sample_number % 2 = 0 THEN 'AUTHORIZED'
         ELSE 'SUBMITTED'
    END
FROM generate_series(1, 300000) AS samples(sample_number);

ANALYZE checkout_event;
```

The primary key creates a unique B-tree on `id`. That tree can find event `4243` by its event ID; it can’t seek to all events for order `4243` by `order_id`. A primary-key index is not a general shortcut to the rest of the table.

Run this query before creating the new index. `EXPLAIN` shows the **plan**, the set of operations PostgreSQL chooses. The `ANALYZE` option makes it execute the query and report what actually happened; `BUFFERS` shows page activity. This is distinct from the `ANALYZE checkout_event` command above, which collects statistics about the data.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, order_id, occurred_at, event_type
FROM checkout_event
WHERE order_id = 4243;
```

Before creating the index, repeat the same `EXPLAIN (ANALYZE, BUFFERS)` with `WHERE order_id = 1`. Save both plans, their reported actual row counts, and their buffer figures. The seed gives `4243` exactly 30 events spread through the insert sequence, while `1` gets 60,000. What you want to learn is not whether a lookup returns 30 rows. It’s how many pages PostgreSQL has to visit to find them.

**Key points**
- A heap page stores rows; a B-tree organizes search keys separately from those rows.
- The primary-key index on `id` does not provide a lookup by `order_id`.
- Measure the original query before adding an index so you have a useful comparison.

## Build and Use the Index

Add a nonunique B-tree: many events can share one `order_id`, and each must remain searchable. `USING btree` names the **index access method**, the database code that builds, searches, and maintains this kind of index. B-tree is also the default for this statement.

```sql
CREATE INDEX checkout_event_order_id_idx
    ON checkout_event USING btree (order_id);
```

On the scratch database, use ordinary `CREATE INDEX`. It allows reads but blocks writes to the table while it builds the index. That trade-off is fine in this exercise; it is a deployment decision on a live table.

```mermaid
flowchart LR
    DDL["CREATE INDEX"] --> Build["Read heap and build B-tree"]
    Build --> Ready["Index eligible for plans"]
    Ready --> Maintain["Maintain entries as rows change"]
```

1. **CREATE INDEX** defines which table and key the index belongs to. It’s a schema operation, not an instruction attached to one Java request.
2. **Read heap and build B-tree** gathers keys and heap references, sorts index entries, and builds the pages from the leaves upward. The database pays this setup cost before it can use the new route.
3. **Index eligible for plans** means PostgreSQL can consider the index after the build commits. It can still choose a sequential scan.
4. **Maintain entries as rows change** means the index stays usable after the build. An insert adds an entry; updates and deletes have costs that depend on how PostgreSQL stores and cleans up row versions.

The Java code is the same before and after the index. JDBC is Java’s database API. A `PreparedStatement` keeps the SQL and the bound value separate. Use `setLong` so the PostgreSQL driver binds an integer value compatible with the `bigint` column. There is no index name in the statement.

For a Spring Boot 4.2.0 project targeting Java 25, use `org.springframework.boot:spring-boot-starter-jdbc` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`, as a runtime dependency. The starter supplies the wiring for a `DataSource`, which provides JDBC connections. With the default connection pool, closing a borrowed connection returns it to the pool for reuse.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/checkout
    username: checkout
    password: "${CHECKOUT_DB_PASSWORD}"
```

Place the configuration in `src/main/resources/application.yml` and set `CHECKOUT_DB_PASSWORD` to the password of the scratch database user. The lookup receives the `DataSource` through its constructor.

```java
package com.example.checkout;

import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;
import org.springframework.stereotype.Component;

@Component
public class CheckoutEventLookup {

    private static final String FIND_BY_ORDER_ID = """
            SELECT id, order_id, occurred_at, event_type
            FROM checkout_event
            WHERE order_id = ?
            """;

    private final DataSource dataSource;

    public CheckoutEventLookup(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public List<Event> findByOrderId(long orderId) throws SQLException {
        var events = new ArrayList<Event>();

        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(FIND_BY_ORDER_ID)) {
            statement.setLong(1, orderId); // Bind the key as an integer.
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    events.add(new Event(
                            rows.getLong("id"),
                            rows.getLong("order_id"),
                            rows.getObject("occurred_at", OffsetDateTime.class),
                            rows.getString("event_type")));
                }
            }
        }

        return List.copyOf(events);
    }

    public record Event(
            long id,
            long orderId,
            OffsetDateTime occurredAt,
            String eventType) {
    }
}
```

```java
package com.example.checkout;

import java.sql.SQLException;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutLookupApplication implements CommandLineRunner {

    private final CheckoutEventLookup lookup;

    public CheckoutLookupApplication(CheckoutEventLookup lookup) {
        this.lookup = lookup;
    }

    public static void main(String[] arguments) {
        SpringApplication.run(CheckoutLookupApplication.class, arguments);
    }

    @Override
    public void run(String... arguments) throws SQLException {
        var events = lookup.findByOrderId(4243L);
        System.out.printf("Found %d checkout events%n", events.size());
    }
}
```

With the seed data, the runner prints `Found 30 checkout events` whether or not the index exists. That is an important property: adding an ordinary index changes the execution options, not which rows satisfy the query. To learn which option PostgreSQL chose, inspect the plan, not the Java result.

**Key points**
- `CREATE INDEX` builds a persistent structure and makes it available to later queries.
- The driver sends SQL and a typed value; PostgreSQL chooses the scan.
- An index can change the work required to return the same rows.

## Under the Hood

Follow one call to `findByOrderId(4243L)` in which PostgreSQL chooses an ordinary `Index Scan`. That is one possible plan, not a requirement. The build has already stored the tree on disk. At query time PostgreSQL creates or reuses a plan, sets up the scan, and walks the existing tree.

```mermaid
sequenceDiagram
    participant J as Java
    participant P as PG backend
    participant B as B-tree
    participant H as Heap
    J->>P: Send query and 4243
    P->>P: Plan or reuse plan
    P->>B: Initialize index scan
    loop Until the B-tree reports end of scan
        P->>B: Request next candidate TID
        B-->>P: Return candidate TID or end of scan
        opt Candidate TID returned
            P->>H: Look up row version using TID and snapshot
            H-->>P: Return visible row or no visible version
            opt Visible row found
                P-->>J: Emit result row
            end
        end
    end
```

1. **Java** sends the query and `4243` to the **PG backend**, the PostgreSQL process that handles this database session. This JDBC call is synchronous: the calling Java thread waits for the database response.
2. The **PG backend** plans the statement or reuses a plan. The planner compares estimated work, including how many rows it expects to match and how it expects to access the pages.
3. The **PG backend** initializes the **B-tree** scan. On the first request for a candidate, the access method descends to the first leaf position that could match. Later requests advance the existing scan rather than starting a new descent for each match.
4. The **B-tree** returns a candidate **tuple identifier**, or **TID**, or reports that the scan is exhausted. A TID consists of a heap block number and an item number within the block.
5. For each candidate, the **PG backend** uses the TID to look for a row version in the **Heap**. The query’s **snapshot** determines which version, if any, is visible.
6. The **PG backend** emits a result row when it finds a visible match and continues requesting candidates until the index scan is exhausted. JDBC exposes the result rows through `ResultSet`, and the lookup builds the `Event` records.

### How PostgreSQL picks the route

The PostgreSQL planner doesn’t run the query once to see which scan wins. It estimates the fraction of rows that match, called **selectivity**. Statistics from `ANALYZE` include common values and their estimated frequencies. The planner can use those statistics, when it knows the search value, to distinguish a common value such as `1` from a rare value such as `4243`.

It then compares the estimated cost of the available paths. Reading most heap pages through an index may mean loading the index and visiting a large part of the heap in an inconvenient order. Reading the heap in page order can do less total work. For a rare value, the heap work you avoid usually matters more than the cost of descending the tree.

A JDBC `PreparedStatement` does not guarantee a new, value-specific plan on every call. PostgreSQL can make a **custom plan** using a supplied parameter value or reuse a **generic plan** that does not depend on that value. If different orders have very different event counts, that distinction can matter when a literal query in `psql` behaves differently from the application.

### How the tree finds the first match

An ordinary index scan uses PostgreSQL’s `index_getnext_slot` function to get rows through the index. The index access interface dispatches to the B-tree implementation’s `btgettuple` function for candidate references. For the initial keyed search, the B-tree code uses `_bt_search` to descend to a leaf.

Pages above the leaves hold separator keys and references to child pages. Each separator helps the search choose a child whose key range could contain `4243`. A page can point to many children, so the number of levels can stay small even when the number of entries grows. The scan need not read every page at each level; it follows one route down, moving right when necessary.

A leaf data tuple associates a key with one or more heap TIDs. PostgreSQL can represent repeated keys with a **posting list**, one stored key paired with multiple TIDs. A leaf page’s high key is navigation metadata, not a heap-row reference. The scan starts at the first matching position and advances through the equal keys. If the entries continue onto the next leaf, it follows the right link. Once it reaches a greater key, the equality scan is done.

Right links also let searches keep working while the tree changes. If an insert fills a page, PostgreSQL may **split** it, moving part of its key range to a new page on the right. A live page has a **high key** marking its upper boundary unless it is the rightmost page at its level. If a search lands on a page whose range no longer contains its key, it can use the boundary and right link to find the next page, even before the parent has been updated to point directly to it.

### Why the heap still matters

PostgreSQL uses **multiversion concurrency control**, or **MVCC**: updates can leave multiple physical versions of a row so different snapshots can see the version appropriate to them. A normal B-tree entry doesn’t say whether a row version is visible to this query. The access code follows the TID to the heap and checks visibility there. The TID’s item number identifies an entry in the page’s item directory, not a byte offset or a permanent row identity.

PostgreSQL keeps recently used table and index pages in **shared buffers**, a memory area available to database processes. When the backend needs a page, it checks those buffers. A missing page has to be brought in, but the operating system may already have it cached. Even with a cached index root, visits to scattered heap pages can require reads if those pages are missing from shared buffers. The same visits can be shared-buffer hits on a later run. The same plan can therefore take different amounts of time on successive runs.

### See It Yourself

Repeat the baseline query after the index build. Depending on costs and statistics, you may see a plain `Index Scan` or another path. The point is to compare the plans and page activity, not to make your output match a transcript.

```sql
SHOW block_size;

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, order_id, occurred_at, event_type
FROM checkout_event
WHERE order_id = 4243;

SELECT ctid, order_id
FROM checkout_event
WHERE order_id = 4243
LIMIT 3;
```

`ctid` shows the physical address of a returned row version. It can change when the row changes; the application should use `id` for identity. In `EXPLAIN`, a shared buffer hit means PostgreSQL found a page in shared buffers. A shared read means PostgreSQL brought a page into those buffers, not necessarily that it fetched the page from physical storage.

If the default plan uses a different scan and you want to observe the plain path, discourage the alternatives for one scratch transaction. These settings are for demonstration, not a fix to put in the application.

```sql
BEGIN;
SET LOCAL enable_bitmapscan = off;
SET LOCAL enable_seqscan = off;

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, order_id, occurred_at, event_type
FROM checkout_event
WHERE order_id = 4243;

ROLLBACK;
```

**Key points**
- The planner estimates the work; the executor finds and checks the rows.
- The B-tree narrows the search to candidate TIDs; the normal index scan still checks heap visibility.
- The tree can be cheap to search while visits to scattered heap pages dominate the cost.

## Production Costs and Failure Modes

Look up `1` next. With this seed, the result has 60,000 rows, and matches are scattered through the heap. Even if the index finds every matching key quickly, fetching, transferring, and turning that many rows into Java objects still costs work. If the panel never needs that many rows, an index is not a substitute for fixing what the panel asks for.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, order_id, occurred_at, event_type
FROM checkout_event
WHERE order_id = 1;
```

PostgreSQL has a middle route between an ordinary index scan and a sequential scan. A **bitmap scan** collects candidate locations from the index before visiting the heap. PostgreSQL can then group visits by heap page, rather than following one index entry at a time to whatever page it names. A bitmap uses memory and adds setup work, but grouping helps when matching rows are scattered.

```mermaid
flowchart TD
    Estimate["Estimate matching rows and pages"]
    Estimate --> Few["Consider an ordinary index scan"]
    Estimate --> Group["Consider a bitmap scan"]
    Estimate --> Most["Consider a sequential scan"]
```

1. **Estimate matching rows and pages** is the planner’s input to the comparison. No fixed percentage tells PostgreSQL which path to use.
2. **Consider an ordinary index scan** when reaching a small number of heap pages through the tree looks cheaper than collecting candidates first or scanning the table.
3. **Consider a bitmap scan** when using the index to find candidates and grouping their heap visits is likely to pay for the extra setup.
4. **Consider a sequential scan** when the index route would visit much of the heap anyway. If PostgreSQL chooses this path, it does not mean the index is broken.

The next cost appears on the write path. An insert must add entries to the applicable indexes as well as write the heap row. That consumes cache space and generates **write-ahead log** records, or **WAL**, which PostgreSQL uses to recover changes after a crash. A full index page can split, which adds page changes. Under concurrent inserts, writers targeting the same leaf can also wait for one another’s page changes.

Not every update adds new index entries. A **heap-only tuple update**, or **HOT update**, can avoid that work. In this schema, changing only `event_type` can qualify if the new row version fits on the same heap page. Changing `order_id` cannot take that shortcut because the search key changed. Old versions and obsolete index entries may need cleanup after no active snapshot needs them. A long-lived snapshot can delay that cleanup.

```sql
UPDATE checkout_event
SET event_type = 'REVIEWED'  -- Unindexed here; the update may qualify for HOT.
WHERE id = 1;
```

The build itself also has a production cost. If writers must keep running, use the following **instead of** the normal build when deploying to a live database that does not yet have this index. `CONCURRENTLY` allows normal writes during the build, but still scans the table twice, can wait for other transactions, and consumes resources while serving traffic. Run it outside an explicit transaction block.

```sql
CREATE INDEX CONCURRENTLY checkout_event_order_id_idx
    ON checkout_event USING btree (order_id);
```

A failed concurrent build can leave an invalid index. PostgreSQL won’t use that index for queries, but the leftover structure can still impose write work. Check the database catalog, which is PostgreSQL’s own metadata, before treating a matching index name as proof of a successful rollout.

```sql
SELECT index_class.relname AS index_name,
       index_state.indisvalid AS valid_for_queries
FROM pg_index AS index_state
JOIN pg_class AS index_class
  ON index_class.oid = index_state.indexrelid
WHERE index_state.indrelid = 'checkout_event'::regclass;
```

**Key points**
- A common key and a rare key can justify different paths through the same table.
- Every additional index takes storage and adds maintenance to at least some writes.
- A concurrent build avoids blocking normal writes, not the cost of doing the build.

## What a B-Tree Index Is NOT

### A copy of each row

The `order_id` index does not contain `event_type` or `occurred_at`. The activity query asks for those values, so PostgreSQL still needs the heap. A narrower query can be different: an **index-only scan** is a scan that can get the requested values from the index, though it may still visit the heap to check visibility.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT order_id  -- All values this query needs are in the B-tree.
FROM checkout_event
WHERE order_id = 4243;
```

The **visibility map** is a separate structure that records, for each heap page, whether PostgreSQL knows all its tuples are visible to all transactions. An index-only scan can consult this map instead of visiting the heap when the page is marked **all-visible**. Writes can clear that mark, so a query on an actively updated table may still do many heap fetches even with an `Index Only Scan` in the plan.

```mermaid
flowchart TD
    Values{"Can the index supply all needed values?"}
    Values -->|"No"| Heap["Use a plan that reads heap rows"]
    Values -->|"Yes"| Plan{"Did the planner choose an index-only scan?"}
    Plan -->|"No"| Heap
    Plan -->|"Yes"| Map{"Is the candidate's heap page marked all-visible?"}
    Map -->|"Yes"| Index["Return values from index"]
    Map -->|"No"| Visible{"Does the heap visibility check find a visible row?"}
    Visible -->|"Yes"| Index
    Visible -->|"No"| Skip["Skip candidate"]
```

1. **Can the index supply all needed values?** checks whether this B-tree covers the query. Coverage makes an index-only scan possible, but the planner may still choose a plan that reads heap rows.
2. In an index-only scan, check the visibility map for each candidate’s heap page.
3. If the page is marked all-visible, return the values from the index without visiting the heap page.
4. Otherwise, check visibility in the heap. If a visible row is found, return the values from the index; if not, skip the candidate.

### A shortcut through any expression

A B-tree on `order_id` orders integers. Casting the column to text asks PostgreSQL to compare the result of a different expression. The ordinary integer index does not give it a direct lookup for that condition. If the application receives an order ID as text, validate and convert the input in Java, then bind the integer as the lookup does.

```sql
-- Wrong: this asks for text equality on an expression of the column.
SELECT id, event_type
FROM checkout_event
WHERE order_id::text = '4243';

-- Right: compare the indexed integer key using integer equality.
SELECT id, event_type
FROM checkout_event
WHERE order_id = 4243;
```

The lesson is not to avoid every expression. It is to compare the stored and indexed key directly when that expresses what you mean. If text comparison is genuinely required, it is a different query requirement, not a reason to expect the integer B-tree to do text search.

### A promise of result order

A B-tree has an internal key order, but SQL does not guarantee the order of result rows without `ORDER BY`. A bitmap scan may fetch candidates grouped by heap page. A future sequential scan may return them in another order. If the activity panel promises chronological order, state it in the query.

```sql
-- Wrong for a chronological panel: the result order is unspecified.
SELECT id, occurred_at, event_type
FROM checkout_event
WHERE order_id = 4243;

-- Right: the event ID breaks ties between equal timestamps.
SELECT id, occurred_at, event_type
FROM checkout_event
WHERE order_id = 4243
ORDER BY occurred_at, id;
```

The index can still help find this order’s rows. This particular index does not sort them by `occurred_at`, so finding the rows and ordering them remain separate pieces of work. Measure the query with the `ORDER BY` it actually needs.

**Key points**
- An index-only scan depends on both the values available in the index and heap visibility.
- Comparing the indexed key directly gives the planner a usable B-tree search condition.
- Only `ORDER BY` promises a result order.

## Putting It All Together

The checkout change is small: add a B-tree on `order_id`, keep the JDBC query parameter typed, and compare the plans. The release decision is larger. Does this index reduce the work of the activity lookup enough to justify what it adds to inserts, maintenance, storage, and deployment?

```mermaid
flowchart TD
    Capture["Capture the real query"] --> Base["Measure rare and common keys"]
    Base --> Trial["Test the B-tree"]
    Trial --> Compare{"Is the trade-off worth it?"}
    Compare -->|"Yes"| Keep["Deploy and measure again"]
    Compare -->|"No"| Revisit["Keep baseline or change query"]
```

1. **Capture the real query** means taking the selected columns, comparisons, parameter types, and any required ordering from the Java application.
2. **Measure rare and common keys** gives you a baseline for different amounts of matching data. Here, start with `4243` and `1`.
3. **Test the B-tree** means building the candidate on representative data and repeating those queries. Compare estimated rows with actual rows, and check whether the new plan touches fewer pages.
4. **Is the trade-off worth it?** asks whether the read benefit survives under realistic traffic and whether writers can afford the extra work.
5. If yes, **Deploy and measure again**. Track read latency and write throughput under comparable load; a faster isolated lookup does not guarantee a faster service.
6. If no, **Keep baseline or change query**. A sequential scan may be appropriate, or the application may be asking for more data than the screen needs.

Recheck the decision as the workload changes. An order that used to have a handful of events can become an outlier, and traffic can shift toward a value that the original test barely exercised. A good index is not one that appears in every plan. It is one that gives PostgreSQL a cheaper route for queries that need it, at a cost the rest of the workload can afford.

**Key points**
- Test the application’s real SQL with representative parameter values.
- Compare actual rows, page activity, and service latency; don’t grade a plan by its scan name.
- Keep an index when its read benefit pays for its build, storage, and write costs.
