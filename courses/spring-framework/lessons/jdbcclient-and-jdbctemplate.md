# JdbcClient and JdbcTemplate

Your warehouse service needs to reserve five units of `BOLT-M8`. The first implementation reads the number of available units, subtracts five in Java, and writes the new total. It works when you test alone. When two requests read the same total before either writes, both can report success even though the warehouse had enough stock for only one.

You fix the race with a single SQL statement: subtract five only if at least five units are still available. Now the database decides whether the reservation succeeds, and the number of rows changed tells Java what happened. But the Java method still has to obtain a connection, bind the values, execute the statement, handle errors, and release the resources.

The lookup method has the same resource work plus one more job: turn a row from the database into a Java value. Java Database Connectivity, or JDBC, is the standard Java API for those operations. It gives you control over SQL, but it also makes you responsible for the mechanics of every call.

Spring keeps the SQL and the business decision in your code while taking over those mechanics. `JdbcClient` gives lookups and ordinary updates a fluent API, where each call configures the next step. `JdbcTemplate` exposes operations such as batch updates directly and also does the execution work behind `JdbcClient`.

**Spring JDBC is a layer over JDBC that manages database resources and translates failures while your code supplies SQL, parameter values, and the rules for turning rows into Java values.**

## From Plain JDBC to Spring JDBC

A `DataSource` is a JDBC interface for obtaining database connections. In a server application, it usually points to a connection pool: a bounded set of reusable physical connections. Closing a connection borrowed from a pool normally returns it to the pool rather than disconnecting from the database. The `DataSource` is shared; each operation borrows a connection for the time it needs it.

A `PreparedStatement` is a JDBC statement with placeholders for values. The driver receives the SQL structure and the values separately, so a value cannot change the SQL syntax. A query produces a `ResultSet`, a cursor that starts before the first row and advances with `next()`. An update returns an affected-row count. Here, *update* names the JDBC operation used for statements such as `INSERT`, `UPDATE`, and `DELETE`, not just the SQL `UPDATE` command.

```mermaid
flowchart LR
    Task["Find BOLT-M8"] --> Source["DataSource"]
    Source --> Connection["Connection"]
    Connection --> Statement["PreparedStatement"]
    Statement --> Rows["ResultSet"]
    Rows --> Value["StockItem"]
    Value --> Release["Release JDBC resources"]
```
1. **Find BOLT-M8** starts a lookup for one warehouse item and asks the **DataSource** for a connection.
2. The **DataSource** supplies a **Connection**, usually by lending one from a pool.
3. The **Connection** creates a **PreparedStatement**. Your code binds `BOLT-M8` and executes the query.
4. The **PreparedStatement** returns a **ResultSet**. Your code advances the cursor before reading any columns.
5. Your code reads the current row into a **StockItem**, an ordinary Java value that does not depend on the open cursor.
6. **Release JDBC resources** closes the result set and statement and releases the connection before the method returns the value.

Use a single table for the lesson. The primary key makes the stock-keeping unit, or SKU, unique, so the query can return at most one row. The check constraint keeps the database from accepting a negative quantity even if some other writer fails to apply the reservation rule.

```sql
CREATE TABLE warehouse_stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

INSERT INTO warehouse_stock (sku, available)
VALUES ('BOLT-M8', 8), ('NUT-M8', 20);
```

The result type contains only the columns the lookup needs. It has no database methods and can outlive the query.

```java
package com.example.warehouse;

public record StockItem(String sku, int available) {
}
```

Here is a correct plain JDBC lookup for standalone use. Try-with-resources closes each resource even when binding, execution, or row reading throws. Notice that the method must deal with cursor movement as well as connection and statement ownership.

```java
package com.example.warehouse;

import java.sql.SQLException;
import java.util.Optional;

import javax.sql.DataSource;

public final class PlainJdbcStockLookup {

    private final DataSource dataSource;

    public PlainJdbcStockLookup(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public Optional<StockItem> findBySku(String sku) throws SQLException {
        String sql = """
                SELECT sku, available
                FROM warehouse_stock
                WHERE sku = ?
                """;

        try (var connection = dataSource.getConnection();
             var statement = connection.prepareStatement(sql)) {
            statement.setString(1, sku);

            try (var rows = statement.executeQuery()) {
                if (!rows.next()) {
                    return Optional.empty();
                }
                return Optional.of(new StockItem(
                        rows.getString("sku"), rows.getInt("available")));
            }
        }
    }
}
```

`javax.sql.DataSource` is part of Java SE, as are the `java.sql` types. It is not a legacy Java EE import, and there is no `jakarta.sql.DataSource` to substitute for it.

Spring JDBC changes who owns the repetitive steps, not which SQL runs or which constraints apply. With Spring, you pass in a `RowMapper`, a callback that reads the current row and returns one Java value. Spring advances the cursor and invokes the callback. The mapper must not call `next()` or close the result set. If the SQL changes shape, you decide how the mapper changes with it.

**Key points**
- A `DataSource` supplies connections; it is not a connection or a database session itself.
- Queries return rows; updates return affected-row counts.
- A `RowMapper` reads the current row. Spring advances the cursor and manages the JDBC resources.

## Choose the API That Fits the Operation

Use `JdbcClient` when an operation reads naturally as SQL, parameters, and a result. Use `JdbcTemplate` when you need an operation such as `batchUpdate`, which submits multiple sets of values for the same statement. These are two entry points into Spring JDBC, not two independent database stacks.

The application needs Spring Boot's `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`, on its runtime classpath. For a normal Boot application with one configured `DataSource` and no competing JDBC bean definitions, Boot supplies `JdbcTemplate` and `JdbcClient`. Inject them into the repository rather than creating new instances per operation. If you create a client outside Boot, `JdbcClient.create(dataSource)` is the direct factory method.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/warehouse
    username: ${WAREHOUSE_DB_USER}
    password: ${WAREHOUSE_DB_PASSWORD}
```

```mermaid
flowchart LR
    Repo["StockRepository"] --> Lookup["Find one SKU"]
    Repo --> Reserve["Reserve one SKU"]
    Repo --> Import["Import stock rows"]
    Lookup --> Client["JdbcClient"]
    Reserve --> Client
    Import --> Template["JdbcTemplate"]
    Client --> Template
    Template --> Source["Shared DataSource"]
```
1. **StockRepository** offers three operations: **Find one SKU**, **Reserve one SKU**, and **Import stock rows**.
2. **Find one SKU** uses **JdbcClient** to bind a SKU and map zero or one row.
3. **Reserve one SKU** uses **JdbcClient** to bind a positive quantity and read the affected-row count.
4. **Import stock rows** goes straight to **JdbcTemplate** to execute a batch with many sets of values.
5. **JdbcClient** delegates execution to **JdbcTemplate**, through Spring's named-parameter adapter for the two client operations shown here.
6. **JdbcTemplate** uses the **Shared DataSource** for all three operations. Choosing one API over the other does not create a second connection pool.

The reservation statement does both the check and the subtraction. The `WHERE` clause selects the SKU only when it has enough stock; the `SET` clause subtracts from the stored value, not from a count Java read earlier. The return type is `boolean` because this use case needs only success or rejection. A zero count deliberately does not distinguish a missing SKU from insufficient stock.

```java
package com.example.warehouse;

import java.util.List;
import java.util.Optional;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class StockRepository {

    private static final RowMapper<StockItem> STOCK_ITEM_MAPPER =
            (row, rowNumber) -> new StockItem(
                    row.getString("sku"), row.getInt("available"));

    private final JdbcClient jdbcClient;
    private final JdbcTemplate jdbcTemplate;

    public StockRepository(JdbcClient jdbcClient, JdbcTemplate jdbcTemplate) {
        this.jdbcClient = jdbcClient;
        this.jdbcTemplate = jdbcTemplate;
    }

    public Optional<StockItem> findBySku(String sku) {
        return jdbcClient.sql("""
                SELECT sku, available
                FROM warehouse_stock
                WHERE sku = :sku
                """)
                .param("sku", sku)
                .query(STOCK_ITEM_MAPPER)
                .optional();
    }

    public boolean reserve(String sku, int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("quantity must be positive");
        }

        int changed = jdbcClient.sql("""
                UPDATE warehouse_stock
                SET available = available - :quantity
                WHERE sku = :sku AND available >= :quantity
                """)
                .param("sku", sku)
                .param("quantity", quantity)
                .update();

        return changed == 1;
    }

    public int[][] insertNewStock(List<StockItem> items) {
        return jdbcTemplate.batchUpdate("""
                INSERT INTO warehouse_stock (sku, available)
                VALUES (?, ?)
                """, items, 200, (statement, item) -> {
                    statement.setString(1, item.sku());
                    statement.setInt(2, item.available());
                });
    }
}
```

In `findBySku`, `:sku` is a Spring named parameter, a readable placeholder bound by name. In `reserve`, both appearances of `:quantity` receive the same value from one binding. The mapper uses explicit column names, so you can see exactly what the result type expects. The schema makes `available` non-null. If that column becomes nullable, `getInt` alone is insufficient: JDBC also requires `wasNull()` to distinguish SQL `NULL` from zero, or you can read it as a nullable `Integer` with `getObject`.

The example uses `optional()` because no row is a normal result, but multiple rows would violate the lookup's contract. Use `single()` when exactly one row is required, and `list()` when multiple rows are expected. None of those choices adds a SQL `LIMIT`. In particular, `optional()` is not a request to silently return the first row.

The import groups parameter sets into batches of up to 200. That number is an application choice, not a PostgreSQL limit or a commit interval. The returned `int[][]` groups update counts by batch; JDBC can report `Statement.SUCCESS_NO_INFO` instead of an exact count. Batching can reduce interaction with the driver and database, but it does not by itself make an entire import atomic. Decide separately whether the import needs to commit as one unit.

**Key points**
- Use `JdbcClient` for fluent queries and ordinary updates; use `JdbcTemplate` directly for batches.
- Choose `optional()`, `single()`, or `list()` to express how many rows you expect.
- The guarded update protects stock; its affected-row count tells you whether the reservation applied.
- Batch size controls how many parameter sets are submitted at once, not what commits together.

## Under the Hood

Start with `jdbcClient.sql(...)` in `findBySku`. At application startup, the repository receives the configured client and template, and the class holds one stateless `RowMapper`. Those objects can be shared across requests. The repository constructor does not prepare the lookup SQL or reserve a connection for it. At run time, each `sql(...)` call creates its own statement specification, which holds the SQL and that call's parameter bindings. Do not keep that mutable specification in a shared field.

For this lookup, `DefaultJdbcClient` is the implementation behind `JdbcClient`, and it uses `NamedParameterJdbcTemplate` because the call supplies named parameters. `NamedParameterJdbcTemplate` adapts named parameters to the positional placeholders understood by JDBC. The following sequence is for `findBySku("BOLT-M8")` when the row exists and no transaction has already bound a connection to the caller. The last participant groups the work the driver performs with PostgreSQL.

```mermaid
sequenceDiagram
    participant Repo as Repository
    participant Client as Client
    participant Named as Named
    participant Template as Template
    participant DB as JDBC and database
    Repo->>Client: Set SQL and bind SKU
    Repo->>Client: Run optional query
    Client->>Named: Query with named values
    Named->>Template: Query with positional values
    Template->>DB: Obtain connection
    Template->>DB: Prepare and bind statement
    Template->>DB: Execute query
    DB-->>Template: Return result set
    Template->>Repo: Invoke row mapper
    Repo-->>Template: Return stock item
    Template->>DB: Close rows and statement
    Template->>DB: Release connection
    Template-->>Named: Return mapped list
    Named-->>Client: Return mapped list
    Client-->>Repo: Return optional stock item
```
1. **Repository** gives **Client** the SQL and binds the SKU. `DefaultJdbcClient` stores them in the statement specification for this invocation. There is no database call yet.
2. **Repository** selects the mapper with `query(...)` and calls `optional()` on **Client**. The terminal call needs the actual result, so it starts execution.
3. **Client** calls **Named**, the `NamedParameterJdbcTemplate`, with the SQL, named values, and mapper. The named template looks up or parses the SQL and can reuse the parsed representation for later calls with the same SQL text.
4. **Named** replaces `:sku` with `?`, orders the values to match the placeholders, and hands a `PreparedStatementCreator` to **Template**, the `JdbcTemplate`. The creator describes how to build and bind a statement once a connection is available. Spring's parsed-SQL cache is not a cache of live JDBC statements or query results.
5. **Template** calls `DataSourceUtils.getConnection(...)` to obtain a connection for **JDBC and database**. In this no-transaction case, the utility obtains it from the `DataSource`, which can lend a pooled connection.
6. **Template** uses the creator to prepare a `PreparedStatement` on that connection and bind `BOLT-M8`. The driver handles the positional value separately from the statement text. The act of creating a JDBC `PreparedStatement` does not itself prove that PostgreSQL has cached a server-side plan.
7. **Template** calls `executeQuery()` on the JDBC statement. **JDBC and database** execute the lookup; the caller waits for the driver rather than handing the work to a Spring executor.
8. **JDBC and database** return the `ResultSet` to **Template**. Spring uses a `RowMapperResultSetExtractor` to loop over it with `next()` and accumulate mapped values in a list.
9. **Template** invokes the row mapper declared in **Repository** for the current row. The callback receives the result set and a zero-based row number; this mapper only needs the result set.
10. The mapper from **Repository** returns a **StockItem** to **Template**, which adds it to the result list. If there were no rows, there would be no mapper invocation and the list would stay empty.
11. **Template** closes the result set and statement through JDBC. Those resources are no longer needed because the mapper copied the column values into a Java record.
12. **Template** calls `DataSourceUtils.releaseConnection(...)` for **JDBC and database**. With a pool and no enclosing transaction, releasing the connection makes it available to another borrower. If a Spring-managed JDBC transaction has bound a connection for the same `DataSource` to the current thread, Spring reuses it and leaves its final release to transaction completion.
13. **Template** returns the mapped list to **Named** after the query's resources have been handled.
14. **Named** passes the list to **Client**. It adapts SQL and parameters; it does not enforce the caller's row-count contract.
15. **Client** checks the size and returns an `Optional` to **Repository**. An empty list gives `Optional.empty()`, one mapped stock item gives a present value, and multiple items cause `IncorrectResultSizeDataAccessException`.

The update takes the same route through named parameter adaptation and statement execution but calls `PreparedStatement.executeUpdate()` instead. Spring binds the quantity into both positional slots corresponding to `:quantity`. There is no result-set loop and no mapper. `JdbcTemplate` returns the driver's affected-row count, and `reserve` converts it to a business result.

A JDBC `SQLException` takes a different path. `JdbcTemplate` releases the operation's resources and uses a `SQLExceptionTranslator` to turn the checked exception into a Spring `DataAccessException`, an unchecked exception with the original JDBC failure as its cause. That path is separate from the result-size check in `optional()`: too many rows can violate a Java method's contract even when the SQL ran without error.

The steps execute synchronously on the thread that invokes the repository, whether it is a platform thread or a virtual thread. A virtual thread can make waiting cheaper for the application, but it does not increase the number of database connections. A slow database call or mapper still occupies a connection, and an enclosing transaction can keep that connection after this particular operation has finished.

### See It Yourself

Turn on statement logging locally and call the lookup once for an existing SKU and once for a missing one. `JdbcTemplate` logs the SQL it executes, where you can see the named parameter has become `?`. The breakpoint in the mapper fires only for the existing row.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

To watch resource ownership, set breakpoints in `NamedParameterJdbcTemplate.query`, `DataSourceUtils.getConnection`, and `DataSourceUtils.releaseConnection`. Follow them in that order for the standalone lookup. Then repeat inside an existing Spring-managed JDBC transaction using the same `DataSource` and observe the connection being retained for the transaction. Use test data when enabling SQL logs; statements can contain sensitive literals even when this example uses placeholders.

**Key points**
- `sql(...)` and `param(...)` configure one call; a terminal method executes it.
- `NamedParameterJdbcTemplate` adapts the SQL; `JdbcTemplate` does the JDBC work.
- Spring acquires and releases through `DataSourceUtils` so the operation can participate in an existing transaction.
- The mapper runs while the result set is open, on the calling thread.

## Keep the Database in Charge Under Load

Consider two orders that each request five units of `BOLT-M8` when eight are available. The business rule is not “subtract five from whichever number Java saw.” It is “subtract five from the current stored count if that count is high enough.” Putting the condition in the final write lets PostgreSQL decide using the row it is about to change.

```mermaid
flowchart LR
    First["Order A requests five"] --> Guard["Guarded update"]
    Second["Order B requests five"] --> Guard
    Guard -->|First writer| Three["Eight becomes three"]
    Three --> Commit["First writer commits"]
    Guard -->|Competing writer| Wait["Wait for the row"]
    Wait --> Recheck["Recheck after commit"]
    Commit --> Recheck
    Recheck --> Reject["Zero rows changed"]
```
1. **Order A requests five** and **Order B requests five** both submit the **Guarded update** for the same SKU. Neither sends a replacement total computed in Java.
2. In this example, Order A is the **First writer**. The database locks the row for the update and **Eight becomes three** in that writer's transaction.
3. **First writer commits** makes the new count visible and releases the row lock.
4. Order B is the **Competing writer** and must **Wait for the row** if it reaches the update before Order A commits.
5. At PostgreSQL's default `READ COMMITTED` isolation level, the competing update can **Recheck after commit** against the new row. Three does not meet the condition `available >= 5`.
6. PostgreSQL reports **Zero rows changed** for Order B. The repository returns `false` rather than reporting a second success.

### Do Not Split the Check from the Write

The following class shows the mistake. Both requests can read eight and both can then write three. The nonnegative constraint still passes: it cannot tell that two callers were told they each reserved five units.

```java
package com.example.warehouse;

import org.springframework.jdbc.core.simple.JdbcClient;

public final class UnsafeStockReservation {

    private final StockRepository stockRepository;
    private final JdbcClient jdbcClient;

    public UnsafeStockReservation(
            StockRepository stockRepository, JdbcClient jdbcClient) {
        this.stockRepository = stockRepository;
        this.jdbcClient = jdbcClient;
    }

    public boolean reserve(String sku, int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("quantity must be positive");
        }

        var current = stockRepository.findBySku(sku);
        if (current.isEmpty() || current.orElseThrow().available() < quantity) {
            return false;
        }

        return jdbcClient.sql("""
                UPDATE warehouse_stock SET available = :remaining WHERE sku = :sku
                """)
                .param("remaining", current.orElseThrow().available() - quantity) // Can be stale.
                .param("sku", sku)
                .update() == 1;
    }
}
```

The right version is `StockRepository.reserve`: pass the requested quantity, not a previously calculated remaining total, and put the availability test in the update itself. Simply placing the two statements in a transaction at `READ COMMITTED` does not make the earlier read protect the later write. The single guarded write solves this one-row rule. If the use case also needs to insert a reservation record, decide how those two writes will commit or roll back together. At stronger isolation levels, also account for the possibility of a database error on a competing write rather than assuming it always returns zero.

### Keep SQL Structure Separate from Values

A `PreparedStatement` only helps with values that are actually bound. If you concatenate a SKU into SQL and then pass that SQL to `JdbcClient`, the SKU has already become part of the statement text. Even an ordinary SKU with an apostrophe can break that query. For a value, use `.param(...)`. For an SQL identifier, such as the column in an `ORDER BY`, choose from a fixed set of application-owned SQL fragments. Binding an identifier as though it were a value does not turn it into SQL syntax.

```java
package com.example.warehouse;

import org.springframework.jdbc.core.simple.JdbcClient;

public final class StockAvailabilityLookup {

    private final JdbcClient jdbcClient;

    public StockAvailabilityLookup(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    public int unsafeAvailability(String sku) {
        return jdbcClient.sql(
                        "SELECT available FROM warehouse_stock WHERE sku = '" + sku + "'") // SQL text changes.
                .query(Integer.class)
                .single();
    }

    public int boundAvailability(String sku) {
        return jdbcClient.sql("SELECT available FROM warehouse_stock WHERE sku = :sku")
                .param("sku", sku) // Bind the SKU as a value.
                .query(Integer.class)
                .single();
    }
}
```

Here `query(Integer.class)` is for a query that selects one column; the bound version still requires exactly one row because it calls `single()`. If an unknown SKU is normal for this method, choose `optional()` and make that possibility visible in the return type.

### Bound the Time and Rows per Call

A small SQL change can consume a large share of the pool. Reading one SKU by primary key and copying two columns is a different workload from materializing every stock row into a `List`. On a busy service, a long-running report holds a connection while it executes and while Spring reads its rows. Once the pool is full, even short reservations can wait for a connection. Increasing the pool size may just send more work to an already busy database.

For an export that can read a page at a time, use a bounded query. This PostgreSQL statement uses the last seen SKU as its cursor: the value from which the next page starts. Bind `:afterSku` to the previous page's last SKU and `:pageSize` to an application-validated limit. For the first page, use a statement without the `WHERE` clause.

```sql
SELECT sku, available
FROM warehouse_stock
WHERE sku > :afterSku
ORDER BY sku
LIMIT :pageSize;
```

The ordering key is unique, which gives each boundary a precise meaning. This query bounds the rows returned per call and lets the application release the connection between pages when no outer transaction holds it. It does not give the export a single point-in-time view if rows change between calls. If that consistency is a requirement, address it explicitly rather than assuming pagination provides it.

Keep row mappers cheap. Copying columns into a record is appropriate; calling another service from inside the mapper keeps the cursor and connection open during a network call. When requests slow down, distinguish time spent waiting to borrow a connection from time spent executing SQL or waiting for a row lock. Those delays look similar to callers but require different fixes.

**Key points**
- Put one-row business invariants in the write that changes the row.
- Bind data values; select dynamic SQL structure only from trusted, fixed fragments.
- Limit rows in SQL and keep mappers cheap so each operation holds its connection for less time.
- Identify pool waits, SQL execution time, and lock waits separately before tuning.

## What Spring JDBC Is NOT

```mermaid
flowchart LR
    JDBC["Spring JDBC"] --> Rows["SQL and mapped values"]
    Rows --> Changes["Explicit write for changes"]
    JDBC --> Thread["Caller waits for JDBC"]
    Thread --> Pool["Pool limits connections"]
    JDBC --> Work["One or more statements"]
    Work --> Boundary["Explicit transaction boundary"]
```
1. **Spring JDBC** turns **SQL and mapped values** into repository operations. Values read into Java are not tracked, so a change needs an **Explicit write for changes**.
2. With **Spring JDBC**, the **Caller waits for JDBC** to complete. The **Pool limits connections** regardless of how many Java threads can submit requests.
3. **Spring JDBC** can execute **One or more statements**, but they do not become one unit of work merely because the same template runs them. Define an **Explicit transaction boundary** when they must succeed or fail together.

### Not an Object Lifecycle Manager

An object-relational mapper tracks persistent objects and can detect changes to them for later writes. A `RowMapper` does neither. It creates a plain value from the columns you selected. Constructing a new `StockItem` with a different count does not update the database. That predictability is useful when you want to own the SQL and result shape. It costs you more explicit SQL and mapping if the application mostly loads and edits large connected object graphs.

### Not a Nonblocking Client

A blocking call waits for the work to finish before returning. `JdbcClient` is blocking because it uses JDBC, just like `JdbcTemplate`. Fluent calls change how you express the work, not how it waits. Wrapping the call in a task on another executor moves the wait to another thread; it does not remove the wait or release the connection while the driver is working.

### Not a Transaction Boundary

A transaction is a unit of database work that commits or rolls back together. Spring JDBC can join an existing Spring-managed JDBC transaction through `DataSourceUtils`, but calling `update()` twice does not define one. On a connection in autocommit mode, successful statements commit individually. If recording a reservation and decrementing stock must happen together, define the boundary around both operations. A guarded statement addresses the concurrent check and write; the transaction boundary addresses what belongs in the same commit.

**Key points**
- Mapped rows are ordinary Java values, not managed entities.
- Both JDBC APIs block the caller and consume real database connections.
- Templates participate in a transaction; they do not choose the business unit of work.

## Putting It All Together

Start from the question each repository method must answer. “Does this SKU exist, and what is its count?” calls for a query that returns zero or one row. “Did the reservation apply?” calls for a guarded update and an affected-row check. “Can I submit hundreds of new items efficiently?” calls for a batch and a separate decision about commit behavior.

```mermaid
flowchart LR
    Request["Warehouse operation"] -->|Look up stock| Find["JdbcClient optional query"]
    Request -->|Reserve stock| Update["JdbcClient guarded update"]
    Request -->|Import new stock| Batch["JdbcTemplate batch update"]
    Find --> Item["Optional stock item"]
    Update --> Result["Reservation applied or rejected"]
    Batch --> Counts["JDBC batch counts"]
```
1. **Warehouse operation** identifies the question the caller needs answered before choosing an API.
2. To **Look up stock**, use the **JdbcClient optional query**. The primary key bounds the result to zero or one row, and the mapper produces an **Optional stock item**.
3. To **Reserve stock**, use the **JdbcClient guarded update**. The predicate checks the current count, and the affected-row count says **Reservation applied or rejected**.
4. To **Import new stock**, use the **JdbcTemplate batch update**. It supplies multiple parameter sets for the insert and reports **JDBC batch counts**, which can include a marker for success without an exact count.

You can check the reservation contract directly in PostgreSQL before exercising the repository. Run this against the lesson's seeded data in a test database. The first update reports one affected row and returns `3`. The second reports zero affected rows and returns no row. The rollback leaves the seed data unchanged. `RETURNING` is here to make the stored value visible in the SQL client; the Java method omits it because it needs only the count.

```sql
BEGIN;

UPDATE warehouse_stock
SET available = available - 5
WHERE sku = 'BOLT-M8' AND available >= 5
RETURNING available;

UPDATE warehouse_stock
SET available = available - 5
WHERE sku = 'BOLT-M8' AND available >= 5
RETURNING available;

ROLLBACK;
```

That checks the predicate and the row count, not contention. To see the concurrent behavior at `READ COMMITTED`, run the first update in one database session and leave its transaction open. Run the same update in a second session. It waits for the first transaction to finish. If the first session commits, the second update reports zero changed rows; if the first rolls back, the second can apply the reservation. Use disposable data for this check because committing the first transaction changes the starting count.

Keep the split of responsibilities visible in code review. The database enforces the row invariant; SQL shapes the result; the mapper reads the row; Spring manages the JDBC call; and the repository turns the count or mapped value into a business outcome. That split lets you debug the warehouse service one layer at a time instead of rewriting resource-handling code for every query.

**Key points**
- Choose the API and terminal operation from the result the caller actually needs.
- Verify the SQL contract with concrete data before testing how competing callers behave.
- Keep business rules in the repository and database, and let Spring own the JDBC mechanics.
