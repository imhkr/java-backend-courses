# Pessimistic Locking

Your warehouse has three keyboards left. Two checkout requests each ask for two. The requests hit different Java processes, and both read `3` from PostgreSQL before either writes. Each decides the order can proceed.

Both requests calculate `3 - 2` and save `1`. The database shows one keyboard left, but checkout has promised four. Putting each request in a transaction makes its own work commit or roll back together. It does not, by itself, stop both requests from making a decision from the same count.

Now make each request obtain a lock on the inventory row before reading the count it will use. A lock is a restriction the database enforces on what other transactions can do. The first request obtains the lock and changes `3` to `1`. The second waits, then reads `1` and declines the order.

You have traded a race for a queue. That is useful when the decision is short and must use the current state. It is expensive when many requests want the same row, especially if the first request holds the lock while doing work the database cannot see.

**Pessimistic locking is the practice of acquiring a database lock before making a decision from shared data and holding it until the transaction commits or rolls back.**

## Start With the Decision

A transaction is a unit of database work that commits as a whole or rolls back. The rule for this unit of work is simple: a reservation can succeed only if the current inventory count covers the requested quantity. The critical section is the part of the transaction that must not overlap with another reservation for the same product: read the count, decide, and subtract.

A regular `SELECT` does not reserve the row for a later update. PostgreSQL uses multiversion concurrency control, which lets a statement read a version of a row without waiting for every writer. At `READ COMMITTED`, PostgreSQL's default isolation level, each ordinary `SELECT` sees a snapshot of data committed when that statement begins. Both checkouts can therefore see `3`. PostgreSQL will serialize their eventual writes to the row, but by then each has already calculated `1` in Java.

Keep the rule and the contested data together. In this lesson, one `inventory` row owns the count for one stock-keeping unit, or SKU. Locking `keyboard` should not stop a checkout from reserving `mouse`. Conversely, a lock on `keyboard` does not automatically enforce any rule that also depends on a row elsewhere.

```mermaid
flowchart TD
    A["Reservation for keyboard"] --> B["Lock keyboard row"]
    B --> C["Read locked count"]
    C --> D{"Enough units?"}
    D -->|Yes| E["Subtract and commit"]
    D -->|No| F["Decline and commit"]
    E --> G["Release row lock"]
    F --> G
```
1. **Reservation for keyboard** supplies a SKU and a positive quantity.
2. **Lock keyboard row** requests the database lock before checkout accepts any count as the basis for its decision. If a competing transaction holds an incompatible lock, this step can wait.
3. **Read locked count** obtains the value from the locking read. Holding the lock prevents another transaction from updating that row while this checkout decides.
4. **Enough units?** compares the count with the requested quantity inside the same transaction.
5. **Subtract and commit** is the **Yes** path. The transaction writes the new count and commits.
6. **Decline and commit** is the **No** path. The transaction finishes without changing inventory.
7. **Release row lock** follows either commit. An exception that causes rollback also releases the lock when the transaction ends.

JPA, the Jakarta Persistence API, gives you two common choices for this kind of lock. `PESSIMISTIC_WRITE` asks for a lock that prevents competing transactions from modifying the locked data and lets you serialize reservations that use the same locking read. `PESSIMISTIC_READ` asks for a lock suitable when you need to prevent changes while you read but do not intend to update the row. A provider is allowed to use a stronger lock for `PESSIMISTIC_READ`. Do not start a reservation with a read lock in the hope of upgrading it later: two transactions can acquire compatible read locks and then each wait for the other to let it write.

Use `PESSIMISTIC_WRITE` here because you know before reading that you might write. You cannot know whether you *will* write until you have obtained the count. Some declined requests will take an exclusive lock unnecessarily; that is the cost of making the check and decision together.

**Key points**
- A transaction makes work atomic; an ordinary read does not reserve a row for a later decision.
- Lock the row that owns the rule, before reading the value the rule depends on.
- Use `PESSIMISTIC_WRITE` when the same operation may update the row.

## Put the Lock on the Read

Use `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`. Install the schema as a migration before starting the application. The example assumes a fresh database and one row per SKU.

```sql
CREATE TABLE inventory (
    sku varchar(80) PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

INSERT INTO inventory (sku, available)
VALUES ('keyboard', 3), ('mouse', 20);
```

The primary key makes a SKU identify at most one row and gives PostgreSQL an index it can use to find that row. The check constraint rejects a negative count even if a writer bypasses the Java code. It cannot detect the original race: both writes of `1` satisfy it.

Map the row with an entity, a Java object JPA associates with persistent data. The entity owns the arithmetic. It has no lock annotation because the choice to lock belongs to the operation loading it. An inventory display and a checkout do not need the same access pattern.

```java
package com.example.inventory;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "inventory")
public class InventoryItem {
    @Id
    @Column(name = "sku", length = 80, nullable = false)
    private String sku;

    @Column(name = "available", nullable = false)
    private int available;

    protected InventoryItem() {
    }

    public boolean tryReserve(int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("Quantity must be positive");
        }
        if (available < quantity) {
            return false;
        }
        available -= quantity;
        return true;
    }
}
```

Put the locking query in a Spring Data JPA repository, the interface Spring implements for data access. `@Query` declares JPQL, a query language that names entities and their attributes rather than tables and columns. `@Lock` tells Spring Data which JPA lock mode to apply when it executes that query.

```java
package com.example.inventory;

import jakarta.persistence.LockModeType;
import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface InventoryRepository extends JpaRepository<InventoryItem, String> {
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select item from InventoryItem item where item.sku = :sku")
    Optional<InventoryItem> findForReservation(@Param("sku") String sku);
}
```

Here is the wrong version. It has a transaction and uses the entity method, but it does not protect the value fed into that method. Run two calls for `keyboard` and quantity `2` with both reads before either update, and both can return `true`.

```java
package com.example.inventory;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RacyReservationService {
    private final InventoryRepository inventory;

    public RacyReservationService(InventoryRepository inventory) {
        this.inventory = inventory;
    }

    @Transactional
    public boolean reserve(String sku, int quantity) {
        var item = inventory.findById(sku).orElseThrow(); // Wrong: ordinary read.
        return item.tryReserve(quantity);
    }
}
```

Use the locking query inside the service transaction. The return value distinguishes an accepted reservation from insufficient stock; an unknown SKU throws instead. Register this service as the checkout path, not the racy variant.

```java
package com.example.inventory;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReservationService {
    private final InventoryRepository inventory;

    public ReservationService(InventoryRepository inventory) {
        this.inventory = inventory;
    }

    @Transactional
    public boolean reserve(String sku, int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("Quantity must be positive");
        }
        var item = inventory.findForReservation(sku).orElseThrow(); // Lock before deciding.
        return item.tryReserve(quantity);
    }
}
```

There is no `save` call. The persistence context is the set of entity instances JPA manages for the current unit of work. The locking query loads `InventoryItem` into that context. Hibernate detects changes to managed objects and sends the corresponding SQL when it flushes, meaning it synchronizes pending changes with the database. For this service, the write is flushed as part of finishing the transaction.

```mermaid
flowchart LR
    A["Checkout caller"] --> B["ReservationService"]
    B --> C["InventoryRepository"]
    C --> D["Locked InventoryItem"]
    D --> E{"Enough units?"}
    E -->|Yes| F["Managed change"]
    E -->|No| G["No inventory change"]
    F --> H["Transaction commit"]
    G --> H
```
1. **Checkout caller** invokes the Spring-managed **ReservationService** so Spring can apply its transaction boundary.
2. **ReservationService** checks the quantity, then calls **InventoryRepository** inside that boundary.
3. **InventoryRepository** issues the locking query. **Locked InventoryItem** is the result if the SKU exists; a missing SKU ends the call with an exception instead.
4. **Locked InventoryItem** checks the count. On success, subtraction produces a **Managed change** on the same object. On decline, there is no change to write.
5. **Transaction commit** flushes any pending update and releases the database lock. With no outer transaction, the caller gets a normal return only after the service transaction commits.

Keep the count out of the persistence context until the locking read. For example, do not call `findById` earlier in the same transaction and then assume the locking query refreshes that already managed object's fields. Acquiring a database lock and replacing an in-memory value are different operations. If a workflow genuinely must load the entity first, JPA offers `EntityManager.refresh(entity, LockModeType.PESSIMISTIC_WRITE)` to reload and lock it; refreshing discards local modifications.

**Key points**
- Put `@Lock` on the repository query and the transaction around the whole decision in the service.
- A managed entity does not need `save` after changing a mapped field.
- Make the locking query the first load of the row in this transaction.

## Under the Hood

There are two systems doing different jobs here. Spring and Hibernate turn an annotated Java call into a transaction and a SQL statement. PostgreSQL decides whether the statement can acquire a lock. No Spring component coordinates which checkout wins across application processes.

```mermaid
sequenceDiagram
    participant Call as Caller
    participant Tx as Spring Tx
    participant Svc as Checkout
    participant Repo as InventoryRepository
    participant ORM as Hibernate
    participant DB as Postgres
    Call->>Tx: reserve keyboard
    Tx->>ORM: Begin transaction
    Tx->>Svc: Run reserve
    Svc->>Repo: findForReservation
    Repo->>ORM: Execute query with write lock
    ORM->>DB: Locking SELECT
    Note over DB: Wait if lock acquisition is blocked
    DB-->>ORM: Return locked row
    ORM-->>Repo: Return managed item
    Repo-->>Svc: Return Optional containing managed item
    Svc-->>Tx: Return decision
    Tx->>ORM: Commit
    ORM->>DB: Flush UPDATE if changed
    ORM->>DB: Commit and release lock
    Tx-->>Call: Return decision
```
1. **Caller** invokes `reserve` through **Spring Tx**, the Spring proxy that intercepts the call to apply transaction behavior.
2. **Spring Tx** asks **Hibernate**, the JPA provider, to start a transaction. The diagram assumes no existing transaction to join.
3. **Spring Tx** calls **Checkout**, the `ReservationService` instance, after the transaction is available.
4. **Checkout** calls the repository, which asks **Hibernate** to execute the query with a pessimistic write lock.
5. **Hibernate** sends the locking `SELECT` to **Postgres**. If another writer holds an incompatible lock, **Postgres** can make this statement wait.
6. **Postgres** returns the row once it can lock it. **Hibernate** materializes the result and returns a managed item to **Checkout**.
7. **Checkout** checks the count, updates the managed item if appropriate, and returns its decision to **Spring Tx**.
8. **Spring Tx** asks **Hibernate** to commit. **Hibernate** flushes an `UPDATE` to **Postgres** if the count changed, then commits the database transaction. **Postgres** releases the lock.
9. **Spring Tx** returns the decision to **Caller** after success. If commit fails, the caller sees an exception instead of a successful reservation.

**At startup.** With Boot's JPA configuration, Spring creates an `EntityManagerFactory`, which Hibernate backs with a `SessionFactory`. The factory holds mapping information such as which column stores `available`. Spring Data creates a repository proxy and resolves the declared JPQL during repository initialization. It resolves the `@Lock` mode lazily when preparing the executable JPA query and applies it with `Query.setLockMode`. A proxy is an object that intercepts a call before passing it to the target. Spring also wraps the transactional service in a proxy. None of this acquires inventory row locks; those require a live database transaction.

**At method entry.** Spring's `TransactionInterceptor` applies the transaction settings for `reserve`. The default propagation, `REQUIRED`, means join an existing transaction or start one if there isn't one. `JpaTransactionManager` makes the transaction's `EntityManager` available to work on the current thread. The repository uses that transaction-bound entity manager, rather than opening a separate transaction just for the query. If you call the service from a bigger transaction, the outer boundary controls when the lock is released. A call from one method directly to another on the same service instance does not pass through the proxy and cannot start a transaction merely because the second method is annotated.

**At query execution.** Spring Data binds `sku` and uses `Query.setLockMode(LockModeType.PESSIMISTIC_WRITE)` on the JPA query. Hibernate translates the JPQL and lock request using its PostgreSQL dialect, which is the part of the provider that accounts for PostgreSQL SQL syntax and capabilities. For this single-table lookup, expect a `SELECT` with a row-locking clause. The following SQL shows the behavior using `FOR UPDATE`; inspect the Hibernate log for the exact clause, aliases, and bind placeholders in your run.

```sql
SELECT sku, available
FROM inventory
WHERE sku = 'keyboard'
FOR UPDATE;

UPDATE inventory
SET available = 1
WHERE sku = 'keyboard';
```

**At the database.** The first locking `SELECT` finds and locks the matching row. A concurrent `UPDATE` or an incompatible locking `SELECT` on that row waits. An ordinary `SELECT` can still read a committed row version while the lock is held. Once the first transaction commits, PostgreSQL at `READ COMMITTED` can follow the updated row version and recheck the waiting query's predicate. Here the SKU still matches, so the second locking read gets the row with `available = 1`. At stronger isolation levels such as `REPEATABLE READ`, a concurrent change can instead produce a serialization failure. The solution is not to assume every waiter will eventually return a row.

**During the wait.** The Java request thread calling JDBC is waiting for its statement to complete, and the transaction is still using a connection. The PostgreSQL backend, the server process handling that connection, waits on the blocker. A row lock does not live in the Java object. PostgreSQL records row-lock state in the tuple, its physical representation of a row version. When a session is blocked by a concurrent update, monitoring can show it waiting on the other transaction's ID rather than displaying a row-lock entry you can match directly to `keyboard`.

**On the way out.** Hibernate's persistence context keeps track of managed entities by identity. During flush, it checks their mapped state for changes and issues the pending `UPDATE`. Flush is not commit: the change and lock are still part of the current transaction, and a rollback can undo the change. In the simple service call, the Spring transaction interceptor completes commit before returning the result to checkout's caller.

### See It Yourself

Enable these logs in a development `application.yml`. The SQL logger shows whether the lock is part of the `SELECT`; the bind logger shows which SKU was sent. Do not leave bind-value tracing enabled in production if parameters can contain sensitive data.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

To see the database behavior without relying on request timing, open two PostgreSQL sessions against the example database. Start with `keyboard` at `3`. In session A, run the first block and leave the transaction open.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT available FROM inventory WHERE sku = 'keyboard' FOR UPDATE;
UPDATE inventory SET available = 1 WHERE sku = 'keyboard';
```

In session B, run this block. The ordinary read returns `3`; the locking read waits.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT available FROM inventory WHERE sku = 'keyboard';
SELECT available FROM inventory WHERE sku = 'keyboard' FOR UPDATE;
```

While B waits, run this in session A. The query shows blocked sessions and identifies which backend is blocking each one. Then commit A. B's locking read returns `1`; finish B with `ROLLBACK` to release its lock.

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0;

COMMIT;
```

**Key points**
- Spring opens or joins the transaction; Hibernate sends the SQL; PostgreSQL enforces the lock.
- At `READ COMMITTED`, a waiting locking read can see the updated row after the blocker commits.
- Flush sends pending SQL; transaction completion releases locks.

## Design for Contention

Contention means multiple transactions want incompatible locks on the same data at the same time. A popular SKU turns a short section of code into a queue. Each waiting transaction can occupy a connection from the pool, the application's finite supply of reusable database connections. Enough waiters for `keyboard` can make requests for `mouse` wait for a connection even though the two rows do not conflict. Increasing the pool does not let two checkouts update the same row at once.

The most valuable fix is usually to shorten the transaction. Validate the request before locking. Do not wait on a payment provider, publish to a remote endpoint, or wait for user input after locking. If checkout needs payment, design the workflow around a committed reservation and handle payment afterward. A PostgreSQL rollback cannot undo a charge made over HTTP.

```mermaid
flowchart TD
    A["Request reaches lock"] --> B{"Lock acquisition blocked?"}
    B -->|No| C["Check count and finish"]
    B -->|Yes| D["Wait within lock budget"]
    D --> E{"Lock granted in time?"}
    E -->|Yes| C
    E -->|No| F["Abort and roll back"]
    F --> G["Report contention or retry"]
```
1. **Request reaches lock** means PostgreSQL is executing the locking read, not that the application is still waiting for a pool connection.
2. **Lock acquisition blocked?** checks whether PostgreSQL can grant the lock immediately. An incompatible held lock or an earlier incompatible request in the lock queue can prevent it.
3. On **No**, **Check count and finish** makes the stock decision and ends the transaction promptly.
4. On **Yes**, **Wait within lock budget** waits up to the configured limit for the conflicting lock.
5. **Lock granted in time?** sends a **Yes** back to **Check count and finish**, with the count PostgreSQL provides after waiting.
6. A **No** goes to **Abort and roll back**. With PostgreSQL, a lock timeout error in this transaction must be cleared by rolling back the failed transaction, rather than swallowing it and trying another statement in the same transaction.
7. **Report contention or retry** happens after rollback. The application distinguishes a busy SKU from a successfully read SKU with insufficient stock.

Set a limit deliberately. For PostgreSQL, `lock_timeout` limits how long a statement waits for each lock acquisition. Here is a server-side setting you can install for a dedicated checkout role. Apply it as a role administrator and reconnect the application pool so new sessions inherit it. Choose the value to fit your request budget; `250ms` is an example, not a recommendation for every system.

```sql
ALTER ROLE checkout_app IN DATABASE warehouse
    SET lock_timeout = '250ms';
```

This applies to lock waits throughout those sessions, not only inventory queries. For a narrower scope, PostgreSQL also supports `SET LOCAL lock_timeout = '250ms'` within a transaction before the locking statement. Neither setting limits time spent waiting for an application pool connection, nor does it cap total transaction time. Coordinate the lock budget with the caller's deadline and leave time to roll back and return a useful response.

Decide which failures are retryable. A lock timeout or a deadlock victim may justify a small number of attempts with a delay, provided the caller still has time. A deadlock is a cycle of transactions waiting for one another; PostgreSQL breaks it by aborting one. Retry from outside the failed transaction so each attempt reloads the inventory and makes a fresh decision. Do not retry insufficient stock as if it were a database failure. If a client might repeat a request after losing the response to a commit, use an idempotency key, a stable request identifier that lets checkout recognize a reservation it has already recorded. A lock does not deduplicate submissions.

For a cart with several SKUs, acquire locks in the same order on every code path, such as sorting the distinct SKUs and locking them one at a time in that order. If one path takes `keyboard` then `mouse` while another takes `mouse` then `keyboard`, each can hold what the other needs. Consistent order removes that cycle among paths that follow the rule. It does not remove cycles involving other tables or writers that use a different order.

**Key points**
- A hot row creates a queue; waiting transactions can exhaust the connection pool.
- Keep remote work outside the transaction and bound database lock waits.
- Retry only after rollback, and use a consistent order when locking several rows.

## What Pessimistic Locking Is NOT

```mermaid
flowchart TD
    A["What needs protection?"] --> B["Work in one JVM"]
    A --> C["Existing row decision"]
    A --> D["Missing row uniqueness"]
    A --> E["Lost response after commit"]
    B --> F["Local synchronization"]
    C --> G["Database row lock"]
    D --> H["Unique constraint"]
    E --> I["Idempotency record"]
```
1. **What needs protection?** asks which state or outcome must stay correct under concurrent calls.
2. **Work in one JVM** leads to **Local synchronization**. A Java lock can protect in-memory state shared by threads in that process.
3. **Existing row decision** leads to **Database row lock**. Multiple processes talking to PostgreSQL can coordinate decisions on the same inventory row there.
4. **Missing row uniqueness** leads to **Unique constraint**. PostgreSQL checks the constraint even when neither transaction found an existing row to lock.
5. **Lost response after commit** leads to **Idempotency record**. Store the request identifier and reservation outcome so a repeated call can discover the committed result.

### Not a Java Mutex

A mutex is a lock that admits one owner at a time. Marking `reserve` as `synchronized` would coordinate callers sharing the same service object, not callers in different application processes or scripts that update PostgreSQL directly. A database lock covers competing writes to the row, but it does not retroactively fix a writer that computed a replacement count from a stale read. Make every writer use a compatible decision strategy, such as a locking read or a conditional update.

### Not a Lock on Rows That Do Not Exist

A locking query for `headphones` cannot lock an inventory row if there is none. Two transactions can both get an empty result and try to insert it. The primary key, not the empty locking query, prevents duplicate SKUs. For a rule that spans several rows, identify an existing row all writers can coordinate on, or express the rule as a database constraint if one fits. A row lock on one item does not automatically protect the whole set.

### Not Always the Best Way to Decrement

A conditional update puts the eligibility check and change into one SQL statement. If the only rule is “subtract two if at least two are available,” you can express it directly:

```sql
UPDATE inventory
SET available = available - 2
WHERE sku = 'keyboard' AND available >= 2
RETURNING available;
```

An updated row returns the remaining count. No returned row means the SKU is missing or does not have enough units; the statement does not distinguish those cases. PostgreSQL still locks the row for a write and can wait, but there is no separate locking read followed by Java work and a later update. Use an explicit locking read when the decision needs the row's state for more than a simple SQL predicate. If conflicts are rare and you would rather detect them than queue before deciding, optimistic locking with `@Version` is another option: it rejects a write when another transaction changed the version you read.

**Key points**
- A Java monitor cannot coordinate writers in different processes.
- A locking query that finds no row takes no row lock for that key.
- Prefer a conditional update when one statement can express the whole decision.

## Putting It All Together

Keep acceptance, insufficient stock, and errors separate. An accepted reservation is final only after commit. A decline means the service read the locked count and found too little stock. An invalid quantity or an unknown SKU throws, and a lock timeout or commit error is not a decline. Saying “out of stock” after a timeout tells the customer something you never found out.

Prove the behavior with two transactions against PostgreSQL. For an integration test, use independent transactions on different threads so the two operations get separate database connections. Use a latch, a thread signal that holds one test step until another reaches a known point, to keep the first transaction open after it has locked the row. To verify that the second transaction actually waits, use a separate monitoring connection and identify the blocker with `pg_blocking_pids`; a test that only checks the final count can pass without ever exercising a conflict. Put deadlines on all test waits so a failure does not hang the suite.

```mermaid
flowchart TD
    A["Seed keyboard with three"] --> B["First transaction locks and reserves two"]
    B --> C["Second transaction requests two"]
    C --> D["Observe second transaction waiting"]
    D --> E["Release first transaction to commit"]
    E --> F["Second transaction reads one and declines"]
    F --> G["Verify one unit remains"]
```
1. **Seed keyboard with three** sets the initial count in a committed setup transaction visible to both workers.
2. **First transaction locks and reserves two** calls the service inside a test-controlled transaction. After the call returns, the test keeps the outer transaction open so the lock stays held.
3. **Second transaction requests two** calls the same service on a different thread and connection.
4. **Observe second transaction waiting** uses a third connection to confirm the first transaction is blocking the second, rather than assuming a delay means lock contention.
5. **Release first transaction to commit** lets the outer transaction flush the first reservation and end, releasing the lock.
6. **Second transaction reads one and declines** confirms the waiting checkout made its decision from the committed count rather than reusing `3`.
7. **Verify one unit remains** uses a fresh read after both transactions finish. Assert the two decisions as well as the final row: one accepted, one declined, one unit left.

Run a separate failure case with the lock timeout enabled and keep the first transaction open until the second fails. Assert a contention failure, not a decline. In production, watch lock-wait time alongside connection-pool wait time and transaction duration. If a SKU spends more time queued than being processed, review what runs while holding the lock before tuning the pool or raising timeouts.

**Key points**
- Assert one acceptance, one decline, and the final count in a deliberately contended test.
- Treat lock timeouts as failures to make a decision, not as insufficient stock.
- Use pessimistic locking when the protected decision is short and must use current state.
