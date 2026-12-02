# Connection Pooling with HikariCP

At noon, the order service starts returning errors. Its `SELECT` still takes only a few milliseconds when you run it directly in PostgreSQL. But the failing requests never get as far as running that query: they time out waiting for a database connection.

A database connection is a live channel to a database session. PostgreSQL JDBC normally opens a network socket, negotiates encryption if configured, and authenticates before the application can send SQL. Closing that physical connection ends the session. Repeating that work for every request makes a short query pay for connection setup every time.

So the service switches to reusing connections. Each request borrows one while it needs the database and returns it when it is done. The next request can use the same physical connection without repeating the handshake. The service also sets a limit so a burst of requests cannot open hundreds of database sessions from one application instance.

The next incident reveals the other half of the design. The service borrows connections for transactions, which group database operations into a unit that commits or rolls back. It then waits for a payment provider inside those transactions. Reusing connections made setup cheaper, but it did not make a connection available while a request was still holding it.

**A connection pool keeps a bounded set of physical database connections, lends them to callers, and reuses them when callers return them.**

## The Problem a Pool Solves

Java Database Connectivity, or JDBC, is the Java API for talking to a relational database. JDBC exposes a connection through `java.sql.Connection`. The `DataSource` interface is the application’s entry point for getting one. The interface does not promise pooling: that depends on the implementation. HikariCP is the pool implementation Spring Boot normally selects when the JDBC starter supplies it and you have not configured another `DataSource`.

With HikariCP, the `Connection` your code receives is a *logical connection*: a wrapper that represents one borrower’s access to a physical connection. Closing the wrapper ends the loan. The pool can keep the underlying PostgreSQL session open and lend it to another caller. The wrapper should not be used after closing, and two borrowers should not share it.

```mermaid
flowchart LR
    A["Order lookup"] -->|Borrows| B["HikariCP"]
    B -->|Lends a wrapper for| C["PostgreSQL session"]
    C -->|Runs SQL for| A
    A -->|Closes wrapper| B
    B -->|Keeps healthy session| C
```
1. **Order lookup** asks **HikariCP** for a connection just before it needs to run SQL.
2. **HikariCP** lends a wrapper for a **PostgreSQL session** that no other borrower is using.
3. The **PostgreSQL session** runs SQL for **Order lookup**. The wrapper forwards JDBC calls to the driver.
4. **Order lookup** closes the wrapper when its work is done. That returns the loan to **HikariCP**.
5. **HikariCP** keeps the **PostgreSQL session** for reuse if it is safe to do so. A broken or retired connection is closed instead.

The pool saves connection setup work, but it also limits how many sessions this application instance can open through that pool. Suppose all 12 connections are borrowed. The 13th caller waits for a usable connection. It can claim one returned by another borrower or a replacement if an entry is evicted. If no usable connection can be acquired, the wait can time out. PostgreSQL’s spare capacity does not let the caller bypass the pool cap. This is a form of *backpressure*: when a resource is full, callers wait or fail rather than creating more of it.

The cap is not a limit on incoming requests. A burst can still leave many request threads waiting for the same 12 connections. Nor does the cap imply that 12 simultaneous queries are good for the database. Some borrowers may be blocked on locks, and some may be holding connections without running SQL at all. That distinction matters when you diagnose a full pool.

A long-running service that repeatedly needs JDBC connections benefits from reuse. A one-off program that opens one connection and exits may not need a pool. At the other extreme, do not create a pool per request or per customer without budgeting for all of them. Each pool has its own cap and can keep its own idle sessions.

**Key points**
- Reuse saves connection setup work; it does not make SQL faster.
- Closing a pooled `Connection` normally returns a loan, not a database session.
- A pool caps its connections, not the requests waiting for them.

## Configure It and Borrow Correctly

For a JDBC-only order service, add the following dependencies to a Maven project managed by Spring Boot. The JDBC starter brings in Spring’s JDBC support and HikariCP. The PostgreSQL driver implements the JDBC operations that HikariCP delegates to. A service already using `spring-boot-starter-data-jpa` normally gets HikariCP through that starter, so it does not need to add the JDBC starter just to get a pool.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-jdbc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
</dependencies>
```

Put the connection settings and pool settings in `application.yml`. Here, a *busy* connection is borrowed, and an *idle* connection is open but available. The pool name makes this pool easier to identify in logs and metrics. The numbers below are example settings for one service, not sizing defaults for every workload.

```yaml
spring:
  datasource:
    url: "${ORDERS_DB_URL}"
    username: "${ORDERS_DB_USER}"
    password: "${ORDERS_DB_PASSWORD}"
    hikari:
      pool-name: orders
      maximum-pool-size: 12
      minimum-idle: 4
      idle-timeout: 300000
      connection-timeout: 750
      validation-timeout: 500
```

- `maximum-pool-size: 12` caps the pool at 12 managed connections, counting busy and idle together. Four idle connections are not four extra slots. A retiring session can briefly remain open at PostgreSQL after HikariCP removes it from the pool’s count.
- `minimum-idle: 4` is the number of idle connections HikariCP tries to maintain when there is room. It is not a reservation: with all 12 borrowed, idle is zero.
- `idle-timeout: 300000` makes excess idle connections eligible for retirement after five minutes idle. Retirement is periodic, not exact to the millisecond. This setting matters only when `minimum-idle` is below `maximum-pool-size`; it does not interrupt a borrower.
- `connection-timeout: 750` gives a caller about 750 milliseconds to acquire a usable connection. It does not limit SQL execution, a transaction’s duration, or the driver’s socket reads.

HikariCP’s default maximum is 10, and if `minimum-idle` is unset it defaults to the maximum. That gives a fixed-size target: the pool aims to keep all of its capacity open, and `idle-timeout` does not shrink it. In this example, a lower minimum lets the service release excess idle sessions after a quiet period. The trade-off is that a new burst may have to wait for physical connections to be created.

```mermaid
flowchart TD
    A["Acquisition from a running pool"] --> B{"Can an entry be claimed now?"}
    B -->|Yes| D{"Eligible and passes any needed validation?"}
    B -->|No| C["Wait for a returned or newly created entry"]
    C -->|Entry claimed| D
    C -->|Wait times out| F["Acquisition fails"]
    D -->|Yes| E["Lend connection wrapper"]
    D -->|No| G["Discard entry"]
    G -->|Budget remains| B
    G -->|No budget remains| F
```
1. HikariCP tries to claim an available pool entry. If it cannot, it waits for a returned or newly created entry.
2. After claiming an entry, HikariCP checks whether it is marked for retirement and validates it when needed. It lends a wrapper only if the entry passes those checks.
3. If HikariCP discards an entry, it retries with the remaining acquisition budget. If that budget is exhausted or the wait for an entry times out, acquisition fails before the caller runs its query.
4. `connection-timeout` is not a hard wall-clock deadline for `getConnection()`: validation can extend the call, and the first call can also do pool startup work.

Use an `orders` table with an ID and a status so the examples can focus on ownership of the connection:

```sql
CREATE TABLE orders (
    id bigint PRIMARY KEY,
    status text NOT NULL
);

INSERT INTO orders (id, status) VALUES (42, 'PAID');
```

The following class illustrates the wrong way to use the pool. Both the statement and result set are closed, but neither owns the connection. A caller that returns from this method has no reference left with which to return the loan.

```java
package com.example.orders;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import javax.sql.DataSource;

public final class LeakyOrderLookup {
    private final DataSource dataSource;

    public LeakyOrderLookup(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public String findStatus(long orderId) throws SQLException {
        Connection connection = dataSource.getConnection(); // This loan is never returned.
        try (PreparedStatement statement = connection.prepareStatement(
                "select status from orders where id = ?")) {
            statement.setLong(1, orderId);
            try (ResultSet rows = statement.executeQuery()) {
                return rows.next() ? rows.getString("status") : null;
            }
        }
    }
}
```

`javax.sql.DataSource` is a Java SE interface, not a pre-Jakarta enterprise API. If you use JDBC directly outside a Spring-managed transaction, put the connection itself in try-with-resources so it closes on both normal and exceptional exits.

For ordinary Spring JDBC code, use `JdbcTemplate`, a helper that manages JDBC resource ownership and participates in Spring-managed transactions. It returns the connection after the operation when no Spring scope holds it. If the connection is bound to a transaction or an active transaction synchronization, Spring retains it until that scope cleans it up.

```java
package com.example.orders;

import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class OrderStatusLookup {
    private final JdbcTemplate jdbc;

    public OrderStatusLookup(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<String> findStatus(long orderId) {
        List<String> statuses = jdbc.query(
                "select status from orders where id = ?",
                (resultSet, rowNumber) -> resultSet.getString("status"),
                orderId); // JdbcTemplate manages the connection loan.
        return statuses.stream().findFirst();
    }
}
```

An invocation with `42` returns `Optional.of("PAID")` against the example data. The result contains a materialized `String`, so processing it later does not keep JDBC resources open. The example deliberately does not hand a live `ResultSet` to its caller: that would move both the connection lifetime and the cleanup obligation across the method boundary.

**Key points**
- Budget `maximum-pool-size` for busy and idle connections together.
- `minimum-idle` sets a target; `idle-timeout` retires only excess idle capacity.
- `connection-timeout` limits the wait to borrow, not the work done after borrowing.
- Let `JdbcTemplate` manage JDBC resources unless you need direct control.

## Under the Hood

### What Spring Builds

Spring Boot’s JDBC auto-configuration, `DataSourceAutoConfiguration`, makes a `DataSource` available when the application meets the conditions for a JDBC data source and has not supplied its own. With HikariCP on the classpath and no competing configuration, the selected implementation is `HikariDataSource`. Boot binds the URL and credentials from `spring.datasource` and the implementation settings from `spring.datasource.hikari`. Its JDBC template auto-configuration supplies the `JdbcTemplate` used by `OrderStatusLookup`.

Constructing the `HikariDataSource` bean is not the same event as opening all of its physical connections. In Boot’s usual setup, Hikari starts the pool on the first call to `HikariDataSource.getConnection()`. Database work during startup can trigger that call before any request arrives. For example, a migration or a database initializer can be the first borrower. Do not infer from the existence of the bean that all sessions are ready, or from a successful application start that a later acquisition cannot fail.

Starting the pool creates a `HikariPool`, which maintains its connections as `PoolEntry` objects in a `ConcurrentBag`. A pool entry represents a physical connection and its bookkeeping. The bag is a concurrent collection that lets borrowers claim entries and lets the pool hand returned entries to waiting callers. Creating a physical JDBC connection takes actual I/O: the driver opens and authenticates a session. Keeping the entry in the bag lets later borrowers skip that work.

### What One Query Does

The sequence below follows `findStatus(42)` with a pool already running, no connection bound to the caller’s thread for this `DataSource`, and no active Spring transaction synchronization. The JDBC lane represents the PostgreSQL JDBC driver, which sends SQL to PostgreSQL. The caller’s thread runs `JdbcTemplate`, acquisition, the JDBC query, and result mapping. The pool uses separate background workers to add or close physical connections and a scheduled housekeeping task to maintain idle capacity.

```mermaid
sequenceDiagram
    participant L as Lookup
    participant T as Template
    participant U as DataSourceUtils
    participant H as Hikari
    participant D as JDBC
    L->>T: query status
    T->>U: getConnection
    U->>H: getConnection (no bound connection)
    H-->>U: connection wrapper
    U-->>T: borrowed connection
    T->>H: prepare, bind and execute
    H->>D: delegate JDBC calls
    D-->>H: result set
    H-->>T: wrapped result set
    T->>T: map rows
    T->>H: close result set and statement
    H->>D: close driver result set and statement
    T->>U: releaseConnection
    U->>H: close wrapper (loan is not thread-bound)
    T-->>L: mapped statuses
```
1. **Lookup** calls **Template** with SQL, the ID parameter, and a function that maps a row to its status.
2. **Template** calls `DataSourceUtils.getConnection()`. **DataSourceUtils** looks for a `ConnectionHolder` bound to the caller’s thread for this `DataSource`.
3. With no bound connection, **DataSourceUtils** calls **Hikari** through `HikariDataSource.getConnection()`. `HikariPool.getConnection()` asks the bag for an entry.
4. **Hikari** claims an entry and gives **DataSourceUtils** a new connection wrapper for that loan. An entry that has been marked for retirement, or fails a needed validation check, is discarded rather than lent.
5. With no active synchronization to bind the loan, **DataSourceUtils** returns the borrowed connection to **Template** without binding it to the thread.
6. **Template** prepares the statement, binds the order ID, and executes the prepared statement through JDBC wrappers in **Hikari**.
7. **Hikari** delegates those calls to **JDBC**. The driver sends the query to PostgreSQL; HikariCP does not execute or schedule the SQL itself.
8. **JDBC** returns a result set to **Hikari**, representing the rows the driver makes available from PostgreSQL.
9. **Hikari** passes a wrapped result set to **Template**. The template maps the rows to Java values, then closes the result set and statement.
10. **Template** calls `DataSourceUtils.releaseConnection()`, which checks whether the loan is thread-bound.
11. The loan is not bound, so **DataSourceUtils** closes the wrapper. **Hikari** can return a healthy entry to the bag or hand it off to a waiter.
12. **Template** returns the mapped statuses to **Lookup**. The list no longer needs the connection.

### What Changes Under Load or Inside a Transaction

When no entry can be claimed immediately, the bag’s borrow path can notify the pool that a caller is waiting. If there is room below `maximum-pool-size`, a connection-creation worker can open a physical connection. The waiting thread can take that new entry, take one returned by another borrower, or time out. The acquisition deadline limits the caller’s wait; it does not stop a driver connection attempt already running on a background worker. Configure driver-level connection and network timeouts separately if your failure budget depends on them.

Returning a loan is more than marking an entry as available. On the close path in `ProxyConnection`, HikariCP closes statements it still tracks, rolls back uncommitted work when it detects that cleanup is needed, and restores selected JDBC settings whose changes it tracks, such as auto-commit and read-only mode, to the pool defaults. This prevents the next borrower from inheriting common JDBC state from the previous one. It is not a general reset of everything you can do to a PostgreSQL session using SQL.

For a local Spring JDBC transaction, a `DataSourceTransactionManager` obtains a connection and binds a `ConnectionHolder` to the current thread via `TransactionSynchronizationManager`. `DataSourceUtils` then finds that holder and lets successive `JdbcTemplate` calls reuse the same connection. When an individual query releases it, Spring leaves it bound. When the transaction commits or rolls back, the transaction manager cleans up the binding and releases the loan. This is why a method can finish its last query but still hold a connection while it does other work.

### See It Yourself

Run one lookup under a debugger. Break in `DataSourceUtils.doGetConnection()`, `HikariPool.getConnection()`, and `ProxyConnection.close()`. On the first break, look for a connection already bound to the thread. On the second, distinguish the reused pool entry from the wrapper created for this loan. On the third, step past the wrapper close and watch the entry return to the pool. Repeat with the lookup called from a Spring-managed JDBC transaction: the close occurs at transaction cleanup, not when the lookup returns.

For a second view, add these settings to `application.yml` during a local experiment:

```yaml
logging:
  level:
    com.zaxxer.hikari: DEBUG
```

Watch startup and pool maintenance in the logs. Look at PostgreSQL at the same time: after the lookup returns, a PostgreSQL session can still exist even though the Java wrapper is closed. That surviving session is what the next query can reuse.

**Key points**
- Boot creates the `DataSource` bean; a physical connection is opened by the driver when the pool creates an entry.
- The caller borrows a wrapper around a pool entry, not a new physical session for every query.
- A Spring-managed JDBC transaction can keep the same loan across several operations.
- Wrapper cleanup resets tracked JDBC state, not arbitrary SQL session state.

## Size for Load and Diagnose Exhaustion

Start with a database connection budget across the whole deployment. If the database can spare 72 sessions for the order service and as many as six service instances can run during a rolling deployment, a cap of 12 per instance uses the entire budget for managed pool entries. Set the caps lower if you need headroom for retiring sessions that are still closing while replacements open. Reserve capacity for other applications, migration jobs, and administration before allocating the service’s share. Count every pool in every process that can be live at once.

Next, measure *hold time*: the interval from acquisition to return. If 200 successful requests per second each hold one connection for 20 milliseconds on average, that workload needs about four borrowed connections on average at steady state: `200 × 0.020 = 4`. If a change stretches the hold time to 100 milliseconds at the same arrival rate, the corresponding demand is about 20. A pool capped at 12 cannot sustain that combination. The arithmetic estimates average demand; it does not account for bursts, uneven query costs, or lock contention.

```mermaid
flowchart TD
    A["Acquisition timeouts"] --> B{"What did the pool show during the incident?"}
    B -->|Active at cap with sustained waiters| C["Inspect connection hold time"]
    B -->|Total below cap with sustained waiters| D["Inspect connection creation and validation"]
    B -->|Other or unclear| G["Correlate timeout timestamps with pool metrics and logs"]
    C --> E["Check SQL and transactions"]
    D --> F["Check driver and database"]
```
1. **Acquisition timeouts** tell you callers failed to borrow in time, not why.
2. Compare active, idle, total, and pending counts during the incident. Total includes idle connections, so total at the cap does not imply active at the cap.
3. If active connections are at the cap and callers keep waiting, **Inspect connection hold time** and **Check SQL and transactions** for blocked statements, slow queries, and application work inside transactions.
4. If total connections stay below the cap while callers wait, **Inspect connection creation and validation**. **Check driver and database** logs for authentication failures, network problems, and server connection limits.
5. If neither pattern is clear, **Correlate timeout timestamps with pool metrics and logs** rather than diagnosing from a snapshot taken after traffic subsides.

With the Actuator starter on the classpath, Boot can bind HikariCP metrics to Micrometer, its metrics facade. Compare `hikaricp.connections.active`, `hikaricp.connections.idle`, and `hikaricp.connections.pending` for the `orders` pool. Here, *active* means borrowed, not executing SQL; *pending* means callers waiting to acquire. Compare those signals with `hikaricp.connections.acquire`, which measures acquisition time, and `hikaricp.connections.usage`, which measures how long returned loans were held. A connection that never comes back will not appear as a completed hold in that timer.

PostgreSQL gives you the database side of the picture. Run this as the service role, or from a monitoring role that can see the service’s session details. Replace `orders_app` with the database login used by the example service.

```sql
SELECT pid,
       state,
       wait_event_type,
       wait_event,
       clock_timestamp() - xact_start AS transaction_age
FROM pg_stat_activity
WHERE datname = current_database()
  AND usename = 'orders_app'
ORDER BY xact_start NULLS LAST;
```

`state = 'idle'` means PostgreSQL is waiting for another command. That could be a connection available in HikariCP or a borrowed connection whose owner is doing other work. `state = 'idle in transaction'` means the database is waiting for a command while a transaction remains open. An old transaction in that state can retain locks and can interfere with database cleanup. A query waiting on a lock is a different case: look at `wait_event_type` and `wait_event` alongside its state. Pool metrics and database state answer different questions; use both.

Handle each timeout at the layer it controls. A PostgreSQL statement limit, `statement_timeout`, limits server-side statement work; it cannot free a loan held by Java code that is waiting for an HTTP response. A short acquisition timeout limits how long that Java code’s peers wait to borrow; it cannot fix a slow query. Leave enough of the request deadline for the SQL and response after acquisition, and do not immediately retry every acquisition failure. Retries add new waiters to the same bottleneck.

Also distinguish idle retirement from connection age. `max-lifetime` limits how long HikariCP keeps a physical connection in service. A connection that reaches that age while borrowed is retired after it comes back, not taken away mid-query. When a database proxy or other infrastructure enforces a known maximum connection age, configure HikariCP to retire connections before that limit where possible. That reduces the chance of lending out a session that the infrastructure is about to disconnect; it cannot prevent a network failure during a query.

**Key points**
- Budget across replicas, including overlap during deployments, before choosing a per-pool cap.
- Measure acquisition and hold time separately; a fast query can live inside a long loan.
- Compare HikariCP’s borrower counts with PostgreSQL’s session states before changing the cap.
- Acquisition, statement execution, idle retirement, and maximum age are different limits.

## What Connection Pooling Is NOT

### Not a Query Cache

A query cache saves an earlier result so later callers may avoid running the same query. HikariCP saves connections, not results. Two calls to `findStatus(42)` still execute two SQL statements, even if both use the same PostgreSQL session. If each query scans too much data, look at the query plan and indexes. Raising the pool size can let more expensive statements compete for the same database resources.

### Not a Transaction Manager

HikariCP lends connections. Spring’s transaction manager decides when a unit of work commits or rolls back. A common mistake is to place a remote payment call between two database statements in a JDBC transaction. The connection remains borrowed while the remote call waits. If the provider succeeds but your transaction later rolls back, the rollback does not undo the remote payment.

The SQL below contrasts those two boundaries. It is a sketch of the commands a service sends, not an instruction to turn a failed payment into a `PAID` row. The remote call occurs in application code between transactions in the second version.

```sql
-- Wrong: waiting for the provider keeps the transaction open.
BEGIN;
UPDATE orders SET status = 'PAYMENT_PENDING' WHERE id = 42;
-- The application waits for the payment provider here.
UPDATE orders SET status = 'PAID' WHERE id = 42;
COMMIT;
```

```sql
-- Right when the workflow supports separate commits.
BEGIN;
UPDATE orders SET status = 'PAYMENT_PENDING'
WHERE id = 42 AND status = 'NEW';
COMMIT;

-- Call the provider outside the database transaction.

BEGIN;
UPDATE orders SET status = 'PAID'
WHERE id = 42 AND status = 'PAYMENT_PENDING';
COMMIT;
```

In the second version, call the provider only if the first update actually moved the order to `PAYMENT_PENDING`, and record `PAID` only after confirmed success. Separate commits allow the service to return the first loan before calling the provider. They also expose an intermediate state. A production design must recover if the service crashes after the provider succeeds but before it records `PAID`. That typically means identifying the payment attempt durably, making repeated provider calls safe for the same attempt, and reconciling uncertain outcomes. Short transactions are useful, but they do not remove that design work.

```mermaid
flowchart LR
    A["Record payment pending"] --> B["Commit and return loan"]
    B --> C["Call payment provider"]
    C -->|Success confirmed| D["Record paid"]
    C -->|Outcome uncertain| E["Reconcile attempt"]
```
1. **Record payment pending** claims the order for this payment workflow in a short transaction.
2. **Commit and return loan** makes that state durable and releases the connection before remote I/O.
3. **Call payment provider** runs without holding a loan from the first transaction.
4. If success is confirmed, **Record paid** borrows a connection for a new short transaction. A crash before that commit still leaves a pending attempt to reconcile.
5. If the outcome is uncertain, **Reconcile attempt** determines what the provider did before the service decides whether to record success or try again.

### Not a Fresh PostgreSQL Session per Borrower

The next borrower may inherit the same PostgreSQL session. For example, a session-level `SET statement_timeout` can affect later borrowers because HikariCP does not parse that SQL to detect and undo it. For a rule that applies only within a transaction, PostgreSQL provides `SET LOCAL`, whose effect ends when the transaction ends.

```sql
-- Wrong for a per-operation limit: this changes session state.
SET statement_timeout = '250ms';
SELECT status FROM orders WHERE id = 42;

-- Right for a per-transaction limit: it ends with this transaction.
BEGIN;
SET LOCAL statement_timeout = '250ms';
SELECT status FROM orders WHERE id = 42;
COMMIT;
```

These are alternatives. If you try the first one on a session, use a new session or reset the setting before testing the second. In Spring transaction code, issue `SET LOCAL` and the query through the same transaction-bound connection and let Spring own the commit. The bound connection matters because setting a limit on one session does nothing for a query sent on another.

**Key points**
- Reusing a connection does not reuse query results.
- Keep unrelated remote waits outside database transactions when the workflow can handle separate commits.
- Scope temporary PostgreSQL settings to the transaction instead of assuming pool return clears them.

## Putting It All Together

The order service now has a pool cap derived from the deployment budget, not from the number of request threads. Its settings target four idle connections and permit up to 12 managed connections per instance; more than four can be idle before excess connections retire. A lookup borrows through `JdbcTemplate`, maps the result, and releases the loan. The payment path commits before making its remote call and borrows again only when it has a database change to make.

Before shipping, run a load test with the expected traffic mix against a representative database. Measure the delay from request arrival to completion as well as the time spent acquiring and holding loans. Then test a slow database and a slow payment provider separately. The point is not to find a universal pool size; it is to learn which dependency consumes the service’s time budget and what happens to other requests when it does.

```mermaid
flowchart LR
    A["Budget database sessions"] --> B["Set pool limits"]
    B --> C["Keep loans short"]
    C --> D["Test load and failures"]
    D --> E["Tune from measurements"]
```
1. **Budget database sessions** starts with the database capacity available to this workload and the highest number of service instances that can run at once.
2. **Set pool limits** translates that budget into a per-instance maximum, an idle target, and an acquisition deadline that fits the request budget.
3. **Keep loans short** puts SQL and row mapping inside the borrow window and unrelated work outside it where correctness permits.
4. **Test load and failures** checks whether waiters pile up, transactions stay open, or connection creation fails under realistic conditions.
5. **Tune from measurements** changes the part that is actually limiting throughput. Increase the cap only if the database has room and the evidence shows that more concurrent database work, rather than shorter holds, will help.

The decision to remember during an incident is simple: if the pool has waiters, first ask what the current borrowers are doing. If they are waiting on a lock, adding borrowers can make the queue larger without releasing the lock. If the pool is below its cap and cannot open sessions, increasing the cap does nothing for authentication or network failures. The pool gives you a clear place to observe the contention; the fix depends on what you find there.

**Key points**
- Choose limits for the database budget and the request deadline, not the thread count.
- Test connection creation failures separately from long connection holds.
- Change pool size only after identifying what makes callers wait.
