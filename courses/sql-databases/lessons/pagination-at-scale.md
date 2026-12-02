# Pagination at Scale

At 9 a.m., a support agent opens the order history for tenant `42`. The newest 50 orders arrive quickly. An hour later, the same agent is still working backward through the history. The screen asks for 50 rows again, but this time it tells PostgreSQL to skip 100,000 first.

The index is already in place. It lets PostgreSQL read orders in the right order, but it does not tell the database which visible row is number 100,001. The database still has to walk past the rows the agent will never see.

Meanwhile, new orders arrive. If one gets inserted at the front between requests, every later position shifts by one. The next page can repeat the last order from the previous page. A deletion before the boundary can shift positions the other way and cause an order to be missed.

The agent was never asking for position 100,001. The agent was asking for the next 50 orders after the last one on the screen. The API can pass that last order’s timestamp and ID back to the database, which can use those values to find where to resume.

**Keyset pagination fetches each page by comparing its ordered key values with a boundary from the previous page instead of skipping a count of rows.**

## Start With the Order

A *page* is a bounded batch of results. An *offset* is the number of matching rows to discard before returning that batch. A *cursor*, in this lesson, is a value the client sends back to identify where to resume. It is not an open database cursor, and the server does not keep a database connection checked out while the agent reads the page.

For an order history, “newest first” is not a complete ordering rule. Several orders can share the same `created_at`, even if the column stores fractional seconds. Use `ORDER BY created_at DESC, id DESC`. The unique ID is a *tie-breaker*: when timestamps match, it determines which order comes first. Together the two fields give every row a unique position within this query’s order.

```mermaid
flowchart LR
    Head["1012 at 10:00"] --> Tail["1011 at 10:00"]
    Tail --> Boundary["Cursor at 10:00 and 1011"]
    Boundary --> Tie["1010 at 10:00"]
    Tie --> Older["1009 at 09:59"]
```

1. **1012 at 10:00** appears first because, among orders at `10:00`, the larger ID sorts first.
2. **1011 at 10:00** is the second and last displayed order when the page size is two.
3. **Cursor at 10:00 and 1011** records both values from that last displayed order.
4. **1010 at 10:00** qualifies for the next page because its timestamp matches and its ID is lower.
5. **1009 at 09:59** qualifies because its timestamp is earlier. The ID does not decide the comparison when timestamps differ.

The table below makes the ordering columns non-null. This matters because an SQL comparison involving `NULL` can yield unknown rather than true or false. A *B-tree index* is a sorted lookup structure. This one groups entries by tenant, then puts each tenant’s orders in the order the feed needs.

```sql
CREATE TABLE orders (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    total_cents bigint NOT NULL CHECK (total_cents >= 0)
);

CREATE INDEX orders_tenant_feed_idx
    ON orders (tenant_id, created_at DESC, id DESC);
```

The first page has no boundary. This query asks for 51 rows to display up to 50. The extra row is evidence that another page exists at the time of the query.

```sql
SELECT id, created_at, total_cents
FROM orders
WHERE tenant_id = 42
ORDER BY created_at DESC, id DESC
LIMIT 51;
```

The continuation query uses a *row comparison*: PostgreSQL compares the fields from left to right and uses the first unequal pair to decide the result. With non-null fields, the predicate below means “created earlier, or created at the same time with a smaller ID.” The strict `<` excludes the boundary row itself. Using only `created_at < ...` would incorrectly drop the remaining orders with the same timestamp.

```sql
SELECT id, created_at, total_cents
FROM orders
WHERE tenant_id = 42
  AND (created_at, id) <
      (TIMESTAMPTZ '2026-11-30 10:00:00+00', 1011) -- Keep both keys.
ORDER BY created_at DESC, id DESC
LIMIT 51;
```

This predicate matches an ordering where both fields are descending. Do not copy it for `ORDER BY created_at DESC, id ASC`: in that order, a tied timestamp must continue with a *larger* ID. The comparison rule and the index need to match the order you actually offer.

**Key points**
- Finish the ordering with a unique tie-breaker.
- Store every ordering value in the cursor, at its original precision.
- Make the continuation comparison strict and consistent with the sort directions.

## Build the Java Read Path

The database should filter, order, and limit the rows. Java should validate the requested size, bind the tenant and cursor values, and decide whether to return another cursor. For this endpoint, a direct SQL query is useful: you can see the boundary and the limit without inferring them from a repository method name. The example uses Spring’s `JdbcClient`, which executes SQL through JDBC, Java’s database access API.

A *row mapper* turns one JDBC result row into a Java value. Here it reads the timestamp as `OffsetDateTime` and converts it to `Instant`, a point on the UTC timeline. The repository binds that instant back as an `OffsetDateTime` in UTC. It preserves the full timestamp: truncating to epoch milliseconds can move the boundary earlier and skip unread rows in this descending feed.

```mermaid
flowchart TD
    Request["Tenant, size, optional cursor"] --> Check["Validate page size"]
    Check --> Choice{"Cursor present"}
    Choice -->|No| First["First-page SQL"]
    Choice -->|Yes| Next["Continuation SQL"]
    First --> Fetch["Fetch up to size plus one"]
    Next --> Fetch
    Fetch --> Result["Rows and optional next cursor"]
```

1. **Tenant, size, optional cursor** arrives at the repository. The caller has already derived the tenant from an authorized request and decoded any cursor.
2. **Validate page size** rejects values outside `1` to `100` before running SQL.
3. **Cursor present** separates the two query shapes so the first page needs no artificial boundary.
4. **First-page SQL** filters by tenant and starts at the newest order.
5. **Continuation SQL** filters by the same tenant and adds the strict boundary comparison.
6. **Fetch up to size plus one** maps the matching rows and reads at most one more than the caller asked to display.
7. **Rows and optional next cursor** contains only the displayed rows. If an extra row exists, the cursor comes from the *last displayed row*, not the extra one.

The distinction in step 7 is easy to miss. If the database returns orders `1012`, `1011`, and `1010` for a page of size two, display `1012` and `1011` and continue after `1011`. A cursor built from `1010` would exclude `1010` from the next query even though the user has not seen it.

```java
package com.example.orders;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;

import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderFeedRepository {

    private static final String FIRST_PAGE = """
            SELECT id, created_at, total_cents
            FROM orders
            WHERE tenant_id = :tenantId
            ORDER BY created_at DESC, id DESC
            LIMIT :rowLimit
            """;

    private static final String NEXT_PAGE = """
            SELECT id, created_at, total_cents
            FROM orders
            WHERE tenant_id = :tenantId
              AND (created_at, id) < (:beforeTime, :beforeId)
            ORDER BY created_at DESC, id DESC
            LIMIT :rowLimit
            """;

    private static final RowMapper<OrderRow> ORDER_ROW = (result, rowNumber) ->
            new OrderRow(
                    result.getLong("id"),
                    result.getObject("created_at", OffsetDateTime.class).toInstant(),
                    result.getLong("total_cents"));

    private final JdbcClient jdbcClient;

    public OrderFeedRepository(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    public FeedPage findPage(long tenantId, int size, Optional<Cursor> after) {
        if (size < 1 || size > 100) {
            throw new IllegalArgumentException("Page size must be between 1 and 100");
        }

        JdbcClient.StatementSpec statement = jdbcClient
                .sql(after.isPresent() ? NEXT_PAGE : FIRST_PAGE)
                .param("tenantId", tenantId)
                .param("rowLimit", size + 1);

        after.ifPresent(cursor -> statement
                .param("beforeTime", cursor.createdAt().atOffset(ZoneOffset.UTC))
                .param("beforeId", cursor.id()));

        List<OrderRow> fetched = statement.query(ORDER_ROW).list();
        List<OrderRow> displayed = List.copyOf(
                fetched.subList(0, Math.min(fetched.size(), size)));

        Optional<Cursor> next = Optional.empty();
        if (fetched.size() > size) {
            OrderRow last = displayed.getLast(); // Do not use the lookahead row.
            next = Optional.of(new Cursor(last.createdAt(), last.id()));
        }

        return new FeedPage(displayed, next);
    }

    public record OrderRow(long id, Instant createdAt, long totalCents) {}

    public record Cursor(Instant createdAt, long id) {}

    public record FeedPage(List<OrderRow> rows, Optional<Cursor> next) {}
}
```

This repository deliberately does not compute a total. Showing “page 2 of 8,400” introduces a separate question: how many rows match? For a feed, the useful answer is usually whether there was another row when the query ran. If there are exactly 50 remaining rows for a page size of 50, the repository returns them without a next cursor. If a later continuation returns no rows, the client stops; the remaining matches may have been deleted since the cursor was issued.

**Key points**
- Fetch one extra row to detect continuation without counting the result set.
- Take the cursor from the last displayed row, not the extra row.
- Bind typed SQL parameters and preserve timestamp precision.

## Under the Hood

Start at `statement.query(ORDER_ROW).list()`. The result mapping comes at the end of the read path. The important performance decision happens earlier, when PostgreSQL decides whether it can use the boundary to start reading close to the next result.

When the application creates the repository, Spring supplies its `JdbcClient`. The repository holds that client and the query templates; it does not hold a prepared statement or a connection. When you create `orders_tenant_feed_idx`, PostgreSQL builds a persistent index. Subsequent writes maintain it. Neither starting the Java application nor fetching a page rebuilds it.

```mermaid
sequenceDiagram
    participant Repo as Repo
    participant Spring as Spring JDBC
    participant Driver as JDBC driver
    participant DB as PostgreSQL
    participant Index as B-tree
    Repo->>Spring: Supply SQL, parameter values, and row mapper
    Spring->>Driver: Prepare, bind, and execute
    Driver->>DB: Submit query with parameters, sending SQL text if needed
    DB->>Index: Seek to tenant boundary
    Index-->>DB: Yield ordered row references
    DB-->>Driver: Return bounded visible rows
    Driver-->>Spring: Expose JDBC result set
    Spring-->>Repo: Return mapped order rows
```

1. **Repo** calls **Spring JDBC** with SQL, parameter values, and the mapper. The boundary is supplied as data rather than interpolated into the SQL.
2. **Spring JDBC** obtains a connection through the configured `DataSource`, reusing a transaction-bound connection when applicable. It creates a `PreparedStatement`, binds the parameters, and executes it through the **JDBC driver**.
3. The **JDBC driver** submits the query with its parameter values to **PostgreSQL**. If it reuses a server-side prepared statement on that connection, it can execute it without resending the SQL text. Server-side reuse is not required.
4. **PostgreSQL**, when it chooses the intended index scan, asks the **B-tree** for the first entry in the tenant’s qualifying range on the far side of the cursor.
5. **B-tree** yields ordered row references to **PostgreSQL**. The executor reads the table rows for this query because `total_cents` is not stored in the index. It checks which row versions the query can see and stops once the limit is satisfied, or the range runs out.
6. **PostgreSQL** sends the bounded result to the **JDBC driver**. It does not send all the earlier orders for Java to discard.
7. **JDBC driver** exposes the rows through a `ResultSet` to **Spring JDBC**.
8. **Spring JDBC** runs the mapper for each result row and returns the mapped list to **Repo**. JDBC resources are cleaned up as the operation finishes; a connection bound to a surrounding transaction remains with that transaction.

The Java call is synchronous: the calling thread waits on the database operation and runs the row mapping. If the `DataSource` is backed by a pool and no connection is available, the call can also wait to borrow one. The server executes the query in a PostgreSQL backend process. An expensive request can therefore occupy both a database connection and an application request while other requests queue.

The *planner* chooses an execution strategy. It can recognize the tenant equality and the row comparison as index conditions and see that the index already provides the requested order. The *executor* follows the chosen plan. In a multilevel B-tree, internal pages guide the scan to a starting leaf page. A single-page B-tree’s root is itself a leaf. Leaf pages contain sorted entries and references to table rows. The executor descends to the relevant part of the index rather than counting entries from the newest order. It then walks forward through the matching range in the index’s order.

Each query reads under a *snapshot*, which determines which row versions are visible. A sorted index does not make every entry visible. Entries can refer to row versions the query must ignore, and additional predicates can reject rows after the index lookup. `LIMIT 51` caps the number of rows returned, not the number of index entries visited. A selective filter that is absent from the index can make even a keyset query scan a long stretch to find 51 matches.

By contrast, on the deep-offset plan the executor starts at the beginning of the matching range. The limit operation consumes and discards the first 100,000 qualifying rows before returning the next batch. An index can eliminate sorting in both plans. Only the continuation predicate lets the scan start near the desired boundary.

### See It Yourself

Run the two statements against representative development data with more than 100,000 orders for tenant `42`. Use a real timestamp and ID from near the same depth for the second statement. `EXPLAIN (ANALYZE, BUFFERS)` executes each query and reports the plan, actual row counts, and buffer activity.

```sql
-- Deep offset: discard the first 100,000 matching rows.
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, created_at, total_cents
FROM orders
WHERE tenant_id = 42
ORDER BY created_at DESC, id DESC
LIMIT 51 OFFSET 100000;

-- Keyset: substitute a boundary from the same part of the feed.
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, created_at, total_cents
FROM orders
WHERE tenant_id = 42
  AND (created_at, id) <
      (TIMESTAMPTZ '2026-11-30 10:00:00+00', 1011)
ORDER BY created_at DESC, id DESC
LIMIT 51;
```

Look below the `Limit` node. On the intended offset plan, the underlying scan supplies the skipped rows as well as the returned rows. On the intended keyset plan, look for the boundary in `Index Cond`. If it appears only under `Filter`, the scan may read and discard entries before it finds the next page. Compare actual rows and buffers as well as elapsed time. Repeated runs can warm the cache, and a small table may reasonably get a different plan.

**Key points**
- The read becomes cheaper when the boundary is an index condition, not merely a filter.
- An index that supplies the right order does not make a deep offset cheap.
- Check rows and buffers in the actual plan; `LIMIT` is not a bound on database work.

## Make Continuation Safe in Production

A cursor at an HTTP boundary is commonly sent as a token: an encoded value the client returns without interpreting. Include a version, the exact timestamp and ID, and the query scope: tenant, active filters, and sort order. Bind those fields to the token with a message authentication code, such as HMAC, which lets the server detect changes using a secret key. Base64 encoding alone does not detect tampering, and a signed token does not hide its contents.

```mermaid
flowchart TD
    Request["Continuation request"] --> Validate{"Token valid for query"}
    Validate -->|No| Error["Reject cursor"]
    Validate -->|Yes| Query["Query authorized tenant"]
    Query --> More{"Lookahead row present"}
    More -->|No| Stop["Return rows without cursor"]
    More -->|Yes| Continue["Return rows and signed cursor"]
```

1. **Continuation request** carries a token and the requested query context. The server separately establishes the caller’s authorized tenant.
2. **Token valid for query** checks the token’s integrity, version, and scope against the current request before it becomes a SQL boundary.
3. **Reject cursor** returns a client error for an invalid or mismatched token rather than silently restarting at the first page.
4. **Query authorized tenant** keeps the tenant predicate in SQL. The token does not give the caller access to a tenant.
5. **Lookahead row present** tests whether the query returned more rows than the display size.
6. **Return rows without cursor** signals that this query found no further row, including when the page itself is empty.
7. **Return rows and signed cursor** encodes the boundary from the last displayed row and binds it to the query the client is continuing.

Keep sort keys immutable for the lifetime of a feed item. With per-request reads and a descending order, a newly inserted order that sorts *before* the boundary will not appear on the next page. Refreshing the first page can show it. A newly inserted order that sorts *after* the boundary can appear later in the same walk. Deleting the boundary row does not invalidate the cursor: the predicate compares literal values, not a row that must still exist.

If an already displayed order moves from before the boundary to after it, the user can see it again. If an unread order moves the other way, the user may miss it. Membership can also change when a filter depends on a mutable field such as order status. Keyset pagination prevents the positional shift caused by inserts or deletes before an unchanged boundary; it does not freeze the dataset.

Going backward requires more than changing `<` to `>`. Use the *first* displayed row as the boundary, invert both sort directions, take the nearest rows on that side, then reverse the displayed batch in Java. If you switch to `>` but keep the SQL order descending, the database starts at the newest end of the matching range and can skip the immediately preceding page.

```sql
-- Wrong: returns the newest rows on the newer side of the boundary.
SELECT id, created_at, total_cents
FROM orders
WHERE tenant_id = 42
  AND (created_at, id) >
      (TIMESTAMPTZ '2026-11-30 10:00:00+00', 1010)
ORDER BY created_at DESC, id DESC
LIMIT 51;

-- Right: reads nearest newer rows first, then looks one row farther.
SELECT id, created_at, total_cents
FROM orders
WHERE tenant_id = 42
  AND (created_at, id) >
      (TIMESTAMPTZ '2026-11-30 10:00:00+00', 1010)
ORDER BY created_at ASC, id ASC
LIMIT 51;
```

For the second query, remove the lookahead row *before* reversing. Return the batch in the same newest-first order as every other page. PostgreSQL can scan the feed’s B-tree in the opposite direction; the tenant equality keeps the scan within one tenant’s range. If the interface only offers “load older,” omit the backward path rather than maintaining another token direction and another set of edge cases.

Watch page latency, returned row counts, and connection-pool wait time on large tenants. A new filter can change how much of the index a page scans. An extra index can improve that filtered path, but every index adds storage and write work. Build for query shapes you actually support, then compare the plans and read costs before and after a change.

**Key points**
- Bind a cursor to its query, but authorize the request independently.
- Keep ordering keys immutable and document what concurrent changes can do.
- For a previous page, invert the comparison and order, trim, then reverse.

## What Keyset Pagination Is NOT

```mermaid
flowchart TD
    Need["Reader request"] --> Next["Continue from an order"]
    Need --> Jump["Jump to page 200"]
    Need --> Freeze["Export one fixed result"]
    Need --> Join["Show orders with all items"]
    Next --> Keyset["Use a keyset boundary"]
    Jump --> Position["Choose a positional strategy"]
    Freeze --> Snapshot["Choose a snapshot strategy"]
    Join --> Parents["Page orders before items"]
```

1. **Reader request** identifies what the caller wants to accomplish, not just how many rows to return.
2. **Continue from an order** leads to **Use a keyset boundary**, because the last displayed order already gives the query a starting point.
3. **Jump to page 200** leads to **Choose a positional strategy**, because a page number contains no ordering key.
4. **Export one fixed result** leads to **Choose a snapshot strategy**, because separate page requests do not share a fixed view by default.
5. **Show orders with all items** leads to **Page orders before items**, because joining to items changes what a result row represents.

### Not a Jump to Page 200

A cursor does not tell you how many rows precede it, and a page number does not tell you which timestamp and ID mark its boundary. If direct page jumps are important and the result set is small or the maximum depth is bounded, offset is a reasonable choice. For a large history, consider asking what the number is meant to help the user find. A date range or an order lookup can take the agent to the desired region without making the server skip thousands of rows.

### Not a Fixed Snapshot

In PostgreSQL’s default `READ COMMITTED` isolation level, successive statements can see different committed data. Separate HTTP requests do not share a database transaction simply because they pass the same cursor. For a fixed export, use a job with an explicit consistency strategy. For example, one bounded read-only `REPEATABLE READ` transaction can read all batches against one snapshot while streaming an export. Do not keep that transaction open between interactive page clicks: it holds a connection and can keep old row versions from being cleaned up.

### Not a Limit on Joined Parents

If you join orders to order items, one order can produce many result rows. A limit on joined rows might return only part of an order’s items and fewer distinct orders than requested. Assuming `order_items.order_id` references `orders.id`, the two shapes below show where the limit belongs.

```sql
-- Wrong: this limits joined rows, not orders.
SELECT ord.id, ord.created_at, item.id AS item_id
FROM orders AS ord
LEFT JOIN order_items AS item ON item.order_id = ord.id
WHERE ord.tenant_id = 42
ORDER BY ord.created_at DESC, ord.id DESC, item.id
LIMIT 50;

-- Right: choose at most 50 orders before expanding their items.
WITH page_orders AS (
    SELECT id, created_at
    FROM orders
    WHERE tenant_id = 42
    ORDER BY created_at DESC, id DESC
    LIMIT 50
)
SELECT page.id, page.created_at, item.id AS item_id
FROM page_orders AS page
LEFT JOIN order_items AS item ON item.order_id = page.id
ORDER BY page.created_at DESC, page.id DESC, item.id;
```

For continuation, put the boundary inside `page_orders`. If you need lookahead, count distinct selected orders, not joined rows. With an ORM, avoid paginating a query that fetch-joins a collection and assuming the database will limit the parent set. Page the parent IDs first, then load the relevant items in a bounded follow-up query or with batch fetching. Preserve the order of the parent page explicitly: a follow-up `IN` predicate does not promise to return rows in the order of its input IDs.

**Key points**
- Use bounded offsets when direct page jumps are a real requirement.
- A continuation token is a position, not a snapshot.
- Limit parent rows before fetching a collection, and calculate lookahead in parents.

## Putting It All Together

For the support tool, ship the smallest contract that matches the work: “return the newest orders, then continue from the last one I saw.” Fix the order to `(created_at DESC, id DESC)`, cap the page size, and scope each request to the authorized tenant. The repository returns a list and an optional boundary; the HTTP layer turns that boundary into a token.

```mermaid
flowchart LR
    Open["Open order history"] --> First["Read first page"]
    First --> Show["Display returned orders"]
    Show --> Decide{"Next cursor present"}
    Decide -->|Yes| Older["Request older orders"]
    Older --> Show
    Decide -->|No| Stop["Stop paging"]
```

1. **Open order history** starts a new walk with a tenant and filter set, but no cursor.
2. **Read first page** selects the newest matching orders and reads one extra row to check for continuation.
3. **Display returned orders** shows only the requested batch, in newest-first order.
4. **Next cursor present** tells the client whether it can request another batch from the current boundary.
5. **Request older orders** sends the cursor with the same query scope. The server reads after that boundary and the client displays the returned orders.
6. **Stop paging** means the latest query found no further page. The user can refresh from the front to see newly arrived orders.

Before release, put three orders at the same timestamp and page through them two at a time. Assert that the third order appears first on the second page. Test a page with exactly the requested number of rows remaining, delete a boundary row between requests, and verify that a token for one tenant or filter cannot continue another query. These checks catch failures that a demo with unique timestamps and static data will miss.

Then measure on data deep enough to matter. Check that the continuation predicate appears in the index condition, inspect the buffers the query reads, and repeat the check with the filters your busiest tenants use. The success criterion is not a promised latency number. It is that moving deeper into the feed does not, by itself, require the database to replay the earlier pages.

**Key points**
- Design the API around continuing an ordered result, not numbering it.
- Verify equal timestamps, deleted boundaries, and query-scope mismatches.
- Confirm that deep continuation starts near the cursor on representative data.
