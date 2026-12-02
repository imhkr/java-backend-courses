# Normalisation and Denormalisation

At 09:00, a support agent changes a customer's name from Mina Shah to Mina Rao. At 09:05, the orders screen still shows Mina Shah on some orders. The application stores the customer's name on every order line, and the rename changed only the most recent order.

The fix is not to update more rows. First, decide what each name means. The orders screen needs the customer's current name, but an issued invoice must keep the name printed when it was issued. If those two facts share a column, either the orders screen goes stale or the invoice changes when it shouldn't.

The team moves the current name to a customer table and gives the issued invoice its own name field. Orders now refer to customers by ID. A rename changes one row, and the screen gets the new name by matching that ID. An issued invoice keeps its original name.

Later, the customer order feed gets busy. To show each order's total, the database reads its lines and adds them up every time. The team keeps the lines as the source of truth but also stores the calculated total on the order. That saves work on reads and gives the write path a new job: keep the two representations in agreement.

**Normalisation organises tables around what determines each fact, while denormalisation intentionally stores another representation of a fact or calculation to make a specific operation cheaper.**

## Find Where Each Fact Belongs

A *key* is a set of columns that identifies a row. A *candidate key* is a key with no unnecessary columns; a *primary key* is the candidate key you choose as the table's main identifier. A *composite key* uses more than one column. In the order example, `order_id` identifies an order, but a line number such as `1` identifies a line only within an order. The line key is therefore `(order_id, line_no)`.

A *functional dependency* says that whenever two valid rows agree on one set of columns, they must also agree on another. Write `customer_id → customer_name` to say that a customer ID determines one current name at a given point in time. It does not mean the name can never change. It also does not mean the reverse holds: two customers can have the same name. Derive these rules from what the business permits, not from what happens to be unique in the current data.

Here is the original design. A foreign key, introduced in the replacement schema, will let one table refer to a row in another. This first version has no separate customer or order rows to refer to.

```sql
CREATE TABLE sales_line_flat (
    order_id bigint NOT NULL,
    line_no integer NOT NULL,
    customer_id bigint NOT NULL,
    customer_name text NOT NULL, -- Current name repeated on every line.
    product_id bigint NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
    PRIMARY KEY (order_id, line_no)
);

INSERT INTO sales_line_flat VALUES
    (410, 1, 7, 'Mina Shah', 23, 2, 1899),
    (410, 2, 7, 'Mina Shah', 61, 1, 1200),
    (411, 1, 7, 'Mina Shah', 23, 1, 1999);

UPDATE sales_line_flat
SET customer_name = 'Mina Rao'
WHERE order_id = 411; -- Leaves order 410 showing the old current name.
```

```mermaid
flowchart LR
    Flat["Flat sales line"] --> Customer["Customer: current name"]
    Flat --> Order["Order: customer ID"]
    Flat --> Line["Order line: quantity and agreed price"]
    Line --> Order
    Order --> Customer
```
1. Start at `Flat sales line`. Its key identifies a line, but the row also carries facts about the order and the customer.
2. Move the current name to `Customer: current name`. Customer `7` now has one place to change it.
3. Move the customer reference to `Order: customer ID`. All lines of order `410` belong to that order's customer.
4. Keep quantity and agreed price in `Order line: quantity and agreed price`. The same product can sell for `1899` cents on one line and `1999` cents on another.
5. Follow `Order line: quantity and agreed price` to `Order: customer ID` to find which order owns the line.
6. Follow `Order: customer ID` to `Customer: current name` to get the customer's current name without storing it on the line.

Three common *normal forms*, or rules about table structure, give you a way to diagnose the original design:

- **First normal form (1NF):** Use one value from the column's intended domain per row and column, not a repeating group. Don't put the order's line items in a comma-separated string. The flat table already uses one row per line, so it avoids that problem without solving the name problem.
- **Second normal form (2NF):** Start with 1NF and make sure every column outside the candidate keys depends on the whole of every candidate key, not just part of it. In the flat table, `order_id` alone determines `customer_id`, even though the key also includes `line_no`. Move that fact to the order.
- **Third normal form (3NF):** Start with 2NF and look for facts determined through a column that is not itself a key. In an order table keyed by `order_id`, storing both `customer_id` and the current `customer_name` leaves `order_id → customer_id → customer_name`. Move the current name to the customer. More precisely, for each nontrivial dependency, either the determining columns must identify a row or the determined column must belong to a candidate key. A dependency is nontrivial when it determines a column not already in the determining set.

The flat design has three failure modes, called *anomalies*. An update anomaly leaves contradictory names after a partial rename. An insert anomaly prevents you from recording a customer who hasn't placed an order without making up a line. A delete anomaly erases the only record of a customer's name if you delete their last line. Splitting the facts fixes all three. It doesn't fix every business rule: you still need to decide, for example, whether a customer may be deleted while orders refer to them.

**Key points**
- Write down what determines each fact before choosing tables.
- A flat table can satisfy 1NF and still have update, insert, and delete anomalies.
- Dependency rules come from business meaning, not from a sample of rows.

## Keep One Source of Truth

Put a fact in the table whose key determines it. A *foreign key* requires a non-null reference to match a row in the referenced table, which can be the same table. A *join* combines rows that match a condition, so the application can still read related facts together even though they're stored separately.

```sql
CREATE TABLE customer (
    customer_id bigint PRIMARY KEY,
    current_name text NOT NULL
);

CREATE TABLE sales_order (
    order_id bigint PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customer (customer_id),
    placed_at timestamptz NOT NULL
);

CREATE TABLE sales_order_line (
    order_id bigint NOT NULL REFERENCES sales_order (order_id),
    line_no integer NOT NULL CHECK (line_no > 0),
    product_id bigint NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
    PRIMARY KEY (order_id, line_no)
);

CREATE TABLE invoice (
    invoice_id bigint PRIMARY KEY,
    order_id bigint NOT NULL REFERENCES sales_order (order_id),
    issued_at timestamptz NOT NULL,
    billed_name text NOT NULL -- Name printed at issue time, not current name.
);
```

The example uses one currency and stores money in cents. `product_id` identifies the product sold; the product catalogue is outside this schema. The agreed `unit_price_cents` belongs to the line even if there is also a current catalogue price. Changing the catalogue must not change an earlier sale.

`billed_name` is a *snapshot*: a value captured at a particular event. On the day of issue it might equal `current_name`, but the two columns answer different questions. The schema names that distinction. It does not by itself make issued invoices immutable; the application and database permissions still need to prevent ordinary edits to issued records.

```sql
INSERT INTO customer VALUES (7, 'Mina Shah');

INSERT INTO sales_order VALUES
    (410, 7, TIMESTAMPTZ '2026-11-20 09:00:00+00'),
    (411, 7, TIMESTAMPTZ '2026-11-21 09:00:00+00');

INSERT INTO sales_order_line VALUES
    (410, 1, 23, 2, 1899),
    (410, 2, 61, 1, 1200),
    (411, 1, 23, 1, 1999);

INSERT INTO invoice (invoice_id, order_id, issued_at, billed_name)
SELECT 900, sales_order.order_id, TIMESTAMPTZ '2026-11-20 10:00:00+00',
       customer.current_name
FROM sales_order
JOIN customer USING (customer_id)
WHERE sales_order.order_id = 410;

UPDATE customer
SET current_name = 'Mina Rao'
WHERE customer_id = 7; -- Change the current fact in one place.

SELECT sales_order.order_id, customer.current_name, invoice.billed_name
FROM sales_order
JOIN customer USING (customer_id)
JOIN invoice USING (order_id)
WHERE sales_order.order_id = 410;
```

The query returns order `410`, current name `Mina Rao`, and billed name `Mina Shah`. Those are not contradictory values. They are answers to two different questions.

To show the order total, multiply the agreed price by the quantity on each line and sum the results. This example defines an order with no lines as having a total of zero. Casting to `numeric` before multiplying avoids doing the multiplication in `bigint`; the result is converted to `bigint` only after summing. An out-of-range total fails rather than silently changing value.

```sql
SELECT orders.order_id, customer.current_name,
       COALESCE(SUM(lines.quantity::numeric * lines.unit_price_cents), 0)::bigint
           AS total_cents
FROM sales_order AS orders
JOIN customer ON customer.customer_id = orders.customer_id
LEFT JOIN sales_order_line AS lines ON lines.order_id = orders.order_id
WHERE orders.order_id = 410
GROUP BY orders.order_id, customer.current_name;
```

```mermaid
flowchart LR
    Request["Order details"] --> Order["Order 410"]
    Order --> Customer["Customer 7"]
    Order --> Lines["Lines for order 410"]
    Customer --> Result["Mina Rao and 4998 cents"]
    Lines --> Result
```
1. `Order details` asks for an order by ID. `Order 410` provides the customer ID and the key for finding its lines.
2. `Order 410` joins to `Customer 7` to read the current name, `Mina Rao`.
3. `Order 410` also joins to `Lines for order 410`. The left join preserves the order even if it has no lines.
4. `Customer 7` supplies the name for `Mina Rao and 4998 cents`.
5. `Lines for order 410` supply the rest of `Mina Rao and 4998 cents`: two units at `1899` cents and one at `1200` cents. Without lines, `SUM` returns `NULL` and `COALESCE` substitutes zero.

A good split lets you reconstruct the facts you meant to keep. That's the idea of a *lossless decomposition*: joining the new tables reconstructs the original valid facts without inventing combinations. Here, each line joins to exactly one order, which joins to exactly one customer. If existing rows disagree about an order's customer, or about a customer's current name, don't pick a winner with `MAX` just to make the migration run. Resolve the conflict against the source that owns the fact.

**Key points**
- Keep current customer data separate from values captured at sale or issue time.
- Use foreign keys to enforce the relationships your joins rely on.
- Start by calculating totals from the source rows; measure before storing a copy.

## Under the Hood

Suppose a Java service asks for the total of order `410`. JDBC is Java's database API. A `DataSource` supplies a database connection, and a `PreparedStatement` represents SQL with parameters you bind separately from the text. This read uses one SQL statement so the current name and total come from the same statement's view of the data. The class takes its `DataSource` through its constructor; in an application with a connection pool, closing the connection normally returns it to the pool.

```java
package com.example.orders;

import java.sql.SQLException;
import java.util.Objects;
import java.util.Optional;
import javax.sql.DataSource;

public final class OrderDetailsReader {
    private static final String SQL = """
            SELECT orders.order_id, customer.current_name,
                   COALESCE(
                       SUM(lines.quantity::numeric * lines.unit_price_cents), 0
                   )::bigint AS total_cents
            FROM sales_order AS orders
            JOIN customer ON customer.customer_id = orders.customer_id
            LEFT JOIN sales_order_line AS lines ON lines.order_id = orders.order_id
            WHERE orders.order_id = ?
            GROUP BY orders.order_id, customer.current_name
            """;

    private final DataSource dataSource;

    public OrderDetailsReader(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource);
    }

    public Optional<OrderDetails> find(long orderId) throws SQLException {
        try (var connection = dataSource.getConnection();
                var statement = connection.prepareStatement(SQL)) {
            statement.setLong(1, orderId);
            try (var result = statement.executeQuery()) {
                if (!result.next()) {
                    return Optional.empty();
                }
                return Optional.of(new OrderDetails(
                        result.getLong("order_id"),
                        result.getString("current_name"),
                        result.getLong("total_cents")));
            }
        }
    }

    public record OrderDetails(long orderId, String currentName, long totalCents) {}
}
```

```mermaid
sequenceDiagram
    participant App as Java caller
    participant Jdbc as JDBC
    participant Backend as PG backend
    participant Exec as Executor
    App->>Jdbc: Acquire connection
    App->>Jdbc: Bind order ID and execute
    Jdbc->>Backend: Submit SQL and parameter
    Backend->>Backend: Resolve names and pick plan
    Backend->>Exec: Run plan with snapshot
    Exec-->>Backend: Return grouped row
    Backend-->>Jdbc: Send query result
    Jdbc-->>App: Expose result set
    App->>Jdbc: Read values and close
```
1. `Java caller` asks `JDBC` for a connection. With a pool, the connection can already be open; acquiring it is not the same as creating a network connection.
2. `Java caller` creates a statement, binds `410`, and calls `executeQuery` on `JDBC`. Binding is separate from writing the SQL string.
3. `JDBC` submits the query to `PG backend`, the PostgreSQL server process assigned to that connection. The driver handles how the statement and parameter are sent.
4. `PG backend` resolves table and column names and picks an execution plan when preparation or planning is needed. Work can be reused on later executions; the diagram shows the path that needs a plan.
5. `PG backend` starts the `Executor` with a snapshot, which determines what row versions this statement can see.
6. `Executor` finds the matches, groups the joined rows, and returns the calculated row to `PG backend`. If no order matches, it returns no row.
7. `PG backend` sends the query result to `JDBC`.
8. `JDBC` exposes the result as a `ResultSet` to `Java caller`; the application doesn't get the intermediate joined rows.
9. `Java caller` reads the values and closes the result set, statement, and connection through `JDBC`. The method returns only the record or an empty `Optional`.

When the schema is created, PostgreSQL records the table and constraint definitions in its *system catalogs*, the database's internal metadata tables. A primary key creates a unique index, a data structure for finding rows and enforcing uniqueness. PostgreSQL normally uses a B-tree for that index. The line index starts with `order_id`, so it can also support finding all lines of one order. The foreign key does not create a separate index on the referencing columns. In this case the existing line index already starts with the referencing column.

At application startup the service can construct `OrderDetailsReader` without executing its SQL. The join is not precomputed by the reader, the primary keys, or the foreign keys. When the Java caller runs the method, the calling thread waits during the blocking JDBC call while the PostgreSQL backend does the database work. Driver-side statement handling and server-side plan reuse may change when the query is parsed or planned, but do not remove the work of fetching and combining visible rows.

The *planner* chooses how to run the query. For a single order in a large database, one possible plan finds it through the `sales_order` primary-key index, looks up its customer through the `customer` primary-key index, then loops over matching entries in the line index. That lookup pattern is a *nested-loop join*: for each row from one input, look for matches in the other. For a larger set of orders, the planner may prefer a different strategy, such as a *hash join*, which builds an in-memory lookup structure from one input and probes it with rows from the other. The SQL says which rows match; it does not prescribe the join algorithm or even require execution in written join order.

The *executor* runs the plan. PostgreSQL stores table rows in table pages, often called *heap* pages; index entries can point the executor to the relevant row locations. Requested pages may already be in PostgreSQL's shared buffer cache, which is memory used across server processes. If not, PostgreSQL has to load them. The executor checks row visibility against the snapshot. Under the default `READ COMMITTED` isolation level, the read sees a consistent view for that statement. A second query in the same transaction can see later commits, which is one reason not to split this read into three independent queries without a reason.

For order `410`, the join produces one row per matching line before grouping. The customer name can appear on both intermediate rows without being stored twice in the customer table. The aggregate maintains a running total for the group and returns one result. Even though PostgreSQL sends only one result row for this order, it still has to process the visible lines that contribute to the sum. A stored total takes that work out of this read, but only because some write or refresh has already done it.

### See It Yourself

Run this in `psql` after inserting the example rows. `EXPLAIN` displays the execution plan, `ANALYZE` actually executes the query and reports what happened, and `BUFFERS` reports buffer activity.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT orders.order_id, customer.current_name,
       COALESCE(SUM(lines.quantity::numeric * lines.unit_price_cents), 0)::bigint
           AS total_cents
FROM sales_order AS orders
JOIN customer ON customer.customer_id = orders.customer_id
LEFT JOIN sales_order_line AS lines ON lines.order_id = orders.order_id
WHERE orders.order_id = 410
GROUP BY orders.order_id, customer.current_name;
```

Start at the scan nodes and follow rows up toward the aggregate. Inspect `actual rows` together with `loops`: a small row count at an inner scan can still represent repeated work. With three lines PostgreSQL may choose a sequential scan, which reads the table rather than going through the index. That's not a problem to fix on a toy dataset. Repeat on representative data and compare the line work with the stored-total read in the next section.

**Key points**
- Normalised tables are combined at query time; constraints don't precompute joins.
- The planner chooses a strategy, and the executor reads row versions visible to the statement.
- One result row can hide many database reads and calculations.

## Pay for Faster Reads on Purpose

Suppose the customer feed shows the newest 20 orders and their totals. First limit the orders you need, then measure the cost of calculating totals for those orders. If fetching and adding the lines still dominates the read, add a *stored aggregate*: a column holding a calculation that could be recomputed from the source facts. Leave the customer name normalised and keep the lines authoritative.

For this small example, add and populate the column while writers are stopped. A *backfill* populates a new representation from existing records. The `NOT NULL` constraint prevents a missing total once the backfill is done; it does not prove the total is correct.

```sql
BEGIN;

ALTER TABLE sales_order ADD COLUMN total_cents bigint;

UPDATE sales_order AS orders
SET total_cents = (
    SELECT COALESCE(
        SUM(lines.quantity::numeric * lines.unit_price_cents), 0
    )::bigint
    FROM sales_order_line AS lines
    WHERE lines.order_id = orders.order_id
);

ALTER TABLE sales_order ALTER COLUMN total_cents SET NOT NULL;

COMMIT;
```

The wrong write path commits the original change before updating its copy. Even if the second statement usually runs right away, a reader can observe the mismatch, and an application crash can leave it in place indefinitely.

```sql
BEGIN;
UPDATE sales_order_line
SET quantity = 3
WHERE order_id = 410 AND line_no = 1;
COMMIT; -- Wrong: readers can now see new lines with an old total.

BEGIN;
UPDATE sales_order SET total_cents = 6897 WHERE order_id = 410;
COMMIT;
```

A *transaction* groups changes so they commit or roll back together. Use one transaction for the line change and the total. A *row lock* makes competing writers wait before they change the same row; use the parent order row as the point where line writers for that order take turns. The following SQL targets PostgreSQL's default `READ COMMITTED` isolation level. Use it instead of the two-transaction version.

```sql
BEGIN;

SELECT order_id
FROM sales_order
WHERE order_id = 410
FOR UPDATE; -- Take the parent row lock before changing any lines.

UPDATE sales_order_line
SET quantity = 3
WHERE order_id = 410 AND line_no = 1;

UPDATE sales_order AS orders
SET total_cents = (
    SELECT COALESCE(
        SUM(lines.quantity::numeric * lines.unit_price_cents), 0
    )::bigint
    FROM sales_order_line AS lines
    WHERE lines.order_id = orders.order_id
)
WHERE orders.order_id = 410;

COMMIT;
```

```mermaid
sequenceDiagram
    participant First as Writer A
    participant DB as PostgreSQL
    participant Second as Writer B
    First->>DB: Lock order 410
    DB-->>First: Grant row lock
    Second->>DB: Request same row lock
    Note over DB,Second: Writer B waits
    First->>DB: Edit line and sum lines
    First->>DB: Commit line and total
    DB-->>Second: Grant row lock
    Second->>DB: Edit line and sum lines
    Second->>DB: Commit line and total
```
1. `Writer A` asks `PostgreSQL` to lock order `410`. `PostgreSQL` grants the lock, which stays held through the transaction.
2. `Writer B` requests the same row lock from `PostgreSQL`. `Writer B` waits instead of modifying a line first.
3. `Writer A` edits the line and sums the order's lines in `PostgreSQL`. The sum includes its own uncommitted edit.
4. `Writer A` commits the line and total in `PostgreSQL`. They become visible together to new snapshots, and the lock is released.
5. `PostgreSQL` grants the row lock to `Writer B`.
6. `Writer B` edits a line and calculates the sum. At `READ COMMITTED`, its new statements can see `Writer A`'s committed change as well as `Writer B`'s own edit.
7. `Writer B` commits the line and total in `PostgreSQL`. The stored total reflects both writers' committed changes.

All paths that add, edit, or remove lines must use the same locking rule. A new order can start with total zero and add its first lines and total in the same transaction. If a workflow moves a line between orders, acquire both parent locks in a consistent order and update both totals. For a service editing a particular line, check that the parent exists and that the edit affected the expected row before reporting success. Wrap the protocol in one write path and restrict direct writes; a bulk import that bypasses the protocol can still introduce drift.

The read gets simpler. This feed no longer touches the line table:

```sql
SELECT order_id, placed_at, total_cents
FROM sales_order
WHERE customer_id = 7
ORDER BY placed_at DESC, order_id DESC
LIMIT 20;
```

The trade is real. Updating a line now takes the parent lock, reads all lines for that order to recalculate the total, and writes another row. Many writers on one order queue for the same lock, and blocked transactions can occupy Java connection-pool slots. Monitor write latency and lock waits as well as read latency. Updating the total by a *delta*, the difference between the old and new contributions, can avoid the rescan, but it complicates deletes, replacements, and handling retried operations. Use the full recomputation unless measurements justify that complexity.

On a large live table, don't treat the example migration as a low-impact deployment. Its schema changes can block other sessions, and the backfill can hold locks and generate a large volume of writes. A staged rollout adds the nullable column, deploys write maintenance across all writers, backfills existing orders in batches using the same parent-lock protocol, and verifies the copy before switching reads. During the transition, new writers must set the total for orders they change, and no old writer may remain once validation starts.

*Reconciliation* compares the copy with the authoritative calculation. Run this on a manageable slice in production, then investigate and repair any mismatches under the same lock used by the normal writers. If the use case can tolerate stale totals, a separately refreshed read table is another option. Define the allowed delay and how you detect that refresh has fallen behind. For charging a customer, don't silently substitute a stale display total for the amount derived from authoritative data.

```sql
WITH calculated AS (
    SELECT orders.order_id, orders.total_cents AS stored_cents,
           COALESCE(
               SUM(lines.quantity::numeric * lines.unit_price_cents), 0
           )::bigint AS expected_cents
    FROM sales_order AS orders
    LEFT JOIN sales_order_line AS lines ON lines.order_id = orders.order_id
    WHERE orders.order_id BETWEEN 400 AND 499
    GROUP BY orders.order_id, orders.total_cents
)
SELECT order_id, stored_cents, expected_cents
FROM calculated
WHERE stored_cents IS DISTINCT FROM expected_cents;
```

`IS DISTINCT FROM` compares values while treating `NULL` as different from a non-null value. The query can therefore spot a missing total during the rollout as well as a wrong number. An empty result means no mismatch was visible in that slice for that statement; it does not prove future writes will follow the protocol.

**Key points**
- Identify the expensive read before storing a calculation.
- Update source and copy in one transaction, and serialise writers of the same total.
- Verify stored values against their source and watch what the read shortcut costs writers.

## What Normalisation and Denormalisation Are NOT

```mermaid
flowchart TD
    Question["Why add this column?"] --> Same["Need the current name"]
    Question --> History["Need the issued name"]
    Question --> Cost["Need a cheaper total read"]
    Same --> Join["Join to customer"]
    History --> Snapshot["Keep an invoice snapshot"]
    Cost --> Measure["Measure before storing a total"]
```
1. `Why add this column?` asks what fact the proposed column represents or what operation it makes cheaper.
2. If you `Need the current name`, choose `Join to customer`. A second current-name column creates another place for the same fact to go out of date.
3. If you `Need the issued name`, choose `Keep an invoice snapshot`. The issued name has an event and meaning of its own.
4. If you `Need a cheaper total read`, choose `Measure before storing a total`. This is a candidate for deliberate duplication, with a maintenance cost.

### Not a Rule Against Repeated Values

Two customer rows can both say `Mina Rao` without being duplicates. Each name belongs to a different customer and can change independently. An invoice can also say `Mina Rao` without being a second copy of somebody's current name. What matters is whether two fields represent the same fact and must change together. Splitting identical strings into a separate name table would not solve anything here.

### Not a Promise That Every Join Is Cheap

A foreign key tells PostgreSQL which references are valid. It doesn't tell you how much work a query will do. Joining orders to customers adds at most one matching customer per order in this schema. Joining orders to lines can add many matches per order. If the feed feels slow, check how many orders and lines it reads before deciding which data to duplicate. Storing the customer name will not fix a query that is slow because it aggregates too many lines.

### Not a Cache That Maintains Itself

A *cache* keeps a reusable copy and usually has a rule for when that copy is refreshed or discarded. A stored total in `sales_order` has no such rule by default. PostgreSQL does not rerun your sum just because a line changes. Either make the copy part of the write transaction, or define when a refresh runs and how stale a read can be. If nobody owns maintenance and repair, keep calculating the total from the lines.

**Key points**
- Repeated values are fine when they represent independent facts.
- Diagnose which rows and operations make a join expensive.
- A stored total needs an owner, a consistency rule, and a way to repair it.

## Putting It All Together

Start by writing down the questions the Java application must answer. “Who is this customer now?” reads `customer.current_name`. “What name was on the issued invoice?” reads `invoice.billed_name`. “What did the items in order `410` add up to?” is defined by `sales_order_line`, whether the API reads those lines directly or serves a maintained `sales_order.total_cents`.

```mermaid
flowchart LR
    Facts["Name the facts"] --> Model["Build the normalised model"]
    Model --> Observe["Measure the feed query"]
    Observe --> Keep["Keep calculating totals"]
    Observe --> Copy["Store totals on orders"]
    Copy --> Verify["Check drift and write cost"]
    Verify -->|If the copy no longer pays off| Keep
```
1. `Name the facts` separates current customer data, issued invoice data, and calculations from line items.
2. `Build the normalised model` gives each fact a home and uses keys to make the relationships enforceable.
3. `Measure the feed query` checks a representative workload before adding another write obligation.
4. Choose `Keep calculating totals` if the query meets its latency target. There is no stored value to keep in sync.
5. Choose `Store totals on orders` if calculating them is the demonstrated cost and the write trade-off is acceptable.
6. `Check drift and write cost` by reconciling stored values and observing the contended write path. If the copy no longer pays for itself, return to `Keep calculating totals` from the authoritative lines.

Verify the meaning as well as the performance. With the example data, renaming customer `7` should change the order details but not invoice `900`. Changing order `410` line `1` from quantity two to three should move the total from `4998` to `6897`. Rolling back that edit should leave both the quantity and total unchanged. In a separate two-connection test, hold the order lock on one connection and have the other take the same lock before editing a different line. After both edits commit, the reconciliation query should return no mismatch for order `410`.

Switching back is easier when the line data remains authoritative. Stop using `total_cents` for reads, confirm no reader still needs it, and then retire its maintenance and storage in a coordinated migration. You don't need to reconstruct order lines from totals. That reversibility is a good test of the design: you know which facts you own and which copies you can afford to throw away.

**Key points**
- Model what each fact means before optimising how it is fetched.
- Introduce a stored copy only for a measured workload and keep the source authoritative.
- Test rename, rollback, and concurrent edits before trusting the shortcut.
