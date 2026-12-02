# Views, Stored Procedures and Triggers

Your warehouse has five `USB-C-2M` cables left. Two checkout requests each want three. Both read five before either writes, both calculate two remaining, and both report success. The database still shows two on the shelf, but you’ve promised six.

You fix checkout, then discover that a warehouse import updates the same stock table without recording what changed. Meanwhile, the storefront and the support console each have their own version of the query for “items we can sell.” The next rule change means finding every copy.

Give each rule a home. A **view** names the storefront’s query. A **stored procedure** gives callers a single command for reserving stock. A **trigger** automatically records qualifying stock changes, even when an authorized import writes directly to the table.

Now a reservation checks and subtracts stock in one write, and every qualifying update records the old and new counts. The reservation and its change record share a **transaction**: a unit of work whose changes commit or roll back together. The storefront still gets a simple answer to a simple question: what’s available to sell?

**Database-side logic is behavior defined in the database: views name queries, stored procedures group operations behind explicit calls, and triggers run automatically in response to specified events.**

## One Rule, Three Jobs

Start with who initiates the work. The storefront explicitly reads a view. Checkout explicitly calls a procedure. Neither caller explicitly asks for an audit entry: the trigger reacts to the write itself. That difference determines which code paths each object covers.

```mermaid
flowchart LR
    Read["Read stock"] --> View["Sellable stock view"]
    View --> Stock["Inventory"]
    Reserve["Reserve stock"] --> Proc["Reserve stock procedure"]
    Proc --> Stock
    Proc --> Holds["Reservations"]
    Stock -->|"Qualifying update"| Trigger["Availability trigger"]
    Trigger --> Audit["Stock changes"]
```
1. **Read stock** queries **Sellable stock view** rather than repeating the storefront’s filter and list of columns.
2. **Sellable stock view** reads **Inventory**. It does not store a second copy of the stock counts.
3. **Reserve stock** explicitly calls **Reserve stock procedure**, passing an order ID, a stock-keeping unit, or SKU, and a quantity.
4. **Reserve stock procedure** conditionally subtracts units from **Inventory**. If that write succeeds, the procedure also inserts the order’s hold into **Reservations**.
5. A **Qualifying update** to **Inventory** runs **Availability trigger**. Reading stock does not run it.
6. **Availability trigger** inserts a row into **Stock changes** with the count before and after the update.

A view is a good fit when several readers need the same definition. Here, “sellable” means `available > 0`, and the storefront needs the SKU and count, not the warehouse bin. The view gives those readers a stable set of columns. It does not promise that an item still has stock by the time a customer clicks Buy.

Use a procedure when several callers need to issue the same database command, particularly when the command changes several tables. PostgreSQL invokes a procedure with `CALL`. A database function, by contrast, can appear in a query when its signature fits the expression. You don’t need a procedure just to save a short SQL statement used by one service; the procedure is worth having here because checkout and the warehouse tools need the same reservation command.

Use a trigger when behavior must follow the database event rather than a particular caller. The warehouse import may change availability without creating a customer reservation. It should still leave a change record. Keep that distinction visible: the procedure owns the reservation, while the trigger records the stock change. A rule as simple as “the count cannot be negative” belongs in a table constraint, a condition the database enforces on the stored data.

**Key points**
- A view gives readers one definition without storing another copy of the rows.
- A procedure is an explicit command; a trigger reacts to a database event.
- Use a constraint for a condition that must hold for every stored row.

## Build the Inventory Workflow

Put the following SQL blocks in `warehouse.sql`, in order. They create a PostgreSQL **schema**, a namespace for database objects, and two fixture rows for the examples. `inventory` holds current stock, `reservations` ties held units to orders, and `stock_changes` records updates to the available count.

```sql
CREATE SCHEMA warehouse;

CREATE TABLE warehouse.inventory (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0),
    bin_code text NOT NULL
);

CREATE TABLE warehouse.reservations (
    order_id bigint NOT NULL,
    sku text NOT NULL REFERENCES warehouse.inventory (sku),
    quantity integer NOT NULL CHECK (quantity > 0),
    PRIMARY KEY (order_id, sku)
);

CREATE TABLE warehouse.stock_changes (
    change_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sku text NOT NULL,
    previous_available integer NOT NULL,
    current_available integer NOT NULL
);

INSERT INTO warehouse.inventory (sku, available, bin_code)
VALUES ('USB-C-2M', 5, 'B-12'),
       ('HDMI-2M', 0, 'B-13');
```

The reservation key permits an order to hold several different SKUs, but only one row per SKU. The example assumes subsequent attempts to reserve the same order and SKU are errors, not instructions to modify the first reservation. Stock counts and requested quantities have separate checks: zero stock is valid; a reservation for zero units isn’t.

### Give Readers a View

Name the columns rather than using `SELECT *`. The deliberate column list keeps internal details such as `bin_code` out of the storefront contract and makes it clear which fields Java can depend on.

```sql
CREATE VIEW warehouse.sellable_stock AS
SELECT sku, available
FROM warehouse.inventory
WHERE available > 0;
```

With the fixture data, `USB-C-2M` appears with five units and `HDMI-2M` does not appear. An empty result therefore means “not currently sellable,” not necessarily “unknown SKU.” If support needs to distinguish those cases, give it a separate query instead of changing the storefront contract.

### Record Changes at the Point of the Write

In PostgreSQL, a trigger invokes a **trigger function**: a function that receives event information from the database, including the old and new row for this update. The function below uses PL/pgSQL, PostgreSQL’s procedural SQL language. The `CREATE TRIGGER` statement specifies when to invoke it.

```sql
CREATE FUNCTION warehouse.write_stock_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO warehouse.stock_changes (
        sku, previous_available, current_available
    )
    VALUES (NEW.sku, OLD.available, NEW.available);

    RETURN NULL; -- PostgreSQL ignores the return value of an AFTER trigger.
END;
$$;

CREATE TRIGGER inventory_available_audit
AFTER UPDATE OF available ON warehouse.inventory
FOR EACH ROW
WHEN (OLD.available IS DISTINCT FROM NEW.available)
EXECUTE FUNCTION warehouse.write_stock_change();
```

```mermaid
flowchart LR
    Update["Row updated with available in SET"] --> Compare{"Old and new counts differ?"}
    Compare -->|"Yes"| Queue["Queue row event"]
    Compare -->|"No"| Skip["Skip audit"]
    Queue --> Write["Insert stock change"]
```
1. **Row updated with available in SET** means the statement named `available` as an update target and actually updated this row. `FOR EACH ROW` makes the check apply individually to every affected row.
2. **Old and new counts differ?** evaluates the `WHEN` condition using `OLD.available` and `NEW.available`. Naming a column in `SET` does not guarantee its value changed.
3. On **Yes**, PostgreSQL selects **Queue row event** so it can run the `AFTER` trigger at the end of the update statement.
4. On **No**, PostgreSQL selects **Skip audit**. For example, `SET available = available` does not create an entry in `stock_changes`.
5. **Insert stock change** runs the trigger function and writes one entry for the changed row as part of the same transaction.

This is history of one kind of event, not a complete inventory ledger. The trigger does not record inserts, deletes, or changes limited to `bin_code`. The fixture insert therefore creates no audit rows. Pick the events deliberately before anyone relies on the history to answer a question it cannot answer.

### Make the Availability Check Part of the Write

The procedure must not read a count into a variable and later write back a number computed from that read. Put the availability test directly in the `UPDATE` predicate, the condition that determines which rows the statement can change.

```sql
CREATE PROCEDURE warehouse.reserve_stock(
    p_order_id bigint,
    p_sku text,
    p_quantity integer
)
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_order_id IS NULL OR p_sku IS NULL
       OR p_quantity IS NULL OR p_quantity <= 0 THEN
        RAISE EXCEPTION 'Order, SKU, and a positive quantity are required'
            USING ERRCODE = '22023';
    END IF;

    UPDATE warehouse.inventory
    SET available = available - p_quantity
    WHERE sku = p_sku
      AND available >= p_quantity; -- Check and subtract in one write.

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unknown SKU or insufficient stock: %', p_sku
            USING ERRCODE = 'P0001';
    END IF;

    INSERT INTO warehouse.reservations (order_id, sku, quantity)
    VALUES (p_order_id, p_sku, p_quantity);
END;
$$;
```

`FOUND` is a PL/pgSQL boolean that, immediately after this `UPDATE`, tells you whether the statement affected a row. If no row qualified, there is no trigger event and no reservation insert. If the update succeeds but the reservation insert violates the primary key, PostgreSQL reports an error and the stock decrement and audit insert do not commit. There is no `COMMIT` in the procedure.

### Call It From Java

Use Spring Boot’s `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`. Inject `JdbcClient`, Spring’s JDBC query and update interface, into the service. Use placeholders to pass values to the driver instead of assembling SQL from input strings.

```java
package com.example.warehouse;

import java.util.Optional;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class WarehouseStock {

    private final JdbcClient jdbc;

    public WarehouseStock(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<StockItem> findSellableStock(String sku) {
        return jdbc.sql("""
                SELECT sku, available
                FROM warehouse.sellable_stock
                WHERE sku = ?
                """)
                .param(sku)
                .query((row, rowNumber) ->
                        new StockItem(row.getString("sku"), row.getInt("available")))
                .optional();
    }

    @Transactional
    public void reserve(long orderId, String sku, int quantity) {
        jdbc.sql("CALL warehouse.reserve_stock(?, ?, ?)")
                .param(orderId)
                .param(sku)
                .param(quantity)
                .update(); // The CALL does not return the remaining count.
    }

    public record StockItem(String sku, int available) {}
}
```

The Java method either completes or reports a failure; it doesn’t infer success from a JDBC update count. The view method has a different contract: it returns an empty `Optional` when the view has no row for that SKU. Do not make a successful view lookup a precondition for correctness in `reserve`. The guarded write must work even if nobody read the view first.

**Key points**
- List the view’s columns deliberately; a missing row means the view’s predicate did not match.
- Attach the audit to changed rows, not just statements that mention the column.
- Put the stock check in the `UPDATE` and leave the commit to the caller.

## Under the Hood

There are two setup stages. The database installation stores definitions in **system catalogs**, PostgreSQL’s tables of metadata. The view has a relation entry in `pg_class` and a defining `_RETURN` rule in `pg_rewrite`. The procedure and trigger function have entries in `pg_proc`. A row in `pg_trigger` ties the trigger to `inventory`, identifies the function, and stores the event configuration. Creating those objects does not execute the reservation workflow.

At application startup, Spring creates the `WarehouseStock` bean and wraps it in a transaction proxy, an object that intercepts calls to start or join a transaction. When the proxy intercepts a call that starts a transaction, Spring’s JDBC transaction manager binds a JDBC connection for the data source to the calling thread for the duration of that transaction. That is what lets JDBC operations on that thread share a connection instead of borrowing a new one for each statement.

### The Read: From View Name to Table Access

When PostgreSQL receives `SELECT ... FROM warehouse.sellable_stock WHERE sku = ...`, it resolves the view name. The query rewriter uses the `_RETURN` rule to expand the view reference into a subquery over `inventory`. The planner then chooses how to execute the combined query. For this simple view, it can plan the SKU lookup and the `available > 0` filter against the underlying table. It does not need to build a list of every sellable SKU before looking for one.

The executor reads row versions visible to the statement’s **snapshot**, the database’s rules for deciding which concurrent changes the statement can see. Under PostgreSQL’s default `READ COMMITTED` isolation level, an ordinary read sees data committed before that statement began, as well as changes already made by its own transaction. Another transaction can take the last item after the read. The view is a read contract, not a claim on the stock.

### The Write: From `CALL` to Commit

This is the successful path when another bean calls `reserve` through the Spring proxy and no outer transaction is active. The **PostgreSQL backend** is the server process handling the connection. **Tables** and **Trigger function** are shown separately to make the order visible; they are not separate workers.

```mermaid
sequenceDiagram
    participant App as Java service
    participant Jdbc as JDBC
    participant Db as PostgreSQL backend
    participant Rows as Tables
    participant Audit as Trigger function
    App->>Jdbc: Bind and execute CALL
    Jdbc->>Db: Send CALL and parameters
    Db->>Rows: Update inventory
    Rows-->>Db: Changed row
    Db->>Audit: Fire queued row event
    Audit->>Rows: Insert stock change
    Db->>Rows: Insert reservation
    Db-->>Jdbc: CALL succeeds
    Jdbc-->>App: Return from update
    Jdbc->>Db: Commit transaction
    Db-->>Jdbc: Acknowledge commit
```
1. **Java service** asks **JDBC** to bind the three values and execute the `CALL` on the connection already associated with the transaction.
2. **JDBC** sends the command and bound parameters to **PostgreSQL backend**.
3. **PostgreSQL backend** executes the guarded `UPDATE` against **Tables**, locking the matching inventory row for the write.
4. **Tables** yields the changed row to **PostgreSQL backend**. The old and new values meet the trigger’s condition, so the backend queues an event for the row.
5. At the end of that `UPDATE`, **PostgreSQL backend** fires the queued row event and invokes **Trigger function**.
6. **Trigger function** inserts the old and new counts into **Tables**. That insert is not committed yet.
7. **PostgreSQL backend** resumes the procedure, checks `FOUND`, and inserts the reservation into **Tables**.
8. **PostgreSQL backend** reports successful completion of `CALL` to **JDBC**. This is not yet a commit acknowledgment.
9. **JDBC** returns from the update operation to **Java service**, which finishes its method.
10. On normal return, Spring’s transaction manager tells **JDBC** to commit. The connection sends the transaction completion command to **PostgreSQL backend**.
11. **PostgreSQL backend** acknowledges the commit to **JDBC**. The proxy can now return success to the Java caller.

On the Java side, `JdbcClient` delegates this update operation to `JdbcTemplate`. `JdbcTemplate` obtains the transaction-bound connection through `DataSourceUtils`, so the `CALL` runs on the connection that the transaction manager will later commit. Because all three writes happen inside the procedure on the server, the stock write, the triggered insert, and the reservation insert do not require three trips from Java to PostgreSQL. They still do three writes on the server.

On the database side, PL/pgSQL prepares embedded SQL as execution reaches it and can reuse plans in the backend. The update creates a new version of the inventory row. The queued trigger event gives PostgreSQL the row information it needs to run the ordinary `AFTER` trigger at the end of the update. It is a queue inside statement execution, not a durable work queue that another process drains later. If an audit insert fails, the `UPDATE` fails too.

If the procedure raises an exception, Spring JDBC propagates a database access exception, and the transaction interceptor rolls back on that unchecked failure. If `reserve` joined an outer transaction instead, successful return from the service method does not commit anything by itself. The outer transaction owns the final outcome and can keep the stock row locked longer.

### See It Yourself

After installing the scripts in the last section, use the migration owner on a fresh fixture. First inspect the view definition and ask PostgreSQL for the plan. Look for access to `inventory` and the availability predicate; the exact access method can vary with data and statistics.

```sql
SELECT pg_get_viewdef('warehouse.sellable_stock'::regclass, true);

EXPLAIN (VERBOSE, COSTS OFF)
SELECT sku, available
FROM warehouse.sellable_stock
WHERE sku = 'USB-C-2M';
```

Then watch the view, reservation, and audit row change before the transaction commits. The final rollback makes the experiment repeatable on the fixture.

```sql
BEGIN;

CALL warehouse.reserve_stock(1001, 'USB-C-2M', 3);

SELECT sku, available
FROM warehouse.sellable_stock
WHERE sku = 'USB-C-2M';

SELECT order_id, sku, quantity
FROM warehouse.reservations
WHERE order_id = 1001;

SELECT previous_available, current_available
FROM warehouse.stock_changes
WHERE sku = 'USB-C-2M';

ROLLBACK;
```

Inside the transaction, the three reads show two units available, three units reserved, and an audit change from five to two. Repeat the reads after the rollback: the view shows five again, and neither insert remains. That is a direct check that the trigger did not commit separately.

**Key points**
- PostgreSQL rewrites an ordinary view into the query before planning table access.
- The immediate `AFTER` trigger runs inside the update statement, on the same connection and transaction.
- A successful `CALL` and a successful commit are separate events in a caller-managed transaction.

## Keep It Predictable Under Load

The wrong version looks plausible in a single-session test. Run the following only as an authorized writer in a disposable database. The `SELECT` sees five, and the application computes `5 - 3` before issuing the update.

```sql
BEGIN;

SELECT available
FROM warehouse.inventory
WHERE sku = 'USB-C-2M';

UPDATE warehouse.inventory
SET available = 2 -- Wrong: writes a number calculated from an earlier read.
WHERE sku = 'USB-C-2M';

COMMIT;
```

If two callers both read five, each can eventually write two. PostgreSQL serializes their actual updates, but it cannot repair the stale calculation: the second statement still says `SET available = 2`. The nonnegative constraint accepts two, and the audit trigger does not record a second value change from two to two. Neither object can stop both callers from reporting success.

The procedure instead uses `SET available = available - p_quantity` together with `AND available >= p_quantity`. Under `READ COMMITTED`, when an update waits for a concurrent updater that commits, PostgreSQL rechecks the condition against the updated row before proceeding.

```mermaid
sequenceDiagram
    participant First as Order 1001
    participant Db as PostgreSQL
    participant Second as Order 1002
    First->>Db: Reserve 3 from 5
    Db-->>First: CALL succeeds
    Note over First,Db: 2 units remain in the first transaction
    Second->>Db: Reserve 3
    Note over Db,Second: Order 1002 waits on Order 1001
    First->>Db: Commit
    Note over Db: Recheck sees 2 units and matches no row
    Db-->>Second: CALL raises SQLSTATE P0001
    Second->>Db: Roll back
```
1. **Order 1001** requests three units from **PostgreSQL** when five are available.
2. **PostgreSQL** completes that `CALL` with two units left in the first transaction. **Order 1001** still holds the write lock because it has not committed.
3. **Order 1002** requests three units from **PostgreSQL** while the first transaction is open.
4. **Order 1002 waits on Order 1001** because its update needs to change the same inventory row.
5. **Order 1001** commits, making its new row version available to the waiting update.
6. **PostgreSQL** rechecks the stock predicate. Two is less than three, so the update affects no row and the procedure reports an error to **Order 1002**.
7. **Order 1002** rolls back its failed transaction. It creates neither a reservation nor a change record.

To reproduce the wait, use two `psql` sessions against a fresh fixture. Run the first block in session one and leave the transaction open.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
CALL warehouse.reserve_stock(1001, 'USB-C-2M', 3);
```

Start the second reservation in session two. Its `CALL` waits. Issue `COMMIT;` in session one, then issue `ROLLBACK;` in session two once its `CALL` reports the error.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
CALL warehouse.reserve_stock(1002, 'USB-C-2M', 3);
```

Correctness still has a cost. A popular SKU concentrates writers on one row. A request waiting for that row occupies a database connection; enough waiting requests can exhaust the pool and delay unrelated requests. Keep the encompassing transaction short. In particular, don’t reserve stock and then call a payment provider before committing. From a diagnostic session, you can identify sessions with lock blockers:

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

The audit also adds work per changed row. An import that changes 10,000 rows runs this function 10,000 times and inserts 10,000 extra rows. Those inserts maintain an index for the audit primary key and generate write-ahead log records, which PostgreSQL uses for recovery. Measure the import with its triggers enabled. If the history is useful, plan how long to retain it instead of discovering the storage cost after it grows.

Finally, uniqueness is not **idempotency**, the property that a repeated request has the same effect as the original. If the network drops after commit but before Java receives acknowledgment, the caller may not know whether the hold exists. Retrying this exact procedure might hit the stock guard before it reaches the reservation key. If clients need safe replay, define a stable request identifier and a way to recover the recorded result for the same input. Don’t retry an out-of-stock result as though it were a temporary connection failure.

**Key points**
- Row locking does not make a stale application calculation correct; the write must test the current row.
- Waiting writers keep their connections busy, so one hot SKU can affect unrelated traffic.
- Per-row triggers add per-row work, and a unique key is not a replay contract.

## What Database-Side Logic Is NOT

```mermaid
flowchart LR
    Copy["Need stored query results"] --> Snapshot["Materialized view"]
    Boundary["Need a commit boundary"] --> Tx["Caller transaction"]
    Notify["Need external delivery"] --> Worker["Post-commit worker"]
```
1. **Need stored query results** points to **Materialized view**. It stores query results so readers can reuse them, and it needs a refresh to incorporate later changes.
2. **Need a commit boundary** points to **Caller transaction**. The caller decides when the reservation and any related work become permanent together.
3. **Need external delivery** points to **Post-commit worker**. A separate process can deliver a notification after the database transaction commits.

### A View Is Not a Cache

An ordinary view runs its defining query as part of the caller’s query. If the query is expensive, giving it a name does not remove the cost. PostgreSQL also supports a materialized view, which stores the result of a query and can be refreshed explicitly.

```sql
CREATE MATERIALIZED VIEW warehouse.sellable_stock_snapshot AS
SELECT sku, available
FROM warehouse.sellable_stock;

REFRESH MATERIALIZED VIEW warehouse.sellable_stock_snapshot;
```

That copy can be useful for reporting that tolerates old data. It is the wrong source for deciding whether checkout can take the last three units. Even if you refresh often, a stock change can occur after the refresh. Keep the conditional write as the authority.

### A Procedure Is Not Its Own Transaction

PostgreSQL permits transaction control in some procedure call contexts, such as a suitable top-level `CALL` outside an explicit transaction block. That does not make `COMMIT` valid inside a procedure called in a Spring-managed transaction. Attempting to commit there fails rather than giving the procedure an independent transaction.

Choose the boundary that matches the operation you want to make atomic. If a larger Java use case creates an order and reserves stock in one local database transaction, a failure must be able to roll back both. The procedure shown here does not take that choice away from the caller.

### A Trigger Is Not a Background Worker

`AFTER UPDATE` means after the row update, not after transaction commit. A slow trigger holds up the statement that fired it. An external side effect, such as sending an email or publishing to another system, cannot be undone just because the originating database transaction rolls back.

If delivery must follow a successful reservation, a common design is to write a message record into the same transaction and let a separate worker deliver committed records. That table is called an **outbox**. The distinction matters more than the implementation here: a local audit insert can roll back with the stock write; a message already delivered outside PostgreSQL cannot.

**Key points**
- Use a materialized view only when stored results and a refresh policy fit the reader’s needs.
- Let the caller decide which changes commit together.
- Keep external delivery out of the trigger’s transaction.

## Putting It All Together

Make the database access match the Java API. Use a dedicated migration owner to install the objects and a separate application role, PostgreSQL’s identity for database permissions, to run the service. The application should be able to read `sellable_stock` and call `reserve_stock`, not update `inventory` directly.

```mermaid
flowchart LR
    Owner["Migration owner"] --> Install["Install warehouse objects"]
    Install --> Grants["Grant narrow access"]
    Grants --> App["Warehouse app role"]
    App --> Read["Read sellable stock"]
    App --> Call["Call reserve stock"]
```
1. **Migration owner** runs **Install warehouse objects**, creating and owning the schema, tables, view, procedure, and trigger function.
2. **Install warehouse objects** is followed by **Grant narrow access** in the same installation transaction, so callers do not see a partly configured interface.
3. **Grant narrow access** lets **Warehouse app role** use the schema and only the intended entry points, assuming it does not inherit broader privileges elsewhere.
4. **Warehouse app role** can **Read sellable stock** without selecting directly from `inventory`.
5. **Warehouse app role** can **Call reserve stock**. The procedure performs the controlled write without granting that role direct table-write access.

The procedure initially runs with the caller’s privileges. To make it the write entry point for a restricted application role, use `SECURITY DEFINER`, meaning the procedure runs with its owner’s privileges. That is a real privilege grant. Use a dedicated non-superuser owner, qualify table names, set the `search_path` that resolves unqualified names, and remove routine execution from `PUBLIC`, the group that includes every role. The ordinary view uses its owner’s permissions for the underlying table, so the application only needs `SELECT` on the view.

Put the access changes in `warehouse-access.sql`. This assumes `warehouse_app` already exists and is not a member of the owner role or another role with direct table privileges.

```sql
ALTER PROCEDURE warehouse.reserve_stock(bigint, text, integer)
    SECURITY DEFINER;

ALTER PROCEDURE warehouse.reserve_stock(bigint, text, integer)
    SET search_path TO pg_catalog, pg_temp;

REVOKE ALL ON PROCEDURE warehouse.reserve_stock(bigint, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION warehouse.write_stock_change() FROM PUBLIC;

GRANT USAGE ON SCHEMA warehouse TO warehouse_app;
GRANT SELECT ON warehouse.sellable_stock TO warehouse_app;
GRANT EXECUTE ON PROCEDURE warehouse.reserve_stock(bigint, text, integer)
    TO warehouse_app;
```

Run the scripts together on a fresh `warehouse` database as `warehouse_owner`, a migration login allowed to create the schema. Use your normal PostgreSQL credential setup rather than embedding a password in the command.

```bash
psql -X -v ON_ERROR_STOP=1 --single-transaction \
  -h localhost -d warehouse -U warehouse_owner \
  -f warehouse.sql -f warehouse-access.sql
```

Use the restricted identity for the Spring application:

```yaml
spring:
  datasource:
    url: "jdbc:postgresql://localhost:5432/warehouse"
    username: warehouse_app
    password: "${WAREHOUSE_DB_PASSWORD}"
```

Before shipping, test the interface as `warehouse_app`: the view and `CALL` should work, while direct updates to `inventory` should fail. As the migration owner, verify the rollback experiment and the two-session race. Include a failure that happens *after* the stock update: with five units on the fixture, reserve one unit for order `1001`, commit, then try to reserve one more for the same order and SKU. The second call has enough stock to pass the guard but fails at the reservation key. Verify that it leaves both the available count and the change history untouched.

The split is now visible in both SQL and Java. The view answers what is sellable. The procedure decides whether the database can grant a reservation. The trigger records what actually changed. The transaction decides which of those changes become permanent.

**Key points**
- Grant the application access to the view and procedure, not unrestricted access to the tables.
- Treat a definer procedure as privileged code and install its permissions with its definition.
- Test the successful call, the concurrent shortage, and the failure after a write.
