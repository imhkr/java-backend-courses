# Transaction Propagation and Isolation

A pickup shop has one `MUG-1` left. Two checkout requests read `available = 1`. Each decides it can accept the order, writes `available = 0`, and creates a reservation. The stock count looks right, but two customers expect the same mug.

Wrapping each checkout in a database transaction makes its stock update and reservation succeed or fail together. It does not, by itself, stop both requests from making a decision based on the same stock count. The decision needs to move into the update.

Checkout has two other rules. The shop wants a record of each attempt, even when no reservation is made. And if a customer's requested pickup alias is already taken, the shop still wants to reserve the mug.

The revised checkout uses one transaction for stock and the reservation, a separate transaction for the attempt record, and a point inside the order transaction that it can roll back to if claiming the alias fails. A conditional stock update lets PostgreSQL decide which request gets the last unit.

**Transaction propagation determines how a call uses an existing transaction or starts a new one, while transaction isolation determines what concurrent transactions can observe and which conflicting outcomes the database allows.**

## Choose the Boundary Before the Setting

A database transaction groups work that the database either commits or rolls back. A commit makes the changes permanent; a rollback discards them. Before choosing a Spring setting, ask which changes must share that outcome. Stock and the reservation must agree. The attempt records what the customer tried, not what the shop sold.

Spring distinguishes a *logical transaction scope* from a *physical transaction*. Each method call that Spring intercepts for transaction management gets a logical scope with its own rules. Several scopes can share one physical transaction. In this JDBC application, that physical transaction runs on one database connection.

```mermaid
flowchart TD
    Checkout["Checkout"] --> Order["Order transaction"]
    Checkout --> Attempt["Attempt transaction"]
    Attempt --> Row["Attempt row"]
    Order --> Stock["Stock and reservation"]
    Order --> Alias["Pickup alias savepoint"]
```
1. `Checkout` opens the `Order transaction`, which owns the final decision to commit the reservation or roll it back.
2. `Checkout` opens an independent `Attempt transaction` before changing stock. The order transaction stays open while the attempt runs.
3. The `Attempt transaction` inserts and commits the `Attempt row`. It records the request, not its result.
4. The `Order transaction` resumes and changes `Stock and reservation` together. A failure in either operation rolls back both.
5. The `Order transaction` creates a `Pickup alias savepoint`, a marked position inside that transaction. Rolling back to it can undo the alias operation without undoing the earlier stock and reservation changes.

### Read the propagation options as call rules

`REQUIRED`, the default, joins an existing transaction or starts one if there isn't one. Use it when the caller and callee should share a commit. If the callee must never run on its own, `MANDATORY` expresses that requirement by rejecting a call with no transaction.

`REQUIRES_NEW` suspends Spring's association with the existing transaction and starts an independent one. The first transaction remains open at the database. `NESTED` uses a savepoint when a transaction exists and the manager supports it; without an existing transaction, it starts one. Choose between them by asking whether the inner changes should survive an outer rollback.

`SUPPORTS` joins a transaction if one exists and otherwise runs without a physical transaction. `NOT_SUPPORTED` runs without a transaction and suspends any existing one for the duration. `NEVER` rejects a call if a transaction exists. These options are useful for stating a requirement, but running without a transaction does not make a series of writes atomic.

A rollback rule answers a different question: which failure causes a scope to roll back? By default, `@Transactional` rolls back on `RuntimeException` and `Error`, not on checked exceptions. For a checked exception that should abort the work, name it in `rollbackFor` rather than assuming every thrown exception means rollback.

**Key points**
- Choose propagation based on which changes must share a commit.
- An intercepted method call can add a logical scope without opening a new database transaction.
- `REQUIRES_NEW` gives independent durability; `NESTED` gives partial undo within the same transaction.

## Write the Transaction Boundaries

Use a Spring Boot 4.2.0 project with `org.springframework.boot:spring-boot-starter-jdbc` and `org.postgresql:postgresql` as a runtime dependency. Boot supplies a `DataSource`, which provides connections, and a `JdbcClient`, which runs SQL. Declare a `JdbcTransactionManager` explicitly so the examples use one known manager and reject incompatible settings on participating calls.

```java
package com.example.reservation;

import javax.sql.DataSource;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@SpringBootApplication
@EnableTransactionManagement(proxyTargetClass = true)
public class ReservationApplication {
    public static void main(String[] args) {
        SpringApplication.run(ReservationApplication.class, args);
    }

    @Bean
    JdbcTransactionManager transactionManager(DataSource dataSource) {
        var manager = new JdbcTransactionManager(dataSource);
        manager.setValidateExistingTransaction(true); // Reject incompatible joins.
        return manager;
    }
}
```

Use `src/main/resources/application.yml` to point at an empty PostgreSQL database named `shop`. Supply the password through `SHOP_DB_PASSWORD`.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/shop
    username: shop
    password: "${SHOP_DB_PASSWORD}"
```

Save the following as `schema.sql` at the project root and apply it once. The attempt table deliberately has no foreign key to `reservation`: an attempt can exist before a reservation or without one. The alias, in contrast, must reference a real reservation.

```sql
CREATE TABLE inventory (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

CREATE TABLE reservation (
    id uuid PRIMARY KEY,
    sku text NOT NULL REFERENCES inventory (sku)
);

CREATE TABLE reservation_attempt (
    attempt_id uuid PRIMARY KEY,
    reservation_id uuid NOT NULL,
    sku text NOT NULL
);

CREATE TABLE pickup_alias (
    alias_code text PRIMARY KEY,
    reservation_id uuid NOT NULL REFERENCES reservation (id)
);

INSERT INTO inventory (sku, available) VALUES ('MUG-1', 2);
```

```bash
psql -h localhost -U shop -d shop -v ON_ERROR_STOP=1 -f schema.sql
```

`Stock` puts the availability test in the write. The update count tells checkout whether it acquired a unit. This example treats an unknown SKU as unavailable.

```java
package com.example.reservation;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class Stock {
    private final JdbcClient jdbc;

    public Stock(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(propagation = Propagation.REQUIRED)
    public void reserveOne(String sku) {
        int changed = jdbc.sql("""
                UPDATE inventory
                SET available = available - 1
                WHERE sku = :sku AND available > 0
                """) // Test and decrement in the same statement.
                .param("sku", sku)
                .update();
        if (changed == 0) {
            throw new SoldOutException(sku);
        }
    }

    public static final class SoldOutException extends RuntimeException {
        public SoldOutException(String sku) {
            super("No available unit for " + sku);
        }
    }
}
```

`AttemptLog` opens a separate transaction. It generates a new attempt ID so separate attempts can refer to the same reservation ID without overwriting one another.

```java
package com.example.reservation;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AttemptLog {
    private final JdbcClient jdbc;

    public AttemptLog(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW) // Commit the attempt independently.
    public void record(UUID reservationId, String sku) {
        jdbc.sql("""
                INSERT INTO reservation_attempt (attempt_id, reservation_id, sku)
                VALUES (:attemptId, :reservationId, :sku)
                """)
                .param("attemptId", UUID.randomUUID())
                .param("reservationId", reservationId)
                .param("sku", sku)
                .update();
    }
}
```

`PickupAliases` uses a savepoint. If the alias already exists, PostgreSQL rejects the insert, and Spring rolls back to the savepoint before handing the exception to checkout.

```java
package com.example.reservation;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PickupAliases {
    private final JdbcClient jdbc;

    public PickupAliases(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(propagation = Propagation.NESTED) // Roll back a failed claim to a savepoint.
    public void claim(UUID reservationId, String aliasCode) {
        jdbc.sql("""
                INSERT INTO pickup_alias (alias_code, reservation_id)
                VALUES (:aliasCode, :reservationId)
                """)
                .param("aliasCode", aliasCode)
                .param("reservationId", reservationId)
                .update();
    }
}
```

`Checkout` calls separate Spring beans so each call crosses a *proxy*: a wrapper that applies transaction rules around the target method. The order uses `READ_COMMITTED`, which in PostgreSQL means an ordinary query sees data committed before that statement began, plus the transaction's own changes. A later query in the same transaction can see newer commits.

```java
package com.example.reservation;

import java.util.UUID;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class Checkout {
    private final JdbcClient jdbc;
    private final Stock stock;
    private final AttemptLog attempts;
    private final PickupAliases aliases;

    public Checkout(JdbcClient jdbc, Stock stock, AttemptLog attempts,
                    PickupAliases aliases) {
        this.jdbc = jdbc;
        this.stock = stock;
        this.attempts = attempts;
        this.aliases = aliases;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public ReservationResult reserve(UUID reservationId, String sku, String aliasCode) {
        attempts.record(reservationId, sku);
        stock.reserveOne(sku); // Let sold-out abort the order transaction.
        jdbc.sql("INSERT INTO reservation (id, sku) VALUES (:id, :sku)")
                .param("id", reservationId)
                .param("sku", sku)
                .update();

        if (aliasCode != null) {
            try {
                aliases.claim(reservationId, aliasCode);
                return new ReservationResult(reservationId, true);
            } catch (DuplicateKeyException taken) {
                // The nested scope has already rolled back the failed claim.
                return new ReservationResult(reservationId, false);
            }
        }
        return new ReservationResult(reservationId, false);
    }

    public record ReservationResult(UUID reservationId, boolean aliasClaimed) {}
}
```

Catching the alias conflict works because the nested scope can undo its work. The wrong version applies the same pattern to `Stock`, which joins the order transaction instead. A structured return value cannot clear a *rollback-only marker*: Spring's record that the shared transaction must not commit.

```java
package com.example.reservation;

import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Profile("transaction-demo")
public class WrongCheckout {
    private final Stock stock;

    public WrongCheckout(Stock stock) {
        this.stock = stock;
    }

    @Transactional
    public boolean tryReserveStock(String sku) {
        try {
            stock.reserveOne(sku);
            return true;
        } catch (Stock.SoldOutException soldOut) {
            return false; // Wrong: the shared transaction is already rollback-only.
        }
    }
}
```

```mermaid
flowchart TD
    Wrong["WrongCheckout"] --> Stock["Stock"]
    Stock --> Failure["Sold-out exception"]
    Failure --> Marker["Rollback-only marker"]
    Marker --> Return["Normal method return"]
    Return --> Unexpected["UnexpectedRollbackException"]
```
1. `WrongCheckout` calls `Stock`, which joins the transaction started for the outer call.
2. `Stock` changes zero rows and raises the `Sold-out exception`.
3. The exception exits the inner scope. Spring sets the `Rollback-only marker` on the shared transaction.
4. `WrongCheckout` catches the exception and makes a `Normal method return` from the target method. The marker remains set.
5. The outer proxy tries to commit, rolls back instead, and throws `UnexpectedRollbackException`. The caller never receives `false`.

Let `SoldOutException` escape the owning transaction, then translate it to a customer-facing result in the caller. In this example, the stock statement ran successfully and affected zero rows. Spring marked the transaction because the exception left the participating method, not because PostgreSQL rejected the SQL.

**Key points**
- Keep the availability check in the stock update and inspect the update count.
- Catch a recoverable failure after its nested scope has rolled back to the savepoint.
- Translate a failure from a shared transaction outside the boundary that owns the commit.

## Under the Hood

### What Spring builds at startup

`@EnableTransactionManagement` enables the proxy-based transaction infrastructure. `ProxyTransactionManagementConfiguration` registers a `BeanFactoryTransactionAttributeSourceAdvisor`, which connects a rule for selecting transactional methods to the `TransactionInterceptor` that wraps their calls. `AnnotationTransactionAttributeSource` reads `@Transactional` metadata, including propagation, isolation, and rollback rules. Spring caches the resolved metadata by method and target class.

The bean factory exposes proxies for the transactional beans. `Checkout` gets proxies for `Stock`, `AttemptLog`, and `PickupAliases` through its constructor. No checkout transaction opens during this setup. Spring builds the objects and rules it needs to open or join transactions later.

### What happens on one call

The diagram follows a call that starts the outer transaction and commits normally. The next paragraphs expand the inner calls that occur inside `Checkout`.

```mermaid
sequenceDiagram
    participant Call as Caller
    participant Proxy as Tx proxy
    participant Mgr as Manager
    participant Svc as Checkout
    participant DB as JDBC
    Call->>Proxy: Call reserve
    Proxy->>Mgr: Get transaction
    Mgr->>DB: Borrow and configure connection
    Mgr-->>Proxy: Return transaction status
    Proxy->>Svc: Enter reserve
    Svc->>DB: Run SQL on bound connection
    Svc-->>Proxy: Return result
    Proxy->>Mgr: Commit transaction
    Mgr->>DB: Commit and release connection
    Proxy-->>Call: Return committed result
```
1. `Caller` invokes `reserve` on the `Tx proxy`, so Spring can apply the method's transaction rules before its body runs.
2. The `Tx proxy` asks the `Manager` for a transaction using the resolved propagation and isolation settings.
3. The `Manager` borrows a connection through `JDBC`, configures it, and associates it with the calling thread.
4. The `Manager` returns a transaction status to the `Tx proxy`. This status distinguishes a scope that owns a transaction from one that only participates.
5. The `Tx proxy` invokes `Checkout`. The thread's connection is already available to participating code.
6. `Checkout` runs the order SQL through `JDBC` on the bound connection, so those statements share a commit.
7. `Checkout` returns its result to the `Tx proxy`, not yet to the original caller.
8. The `Tx proxy` asks the `Manager` to commit. A normal target return does not guarantee that commit will succeed.
9. The `Manager` commits through `JDBC` and releases the connection. If commit fails, the proxy reports the failure rather than returning the result.
10. The `Tx proxy` returns the committed result to `Caller`. That guarantee applies here because this call opened the outer transaction.

`TransactionInterceptor.invoke()` delegates to `TransactionAspectSupport.invokeWithinTransaction()`. That path resolves the `PlatformTransactionManager` and calls `getTransaction()`. For this application, `JdbcTransactionManager` inherits its JDBC transaction and connection management from `DataSourceTransactionManager`.

The manager looks for a `ConnectionHolder` in `TransactionSynchronizationManager`. The latter keeps a thread-local resource map keyed here by the managed `DataSource`. With no existing transaction, the manager borrows a connection, applies the requested isolation if it differs, disables auto-commit if it is enabled, and binds the holder. On the normal path in this example, PostgreSQL begins its transaction when the driver sends the first SQL statement on that connection, not when Spring reads the annotation.

On the named-parameter path used here, `JdbcClient` delegates through `NamedParameterJdbcTemplate` to `JdbcTemplate`. `JdbcTemplate` obtains the connection through `DataSourceUtils`, which finds the bound holder instead of borrowing another connection. The calling thread waits for the JDBC operation to finish. Starting work on another thread does not copy the holder or enlist that work in the same transaction.

### What changes on each inner call

`AttemptLog.record()` enters with `REQUIRES_NEW`. Spring sets aside the outer transaction's thread-bound resources and binds a second connection. The audit insert runs and commits on that connection. Spring releases it and restores the outer holder. PostgreSQL never receives a command to pause the first transaction; if that transaction already held locks, it would still hold them.

`Stock.reserveOne()` enters with `REQUIRED`. The manager finds the restored holder and returns a participating status. There is no second connection and no JDBC commit when `reserveOne()` returns. If the unchecked sold-out exception exits that scope, the manager marks the shared transaction rollback-only. If the exception also exits the owning method, Spring rolls back and propagates the original failure. If the owning method catches it and returns normally, its commit attempt reveals the marker.

`PickupAliases.claim()` enters with `NESTED`. The JDBC manager creates a savepoint on the outer connection. When PostgreSQL rejects a duplicate alias, rolling back to the savepoint both undoes the nested work and lets the outer transaction continue after the statement error. Returning normally from the nested scope would release the savepoint, not commit a separate transaction.

At the owning boundary, the manager calls JDBC commit or rollback, unbinds the holder from the thread, resets any connection settings it changed, and returns the connection to the pool. A pool keeps a limited set of connections available for reuse; putting the connection back is what lets another checkout borrow it.

### See It Yourself

Add these logger levels to `application.yml` and run the demo in the last section. The interceptor trace shows which methods acquire and complete transaction scopes. The manager log distinguishes new transactions, participation, suspension, and savepoints.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
```

Set breakpoints in `TransactionInterceptor.invoke()` and `DataSourceTransactionManager.doBegin()`. On the first checkout, the outer call and the attempt both reach `doBegin()`. The stock call and alias claim pass through the interceptor but do not reach `doBegin()` because they use the existing JDBC transaction. Inspect the two connection holders before and during the attempt to see what Spring suspends.

**Key points**
- The proxy resolves the method rules; the manager owns the connection and the transaction outcome.
- Participating JDBC calls find the connection through a thread-bound resource map.
- A new scope can borrow a second connection, reuse the first, or create a savepoint on it.

## Isolation Under Load

A database *snapshot* is the view of row versions a query can read. Consider a checkout that selects stock into a Java variable and then writes a value calculated from that variable. At `READ_COMMITTED` the later write can still use an old application decision, even though the database gives each statement a current snapshot.

Use two `psql` sessions against the demo schema to see the problem. Run this on disposable data, independently of the final demo. Set the stock to one outside either transaction. Run both reads before either update, then run and commit the updates in order.

```sql
UPDATE inventory SET available = 1 WHERE sku = 'MUG-1';

-- Session A, then session B: run these two statements in each session.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT available FROM inventory WHERE sku = 'MUG-1';

-- Session A, then session B after A commits: both use the value read earlier.
UPDATE inventory SET available = 0 WHERE sku = 'MUG-1'; -- Wrong: stale decision.
COMMIT;
```

Both reads return `1`, and both updates affect one row. A checkout using that update count would accept both reservations. The nonnegative stock constraint cannot detect the double sale because neither write makes the number negative.

Reset the stock to one. This time, run both `BEGIN` statements, then run the update in A without committing. Run the same update in B, and commit A while B is waiting.

```sql
UPDATE inventory SET available = 1 WHERE sku = 'MUG-1';

-- In both sessions, before running either update.
BEGIN ISOLATION LEVEL READ COMMITTED;

-- In A, then in B while A is still open.
UPDATE inventory
SET available = available - 1
WHERE sku = 'MUG-1' AND available > 0; -- Right: decide against the row being updated.

-- Commit A to unblock B, then commit B after its update returns.
COMMIT;
```

```mermaid
sequenceDiagram
    participant A as Checkout A
    participant B as Checkout B
    participant PG as PostgreSQL
    A->>PG: Update stock if positive
    PG-->>A: One row updated
    B->>PG: Update stock if positive
    Note over B,PG: B waits on the row
    A->>PG: Commit
    PG-->>B: Zero rows updated
```
1. `Checkout A` asks `PostgreSQL` to decrement `MUG-1` only if stock is positive.
2. `PostgreSQL` updates one row and reports that to `Checkout A`. A holds the row lock until its transaction finishes.
3. `Checkout B` sends the same conditional update to `PostgreSQL`.
4. `Checkout B` waits because `Checkout A` still holds the lock on the row it needs to update.
5. `Checkout A` commits, making the new stock count permanent and releasing the lock.
6. `PostgreSQL` reevaluates the update condition against the new row version. Stock is zero, so `Checkout B` changes no rows and must not create a reservation.

### When one conditional write is not enough

A *dirty read* reads another transaction's uncommitted change. A *nonrepeatable read* occurs when rereading a row returns a different committed value. A *phantom* occurs when rerunning a query with the same filter returns a different set of matching rows because of another transaction. These distinctions help you choose an isolation level, but the database's implementation matters.

| Spring setting | Behavior with PostgreSQL |
|---|---|
| `DEFAULT` | Spring leaves the connection's isolation setting alone. PostgreSQL normally defaults to `READ COMMITTED`, but configuration can change it. |
| `READ_UNCOMMITTED` | PostgreSQL treats it as `READ COMMITTED`; it does not allow dirty reads. |
| `READ_COMMITTED` | Ordinary queries take a new snapshot per statement. Nonrepeatable reads and phantoms are possible. |
| `REPEATABLE_READ` | Ordinary reads use a snapshot established by the first non-transaction-control statement. PostgreSQL prevents nonrepeatable reads and phantoms from other commits, but some concurrent outcomes still cannot be explained by a serial order. |
| `SERIALIZABLE` | Successful commits must be consistent with some serial order. PostgreSQL can abort conflicting work rather than allow an incompatible outcome. |

Suppose the warehouse must keep one unit across *two* interchangeable SKUs. Two transactions can each see two units in total, update different rows, and leave zero. At PostgreSQL `REPEATABLE READ`, the snapshots can agree on the original total and neither update needs the other's row. This is *write skew*: separate writes violate a rule each transaction checked against the same earlier state.

For that rule, either give the competing operations a common row to coordinate on, or use `SERIALIZABLE` for the transactions that enforce it. PostgreSQL tracks dependencies between reads and writes and can reject a statement or a commit with SQLSTATE `40001`, the code for a serialization failure. Retry the whole transaction because the read that informed the write needs a fresh snapshot too.

A `TransactionTemplate` runs a callback inside a transaction and handles completion before returning. Here the loop stays outside the transaction, so each attempt can start fresh and the catch covers failures at commit as well as in the callback.

```java
package com.example.reservation;

import java.sql.SQLException;
import java.util.function.Supplier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

@Service
public class SerializableWork {
    private final TransactionTemplate transaction;

    public SerializableWork(PlatformTransactionManager manager) {
        transaction = new TransactionTemplate(manager);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_SERIALIZABLE);
    }

    public <Result> Result run(Supplier<Result> work) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Start retries outside an existing transaction");
        }

        for (int attempt = 1; ; attempt++) {
            try {
                return transaction.execute(status -> work.get()); // Fresh transaction per try.
            } catch (RuntimeException failure) {
                if (attempt == 3 || !isSerializationFailure(failure)) {
                    throw failure;
                }
            }
        }
    }

    private static boolean isSerializationFailure(Throwable failure) {
        for (Throwable cause = failure; cause != null; cause = cause.getCause()) {
            if (cause instanceof SQLException sql && "40001".equals(sql.getSQLState())) {
                return true;
            }
        }
        return false;
    }
}
```

Use this pattern for the multi-row rule, not the single-row decrement. Put the aggregate read, decision, and write in the callback. Do not put an independent commit or an email send there: the next attempt can repeat it. In production, add a small randomized delay and an overall time budget. Immediate retries under contention send more work to the same rows that just caused an abort.

### Budget for locks and connections

If ten checkout threads each hold an outer connection from a ten-connection pool, all ten can wait when they ask for a second connection to log an attempt. None can reach the point where it releases its first connection. This is pool starvation, not a database deadlock. Watch pending connection requests as well as active connections. If the attempt can be recorded before the order starts, moving it to a nontransactional coordinator can remove the need to hold two connections at once.

A second connection does not remove database lock dependencies. If an inner transaction needs a row locked by its outer transaction, the inner call can wait for a lock the outer method cannot release until that call returns. Keep independent transactions away from rows locked by their callers. Keep all transactions short: long ones occupy connections, and long-lived snapshots can delay PostgreSQL's cleanup of obsolete row versions.

**Key points**
- Prefer a conditional write for a rule that fits in one row.
- Stronger isolation can turn an invalid outcome into an abort; retry the full unit of work.
- Budget `REQUIRES_NEW` for both connection demand and dependencies on outer locks.

## What Transaction Propagation and Isolation Is NOT

```mermaid
flowchart TD
    Call["Checkout call"] --> Join["Join existing transaction"]
    Join --> Level["Existing isolation"]
    Call --> Nest["Use a savepoint"]
    Nest --> Commit["Still needs outer commit"]
    Call --> Remote["Call remote service"]
    Remote --> Separate["Separate outcome"]
```
1. If a `Checkout call` uses `Join existing transaction`, the database work keeps `Existing isolation`. The join does not restart or reconfigure the database transaction.
2. If a `Checkout call` chooses `Use a savepoint`, work after that mark can be undone separately, but success `Still needs outer commit`.
3. If a `Checkout call` chooses `Call remote service`, that service has a `Separate outcome`. The local JDBC manager cannot undo what the remote service has accepted.

### A switch for an already-running transaction

Adding `isolation = Isolation.SERIALIZABLE` to a `REQUIRED` method does not upgrade a caller's `READ_COMMITTED` transaction. By default, the participating method takes the existing settings. With `setValidateExistingTransaction(true)` as shown here, Spring rejects an incompatible explicit isolation level instead. Put the chosen level on the method that opens the transaction unless you really mean to start a separate transaction with separate visibility and durability.

Likewise, `readOnly = true` is a transaction hint, not an authorization rule. It does not turn an already-running read-write transaction into a read-only one. PostgreSQL does reject writes to ordinary persistent tables when the database transaction is actually read-only.

### An independent commit from a savepoint

If alias insertion succeeds and checkout later rolls back, the alias disappears with the reservation. That is correct for data that describes a reservation. It would be wrong for the attempt row, whose purpose is to record requests that may fail. Also, this lesson's `NESTED` behavior is for JDBC: a database savepoint does not rewind objects already changed in a JPA persistence context, the set of entities tracked by an `EntityManager`.

### A cross-system guarantee

A JDBC commit cannot commit an HTTP call, and a rollback cannot unsend one. For example, if checkout sends a pickup notification before commit and the commit fails, the customer can receive a confirmation for a nonexistent reservation. When notification must follow a committed reservation, one option is a transactional outbox: write a pending message row alongside the reservation, then let a separate worker publish committed rows. The worker still needs a plan for duplicate delivery.

**Key points**
- Set isolation where the physical transaction starts.
- A savepoint limits rollback; it does not grant independent durability.
- A local transaction does not coordinate remote side effects.

## Putting It All Together

Run the following probe against the fresh schema with two units. The runner is outside any transaction, so it sees each call's actual commit or rollback outcome. If you ran the two-session exercises, recreate the lab data first.

```mermaid
flowchart TD
    Demo["Demo runner"] --> First["First checkout"]
    First --> With["Reservation with alias"]
    Demo --> Second["Second checkout"]
    Second --> Without["Reservation without alias"]
    Demo --> Third["Third checkout"]
    Third --> Sold["Sold out to caller"]
    Demo --> Wrong["WrongCheckout call"]
    Wrong --> Error["UnexpectedRollbackException"]
```
1. `Demo runner` makes the `First checkout`. Stock is available and the alias is free, so the result is `Reservation with alias`.
2. `Demo runner` makes the `Second checkout` with the same alias. The savepoint undoes the failed claim, leaving a `Reservation without alias` for the second unit.
3. `Demo runner` makes the `Third checkout`. No unit remains. The attempt commits, the order rolls back, and the result is `Sold out to caller`.
4. `Demo runner` makes the `WrongCheckout call`. That method catches sold-out inside the owning boundary, so the proxy reports `UnexpectedRollbackException`.

```java
package com.example.reservation;

import java.util.UUID;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;
import org.springframework.transaction.UnexpectedRollbackException;

@Component
@Profile("transaction-demo")
public class TransactionDemo implements ApplicationRunner {
    private final Checkout checkout;
    private final WrongCheckout wrongCheckout;

    public TransactionDemo(Checkout checkout, WrongCheckout wrongCheckout) {
        this.checkout = checkout;
        this.wrongCheckout = wrongCheckout;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        var first = checkout.reserve(UUID.randomUUID(), "MUG-1", "PICKUP-7");
        var second = checkout.reserve(UUID.randomUUID(), "MUG-1", "PICKUP-7");
        if (!first.aliasClaimed() || second.aliasClaimed()) {
            throw new IllegalStateException("Expected only the first alias claim to succeed");
        }

        try {
            checkout.reserve(UUID.randomUUID(), "MUG-1", null);
            throw new IllegalStateException("Expected sold-out");
        } catch (Stock.SoldOutException soldOut) {
            System.out.println("Sold out"); // Right: the owning transaction has rolled back.
        }

        try {
            wrongCheckout.tryReserveStock("MUG-1");
            throw new IllegalStateException("Expected unexpected rollback");
        } catch (UnexpectedRollbackException failure) {
            System.out.println("The proxy rejected the apparent success");
        }
    }
}
```

```bash
mvn spring-boot:run -Dspring-boot.run.profiles=transaction-demo
```

Check the committed state from a separate `psql` session rather than relying on the values returned by the Java methods.

```sql
SELECT
    (SELECT available FROM inventory WHERE sku = 'MUG-1') AS units_left,
    (SELECT count(*) FROM reservation) AS reservations,
    (SELECT count(*) FROM pickup_alias) AS aliases,
    (SELECT count(*) FROM reservation_attempt) AS attempts;
```

Expect `0` units, `2` reservations, `1` alias, and `3` attempts. The third attempt has no reservation. The wrong checkout adds no attempt because it calls only `Stock`. Together, the counts verify the business rule: stock and reservations agree, optional work can fail without losing an order, and a failed order can still leave an attempt record.

**Key points**
- Test the result from outside the transaction that owns the commit.
- Verify committed rows for success, recoverable failure, and rollback.
- Start with the business invariant, then choose the transaction boundary and the narrowest concurrency control that protects it.
