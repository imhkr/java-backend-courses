# Optimistic Locking with @Version

Maya opens the shipping settings for order `42`. The order ships by ground. At the same time, Leo opens the same order to handle a customer escalation. Both screens show the same starting value.

Leo changes the shipping method to `OVERNIGHT`. A few seconds later, Maya saves `TWO_DAY` from her older screen. Both requests succeed. The order ships two-day, and nothing tells Maya that her save replaced a decision made after she opened the form.

Now give the order a revision number: a value that changes whenever Hibernate writes a versioned update. Both screens open at revision `7`. Leo’s save moves the order to revision `8`. Maya’s save is refused because it still expects revision `7`. She can review the overnight change before deciding what to do.

The same problem exists without a screen. Two requests can each start a transaction, a unit of database work that commits or rolls back as a whole, and read revision `7` before either writes. You need to reject stale work in both cases: when the screen is already out of date and when another writer wins after your transaction has read the row.

**Optimistic locking lets transactions proceed without reserving a row when they read it, then rejects an update if the row’s revision no longer matches the one the writer relied on.**

## One Revision, Two Checks

A lost update happens when a writer replaces a change made after the state it used was read. PostgreSQL already prevents two transactions from modifying the same row at the same instant. That does not prevent a lost update: after one transaction commits, a second transaction can still write a value based on an earlier read. The database needs to know which revision the second writer expected.

In Jakarta Persistence (JPA), `@Version` marks the field that the persistence provider uses for this check. Hibernate is the provider in this lesson. For a normal update to a versioned entity, Hibernate includes the previous version in the SQL `WHERE` clause and writes the next version in the `SET` clause. The check and the write happen in one database statement.

A browser form introduces a second boundary. It may be open for ten minutes, with no database transaction running. If the save request contains only `TWO_DAY`, the service can load revision `8`, change it, and successfully commit revision `9`. Hibernate sees a valid update from `8` to `9`; it has no way to know the user made the decision at revision `7`. To catch that case, the service needs the expected revision from the form.

```mermaid
flowchart TD
    A["Save request: expected revision 7"] --> B["Load current order"]
    B --> C{"Loaded revision matches?"}
    C -->|No| D["Reject stale request"]
    C -->|Yes| E["Apply requested shipping method"]
    E --> U{"Does flush issue an order update?"}
    U -->|No| N["Commit without writing the order"]
    U -->|Yes| F{"Versioned update matches?"}
    F -->|No| G["Roll back conflicting write"]
    F -->|Yes| H["Commit new revision"]
```

1. **Save request: expected revision 7** carries the revision the user saw, not one retrieved just before sending the save.
2. **Load current order** reads the order that this transaction will edit.
3. **Loaded revision matches?** compares the request’s expectation with the revision Hibernate loaded. The **No** branch rejects the request before applying the edit. The **Yes** branch applies the requested shipping method.
4. If applying the method leaves the order unchanged, flush can issue no order update. In that case there is no SQL version check or version increment for the order. If flush does issue an update, **Versioned update matches?** checks whether the expected version still matches, even if another transaction committed after the Java comparison.
5. A version mismatch rolls back the conflicting write. A match lets the edit and new revision become visible together if the transaction commits.

The Java comparison and the SQL predicate solve different problems. The first preserves the caller’s intent across requests. The second closes the race between reading and writing within a transaction. You do not need a transaction that spans both HTTP requests, and you should not hold one open while a user decides what to do.

**Key points**
- A row lock serializes physical writes; a version predicate rejects writes based on stale state.
- Carry the revision from the original read into a save request if the edit depends on that read.
- Keep the database version check even when the service validates the expected revision.

## Map the Version and Use It

An entity is a Java object JPA maps to persistent state. In this example, `ShippingOrder` maps to `shipping_orders`. An existing order has a non-null version in the database. The entity exposes that value for reads but has no version setter: Hibernate manages it. The identifier is assigned by the application when the order is created.

```java
package com.example.shipping;

import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

@Entity
@Table(name = "shipping_orders")
public class ShippingOrder {

    @Id
    private Long id;

    @Column(name = "shipping_method", nullable = false, length = 16)
    private String shippingMethod;

    @Version
    @Column(nullable = false)
    private Long version;

    protected ShippingOrder() {
    }

    public ShippingOrder(long id, String shippingMethod) {
        this.id = id;
        changeShippingMethod(shippingMethod);
    }

    public Long id() {
        return id;
    }

    public String shippingMethod() {
        return shippingMethod;
    }

    public Long version() {
        return version;
    }

    public void changeShippingMethod(String shippingMethod) {
        this.shippingMethod = Objects.requireNonNull(shippingMethod);
    }
}
```

The example schema uses a `bigint` column for the Java `Long`. Run this SQL in a scratch PostgreSQL database if you want to reproduce the example. The insert gives the demonstration a known starting point; it does not require Hibernate to start new entities at revision `7`.

```sql
CREATE TABLE shipping_orders (
    id bigint PRIMARY KEY,
    shipping_method varchar(16) NOT NULL,
    version bigint NOT NULL
);

INSERT INTO shipping_orders (id, shipping_method, version)
VALUES (42, 'GROUND', 7);
```

The wrong service below accepts the new method but loses the revision the user saw. The service runs in a transaction and changes an object that Hibernate is tracking, called a *managed entity*. It will still use optimistic locking at write time. The bug is that its starting point is whichever revision it loads during the save.

```java
package com.example.shipping;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class BlindShippingEdit {

    private final EntityManager entityManager;

    public BlindShippingEdit(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void change(long orderId, String newMethod) {
        ShippingOrder order = entityManager.find(ShippingOrder.class, orderId);
        if (order == null) {
            throw new EntityNotFoundException("Order " + orderId);
        }
        order.changeShippingMethod(newMethod); // Edits the latest read, not the user's read.
    }
}
```

The corrected service takes the expected revision as a separate input. It reads through the `EntityManager`, the JPA interface for loading and working with entities. It edits the managed object only after the comparison succeeds. `flush()` asks Hibernate to send pending changes to the database now; it does not commit them. This example flushes explicitly so it can read the new version when building the return value.

```java
package com.example.shipping;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ShippingEdits {

    private final EntityManager entityManager;

    public ShippingEdits(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public OrderView read(long orderId) {
        return viewOf(requireOrder(orderId));
    }

    @Transactional
    public OrderView change(ChangeShipping command) {
        ShippingOrder order = requireOrder(command.orderId());
        if (order.version().longValue() != command.expectedVersion()) {
            throw new StaleShippingEdit(command.orderId());
        }

        order.changeShippingMethod(command.newMethod());
        entityManager.flush(); // Execute the versioned update before reading its version.
        return viewOf(order);
    }

    private ShippingOrder requireOrder(long orderId) {
        ShippingOrder order = entityManager.find(ShippingOrder.class, orderId);
        if (order == null) {
            throw new EntityNotFoundException("Order " + orderId);
        }
        return order;
    }

    private static OrderView viewOf(ShippingOrder order) {
        return new OrderView(order.id(), order.shippingMethod(), order.version());
    }

    public record ChangeShipping(long orderId, long expectedVersion, String newMethod) {
    }

    public record OrderView(long orderId, String shippingMethod, long version) {
    }

    public static final class StaleShippingEdit extends RuntimeException {

        public StaleShippingEdit(long orderId) {
            super("Shipping settings changed for order " + orderId);
        }
    }
}
```

The two records are data carriers. `OrderView` gives the caller a method and the revision that goes with it. `ChangeShipping` brings that revision back with the decision. At an HTTP boundary, reject a missing revision rather than substituting the current one. Validate that the shipping method is one the product supports; a valid revision says nothing about whether `OVERNIGHT` is available for that order.

```mermaid
sequenceDiagram
    participant Caller
    participant Edits
    participant EM
    Caller->>Edits: read order 42
    Edits->>EM: find order 42
    EM-->>Edits: GROUND at 7
    Edits-->>Caller: OrderView at 7
    Caller->>Edits: TWO_DAY expected 7
    Edits->>EM: find order 42
    EM-->>Edits: GROUND at 7
    Edits->>EM: flush changed order
    EM-->>Edits: Update accepted
    Edits-->>Caller: OrderView at 8
```

1. **Caller** calls **Edits** to read order `42`. **Edits** calls **EM**, the `EntityManager`, which returns the order with `GROUND` at `7`. **Edits** returns an `OrderView` containing that revision.
2. **Caller** submits `TWO_DAY` with expected revision `7`. In this successful path, **Edits** asks **EM** to find the order again, and **EM** returns `GROUND` at `7`.
3. **Edits** compares revisions, changes the managed object, and asks **EM** to flush. **EM** reports success by returning normally after the database accepts the update.
4. **Edits** builds an `OrderView` at `8`. On an ordinary call that starts its own transaction, Spring commits before returning that view to **Caller**. If the call joins an existing transaction, the outer boundary still owns the final commit.

No call to a repository’s `save()` is needed after `find()`: Hibernate detects changes to the managed order. If the requested method is already set and Hibernate has no change to write, a normal flush does not force an update just to advance the version. In that case, the returned revision can stay the same.

**Key points**
- Map one provider-managed `@Version` field with a non-null database column.
- Compare the caller’s expected revision; never copy it into the managed entity’s version field.
- Edit managed state directly and flush explicitly only when you need the write or its result at that point.

## Under the Hood

At startup, Hibernate builds a `SessionFactory`, the shared factory for Hibernate sessions. As part of that work, it reads the entity mapping, including the identifier, table, columns, and version property. It knows `ShippingOrder` is versioned before the first request. The version values themselves are not startup metadata: `7` belongs to a specific row read during a transaction.

Spring also prepares a proxy for the transactional service. A proxy is an object that intercepts the call before delegating to the target method. For this imperative application, an external call through the proxy reaches Spring’s `TransactionInterceptor`. With `JpaTransactionManager`, Spring starts or joins a transaction and uses an `EntityManager` associated with the calling thread. The injected `EntityManager` reference routes operations to the `EntityManager` bound to that transaction. Neither that `EntityManager` nor its managed objects should be shared across request threads.

```mermaid
sequenceDiagram
    participant App
    participant Tx
    participant TM as JpaTransactionManager
    participant Edits
    participant Session
    participant PG
    App->>Tx: Call change
    Tx->>TM: Get transaction
    TM->>Session: Begin via JPA EntityTransaction
    Session-->>TM: Transaction started
    TM-->>Tx: Transaction status
    Tx->>Edits: Invoke service
    Edits->>Session: find order 42
    Session->>PG: SELECT order 42
    PG-->>Session: Row at revision 7
    Session-->>Edits: Managed order at 7
    Edits->>Session: flush()
    Session->>PG: UPDATE where version is 7
    PG-->>Session: Updated row count
    Session-->>Edits: Return or throw
    Edits-->>Tx: View or exception
    Tx->>TM: Request commit or rollback
    TM->>Session: Complete via JPA EntityTransaction
    Session-->>TM: Completion or failure
    TM-->>Tx: Completion or failure
    Tx-->>App: View or failure
```

1. **App** calls `change` through **Tx**, Spring’s transaction advice. In the pictured call, **Tx** obtains a new transaction from **JpaTransactionManager**, which begins it through Hibernate’s JPA `EntityTransaction`. **Tx** then invokes **Edits**, the target service.
2. **Edits** calls `find` on **Session**. With no existing managed copy in this new persistence context, and no cache hit in this example, **Session** sends a `SELECT` to **PG**, PostgreSQL. **PG** returns the row at `7`, and **Session** returns a managed order at `7` to **Edits**.
3. **Edits** compares the expected version, changes the shipping method, and calls `flush`. **Session** detects the change and sends **PG** an update that requires version `7`.
4. **PG** returns the updated row count through JDBC, the Java database driver interface. **Session** checks the count: on success it returns to **Edits**, and on a stale update it throws. **Edits** returns a view or lets the exception reach **Tx**.
5. **Tx** asks **JpaTransactionManager** to commit on success or roll back on the locking failure. The manager completes the transaction through JPA. If commit itself fails, **App** receives a failure, not the view built by the target method.

A *persistence context* is the set of entity instances the session manages for a unit of work. It tracks entities by identity and records their loaded state. In this example Hibernate has both the `ShippingOrder` object, which you can mutate, and an internal `EntityEntry` that tracks information such as the loaded state and version. A repeat `find` within the same context can return the same object without another `SELECT`. Calling `find` again is therefore not a substitute for the version predicate.

At flush, Hibernate performs *dirty checking*: it finds persistent attributes whose values have changed. For this ordinary mutable entity, it can compare current values with the loaded snapshot. Hibernate schedules an `EntityUpdateAction` in its `ActionQueue`, which holds database work to execute during the flush. For a change to `shippingMethod`, Hibernate calculates the next numeric version and uses the previously loaded version as the expected one. The two values serve different purposes: one is written to the row, the other decides whether the row is eligible to change.

The SQL effect for order `42` looks like this. Hibernate uses bound parameters; the literals show what those parameters represent. The exact formatting and column order are not important.

```sql
UPDATE shipping_orders
SET shipping_method = 'TWO_DAY', version = 8
WHERE id = 42 AND version = 7;
```

At PostgreSQL’s default `READ COMMITTED` isolation, an isolation level that gives each statement a view of committed data at its start, the update can still wait. If another transaction is already updating order `42`, PostgreSQL waits for that writer to finish. If the first writer commits revision `8`, PostgreSQL rechecks the waiting update’s predicate against the new row version. `version = 7` is now false, so the second update affects zero rows. If the first writer rolls back, the second can proceed if the row still matches. At stronger isolation levels, a concurrent update can instead surface as a serialization failure, which means the transaction must be abandoned rather than continued.

For this single-row entity update, zero affected rows is not success. The row was changed or removed after the entity was read. Hibernate checks the outcome and the JPA API can report `jakarta.persistence.OptimisticLockException`. Depending on where it surfaces and whether Spring translates it, the caller may instead see a Spring `OptimisticLockingFailureException` subtype. With explicit `flush()`, the failure can surface inside the service call. Without it, the flush at commit can fail after the target method has returned. Handle the failure outside the transaction boundary, not by catching it and continuing to write in that transaction.

### See It Yourself

Use a scratch PostgreSQL database. For logs from the application, set the following levels in `application.yml`. The bind logger shows parameter positions and values. Match them to the `SET` and `WHERE` placeholders in the SQL log to identify the new and old versions. Use it in development, not as a production default: bind logs can expose application data.

```yaml
logging:
  level:
    "org.hibernate.SQL": DEBUG
    "org.hibernate.orm.jdbc.bind": TRACE
```

Put a breakpoint immediately before `entityManager.flush()` in `ShippingEdits.change`. Configure it to suspend only the hitting thread and fire only when `"TWO_DAY".equals(command.newMethod())`. Start a `TWO_DAY` call with expected revision `7`. While it is paused, run an `OVERNIGHT` call on another thread with the same expected revision and wait for it to commit. Then resume the first call. Follow its `UPDATE` in the logs, inspect the exception at the call boundary, then run `SELECT shipping_method, version FROM shipping_orders WHERE id = 42;` in a separate database session. The row has `OVERNIGHT` and revision `8`. If the first call failed at the Java comparison instead, you did not reproduce the race: let it reach the breakpoint before starting the second call.

**Key points**
- Startup builds mapping and transaction infrastructure; at runtime, the persistence context tracks each managed order’s revision and can return that same order to repeated `find` calls within the same context.
- Flush guards the order update with the version Hibernate currently tracks, which may come from an earlier flush rather than the original load.
- PostgreSQL can wait for a concurrent writer before rejecting the stale predicate.
- A flush can succeed before commit, and a locking failure can surface at either boundary.

## Decide What to Do After a Conflict

A conflict tells you that an assumption is out of date. It does not tell you whether the original intent is still valid. For an interactive edit, do not silently retry `TWO_DAY` against revision `8`. That would overwrite `OVERNIGHT` after discovering that someone else chose it. Return a conflict, show the current method, and let the user decide whether to submit a new edit.

At an HTTP boundary, `409 Conflict` is a reasonable response for a stale revision carried in the request body. If the API uses `If-Match`, a request header that makes the write conditional on a matching representation identifier, use `412 Precondition Failed` when that condition is false. Fetch fresh data in another transaction if the response needs the latest state; do not query through the transaction that just failed. By the time the response arrives, even that fresh state can have changed again.

```mermaid
flowchart TD
    A["Write conflict"] --> B["Finish failed transaction"]
    B --> C{"Can the intent be recomputed?"}
    C -->|No| D["Report conflict to caller"]
    C -->|Yes| E["Start fresh transaction with clean managed state"]
    E --> F["Reload and recompute"]
    F --> G{"Attempt succeeds?"}
    G -->|Yes| H["Return committed result"]
    G -->|No| I["Stop or retry within budget"]
```

1. **Write conflict** means the proposed update did not win. **Finish failed transaction** lets the transaction boundary roll back and discard the failed attempt’s managed state.
2. **Can the intent be recomputed?** separates an edit based on specific old data from an operation whose rules can run again on new data. On **No**, **Report conflict to caller** preserves the caller’s ability to decide.
3. On **Yes**, start a new transaction and use a new or cleared persistence context. Then **Reload and recompute** applies the business rule to the current state instead of replaying a stale replacement value.
4. **Attempt succeeds?** includes commit. On **Yes**, **Return committed result** reports only a completed attempt. On **No**, **Stop or retry within budget** returns a failure or repeats the fresh-transaction process if the policy permits it.

A retry can fit a background operation such as recalculating a derived value from current inputs, provided it is safe to run the attempt more than once. Put the retry loop outside the transaction: each attempt must enter a new transaction after the previous one finishes. Bound attempts and total time. A short randomized delay can spread retries out when many workers conflict at once. Do not wrap a failed flush in a loop inside the same service transaction.

The cost shows up on hot rows, rows many requests try to write at once. Each losing attempt pays for its reads, business logic, database write attempt, and rollback. PostgreSQL may make it wait for the winner before discovering it will lose, using a database connection while it waits. Retries add load precisely when the system is already contending. Track conflict rates by operation, retry counts, transaction duration, and connection pool waits. If one order-level counter or status field attracts most writes, consider changing the write pattern before increasing retry limits.

Also consider work the database cannot undo. Calling a carrier to book overnight shipping before the order commits can leave a booking for a change that lost. A common alternative is to write an *outbox record*: a database row describing a message to deliver later, committed in the same transaction as the order. A separate sender delivers it after commit. That prevents a rolled-back edit from creating a committed delivery request, but the sender still needs a way to handle duplicate delivery.

**Key points**
- Report stale interactive edits rather than retrying them against a revision the user never saw.
- Retry only recomputable work, in a fresh transaction and within a bounded budget.
- Watch for waiting and wasted work on hot rows, not just exception counts.
- A database rollback cannot undo an external call made before commit.

## What Optimistic Locking Is NOT

```mermaid
flowchart LR
    A["@Version"] --> B["Guarded entity update"]
    B --> C["Not a reservation at read"]
    B --> D["Not a guard for bulk SQL"]
    B --> E["Not a cross-row invariant"]
```

1. **@Version** marks the revision Hibernate manages. It leads to a **Guarded entity update**, a write conditional on the entity’s previous revision.
2. **Not a reservation at read** means an ordinary read still lets other transactions change the row.
3. **Not a guard for bulk SQL** means a statement that bypasses managed entity updates needs its own version policy.
4. **Not a cross-row invariant** means protecting one revision does not enforce a rule involving independently updated rows.

### Not a reservation

An ordinary `find` does not reserve order `42` while you compute a shipping choice. *Pessimistic locking* is the contrasting strategy: acquire a database lock before doing work that must exclude competing writers. It can make sense for a short operation with expensive conflicts, but it introduces waiting earlier and can contribute to deadlocks, where transactions wait on locks held by one another. Neither strategy is a reason to keep a database transaction open while a person fills out a form.

### Not automatic protection for bulk writes

A bulk update changes rows directly rather than loading entities and letting Hibernate detect their changes. JPQL bulk updates and native SQL do not get the normal per-entity version check and increment just because the entity has `@Version`. The first statement below can even let an older Hibernate update succeed later: the row changed, but its version stayed at `7`. The second statement shows the contract for a direct edit of a single order.

```sql
-- Wrong for a versioned edit: the row changes without a new revision.
UPDATE shipping_orders
SET shipping_method = 'OVERNIGHT'
WHERE id = 42;
```

```sql
-- Right for a direct edit: check the expected revision and advance it together.
UPDATE shipping_orders
SET shipping_method = 'OVERNIGHT', version = version + 1
WHERE id = 42 AND version = 7;
```

Treat the second statement’s affected row count as the result: one means the statement matched, zero means it did not. Do not run both statements in sequence as a single edit. Direct updates also do not refresh an already managed object. Prefer a separate unit of work for such updates, or explicitly reconcile the persistence context before reusing affected objects. For a migration or batch job that intentionally does not check per-request expectations, still decide whether it must advance revisions so outstanding edits will fail rather than undo the job’s changes.

### Not a cross-row business rule

Suppose orders `42` and `43` compete for the last overnight slot. Both transactions can observe that one slot is left, then change different order rows. Both version checks succeed because each writer checks a different row. If only one slot may be assigned, enforce the rule where the writers actually compete: for example, claim the same slot row with a conditional update, or enforce uniqueness for the assignment. A business rule that must remain true after every commit is an *invariant*. A version on `ShippingOrder` protects an order’s revision, not the slot invariant.

**Key points**
- An optimistic read does not claim the row for a later write.
- Every writer must honor the version contract if stale edits must be detected.
- Put cross-row rules at a database boundary that can enforce them.

## Putting It All Together

Start with order `42` at `GROUND`, revision `7`. Confirm the happy path first: submit expected revision `7` with `OVERNIGHT`, then read the row in a fresh transaction. It should show `OVERNIGHT` at `8`. Next submit `TWO_DAY` with expected revision `7`. The service should reject the request without issuing an update for the order. That test proves you preserved the revision from the caller.

Then test the race that the Java comparison cannot stop. Use two transactions on separate threads and coordinate them with a `CountDownLatch`, a Java synchronization aid that lets a thread wait until another reaches a known point. Ensure both calls load and validate `7`. Hold the second just before flush, let the first commit, then release the second. Do not use sleeps to guess when a read or commit happened. Seed the order in a committed transaction, and verify the outcome from a fresh one so the assertion cannot read a cached managed object.

```mermaid
sequenceDiagram
    participant A as Writer A
    participant B as Writer B
    participant PG
    A->>PG: Read order 42
    PG-->>A: GROUND at 7
    B->>PG: Read order 42
    PG-->>B: GROUND at 7
    A->>PG: Write OVERNIGHT at 7
    PG-->>A: One row updated
    A->>PG: Commit
    B->>PG: Write TWO_DAY at 7
    PG-->>B: Zero rows updated
    B->>PG: Roll back
```

1. **Writer A** reads order `42` from **PG**, PostgreSQL, and gets `GROUND` at `7`. **Writer B** independently reads it from **PG** and gets the same values.
2. **Writer A** asks **PG** to write `OVERNIGHT` conditional on revision `7`. **PG** reports one updated row. **Writer A** commits, making `OVERNIGHT` at revision `8` visible.
3. **Writer B** asks **PG** to write `TWO_DAY` conditional on the same revision `7`. **PG** reports zero updated rows because the predicate no longer matches.
4. **Writer B** rolls back after Hibernate detects the failed update. The test should find only **Writer A**’s change in a fresh read.

Use PostgreSQL for the race test when that is your production database. A test that runs both edits in one transaction can accidentally reuse the same managed order. A test that runs the edits serially without controlling the reads may exercise only the Java comparison. You want both proofs: that an already stale request never writes, and that a request which becomes stale during the transaction cannot overwrite the winner.

That is the boundary worth remembering. The read tells you what was true when you made the decision. The guarded update tells you whether that decision still has a valid starting point when you write.

**Key points**
- Test stale requests and competing transactions as separate cases.
- Use independent transactions and explicit coordination to prove the database check.
- Assert the final method and revision after the winning transaction commits.
