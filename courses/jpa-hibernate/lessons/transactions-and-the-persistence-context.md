# Transactions and the Persistence Context

A library checkout reports success. The service loads book `42` with one copy available, takes the copy, and reads the book again. The second read says zero. But when the next request loads the book from PostgreSQL, it still finds one copy.

The checkout method inherited `@Transactional(readOnly = true)` from a catalog service. Both reads returned the same Java object, so the second read confirmed only that the object had changed. In this read-only transaction, Hibernate did not send a stock `UPDATE`.

You move checkout to a writable service method. Now a successful call updates the row. But two simultaneous requests can still both report success: each can read one copy before either writes zero. Fixing the missing write did not fix the race.

To explain both failures, separate three events: changing a Java object, sending SQL, and committing a database transaction. Then ask who owns the transaction and what another transaction can see while it runs.

**A persistence context tracks managed entity instances so Hibernate can turn their changes into SQL at flush time, while the database transaction determines which writes commit or roll back together.**

## From a Setter to a Database Write

An `EntityManager` is the Jakarta Persistence API you use to load and change entities. Its persistence context keeps one managed Java instance for a given entity identity, such as `Book` with ID `42`. A **managed** instance belongs to that context; Hibernate can detect changes to its mapped fields. Calling `find` twice for the same identity in that context normally gives you the same object, not a fresh account of what PostgreSQL contains.

A **flush** synchronizes pending changes with the database by executing SQL. A **commit** makes the transaction's writes permanent. A **rollback** undoes uncommitted database writes, including SQL from an earlier flush. None of those operations rewinds a Java field assignment.

```mermaid
flowchart LR
    A["Find Book 42"] --> B["Managed Book has stock 1"]
    B --> C["Setter changes stock to 0"]
    C --> D["Flush sends UPDATE"]
    D --> E{"Transaction outcome"}
    E -->|"Commit"| F["Database stock is 0"]
    E -->|"Rollback"| G["Database stock stays 1"]
```

1. `Find Book 42` returns a `Managed Book` with stock `1`. If the book is not already in the context, Hibernate loads it.
2. `Setter changes stock to 0` modifies that Java instance. Another `find` in the same context can see zero before PostgreSQL receives any update.
3. `Flush sends UPDATE` writes the new value in the current transaction. Here the entity is writable and its stock differs from the loaded value.
4. At `Transaction outcome`, `Commit` makes zero the committed value. `Rollback` leaves the committed value at one, even if the Java object still says zero.

These examples use Spring Boot's JPA starter and the PostgreSQL JDBC driver. Assume the database already has a matching `book` table and a row with ID `42`. Disable Open EntityManager in View so a servlet request does not keep a persistence context open after the service transaction.

```yaml
# src/main/resources/application.yml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/library
    username: library
    password: library
  jpa:
    open-in-view: false
```

```java
package com.example.library;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "book")
public class Book {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false)
    private String title;

    @Column(nullable = false)
    private int stock;

    protected Book() {
    }

    public Book(String title, int stock) {
        this.title = title;
        this.stock = stock;
    }

    public void takeCopy() {
        if (stock < 1) {
            throw new IllegalStateException("No copies of " + title);
        }
        stock--;
    }

    public int getStock() {
        return stock;
    }
}
```

```java
package com.example.library;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutService {

    private final EntityManager entityManager;

    public CheckoutService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public int checkout(long bookId) {
        Book book = entityManager.find(Book.class, bookId);
        if (book == null) {
            throw new IllegalArgumentException("No book " + bookId);
        }
        book.takeCopy(); // Managed state changes without a call to save.
        return book.getStock();
    }
}
```

In Boot's Spring Data JPA setup, the injected `EntityManager` is a shared proxy. A proxy is an object that forwards a call while adding behavior. This one routes JPA calls to the actual `EntityManager` associated with the current transaction. Spring uses a different proxy around `CheckoutService` to apply `@Transactional`. The two proxies have different jobs.

Spring Data JPA's inherited CRUD reads default to read-only transactions, and inherited writes such as `save` use ordinary writable transactions. Declared query methods do not get transaction settings by default. An outer service transaction determines the settings for repository calls that join it. If you call `findById` with no outer transaction and Open EntityManager in View disabled, the repository's transaction ends before control returns to you. Changing the returned, detached entity afterward is not a database write.

**Key points**
- Within a persistence context, identity lookup can return an object whose fields differ from the database row.
- Change a managed entity in a writable transaction; you do not need `save` to make Hibernate detect the change.
- Put the transaction on the service method that owns the whole read–check–write operation.

## Under the Hood

When Spring creates the service bean, its transaction infrastructure arranges for calls to eligible methods to pass through a proxy. That setup does not open a database connection. On a call to `checkout`, `TransactionInterceptor` resolves the method's transaction attributes and asks `JpaTransactionManager` to start or join a transaction. The default propagation is `REQUIRED`: join an existing transaction if there is one, otherwise start one. Only the call that starts the transaction owns its completion.

This trace assumes an external call to `checkout`, no existing transaction, Open EntityManager in View disabled, and no earlier flush.

```mermaid
sequenceDiagram
    participant C as Caller
    participant T as TransactionInterceptor
    participant M as JpaTransactionManager
    participant S as CheckoutService target
    participant E as Shared EntityManager proxy
    participant H as Hibernate SessionImpl
    participant D as PostgreSQL
    C->>T: Call checkout through proxy
    T->>M: Request REQUIRED transaction
    M->>H: Create session and begin
    M->>M: Bind EntityManager to thread
    M-->>T: Return transaction status
    T->>S: Invoke target checkout
    S->>E: find Book 42
    E->>H: Delegate find to the thread-bound EntityManager
    H->>D: SELECT book
    D-->>H: Return stock 1
    H-->>E: Return managed Book
    E-->>S: Return managed Book
    S->>S: Change stock to 0
    S-->>T: Return stock 0 from target
    T->>M: Request commit
    M->>H: Commit JPA transaction
    H->>D: Flush book UPDATE
    H->>D: Commit through JDBC
    D-->>H: Confirm commit
    H-->>M: JPA commit completes
    M->>M: Unbind EntityManager
    M->>H: Close session
    M-->>T: Return after cleanup
    T-->>C: Return stock 0
```

1. `Caller` crosses the service proxy. `TransactionInterceptor` asks `JpaTransactionManager` for a `REQUIRED` transaction. With nothing to join, the manager creates an `EntityManager` backed by Hibernate's `SessionImpl`, begins its JPA transaction, and binds the `EntityManager` to the calling thread for that factory. It then returns the transaction status.
2. `TransactionInterceptor` invokes the target on the same thread. The target's shared `EntityManager` finds the bound `SessionImpl`. On a context miss, Hibernate issues the `SELECT` to `PostgreSQL`, registers the returned `Book` as managed, and gives it to the target.
3. The target changes stock and returns to `TransactionInterceptor`. No `UPDATE` ran at the setter. The interceptor requests commit from `JpaTransactionManager`, which calls `commit` on the JPA `EntityTransaction`.
4. `SessionImpl` flushes before the JDBC commit on this writable path. Hibernate detects the stock change and sends the `UPDATE` to `PostgreSQL`. Only after the flush succeeds does it commit through JDBC. `PostgreSQL` confirms commit, and the JPA commit returns to the manager.
5. `JpaTransactionManager` unbinds and closes the `EntityManager` it created, so the `Book` becomes detached. Completion returns to `TransactionInterceptor`, which returns zero to `Caller`. If this call had only joined an outer transaction, returning would not commit, close the shared context, or tell the caller that the write was durable.

Hibernate's persistence context uses an identity lookup keyed by `EntityKey` and keeps bookkeeping in an `EntityEntry` for each tracked instance. For a typical writable load, the entry retains a snapshot of loaded values. At flush, `DefaultFlushEntityEventListener` can compare mapped values with that snapshot; bytecode-enhanced dirty tracking can help identify changed fields. Hibernate adds an `EntityUpdateAction` to the session's separate `ActionQueue`, which executes pending work through Hibernate's JDBC machinery. Two setter calls before one flush need not produce two updates.

The sequence shows the last normal flush opportunity, not the only one. With `AUTO` flush mode, Hibernate can flush before a JPQL query that overlaps pending changes, so the query can account for those changes. An explicit `flush()` in a transaction requests synchronization immediately. A non-deferred constraint can therefore fail inside the target or during commit-time flush, after the target returns but before the proxy returns. A deferred constraint can still fail at database commit.

For a **new** read-only transaction, `HibernateJpaDialect` normally selects `MANUAL` flush mode, which suppresses automatic flush. With a transaction-local `EntityManager`, it also sets the session's default read-only flag: ordinary field changes to entities loaded as read-only are not dirty-checked. Explicit flush is not disabled, and neither setting prohibits all write SQL. If the connection is actually running a PostgreSQL read-only transaction, PostgreSQL rejects ordinary writes. A `REQUIRED` method marked `readOnly = true` that joins an outer writable transaction does not switch that transaction into read-only mode.

### See It Yourself

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
    org.hibernate.SQL: DEBUG
```

Call `checkout(42)` through the injected service. Look for transaction creation, the book `SELECT`, the manager's commit attempt, the book `UPDATE`, and cleanup, in that order for this example. A commit-attempt message is not proof of success. To watch the handoffs, break at `JpaTransactionManager.doBegin`, `DefaultFlushEntityEventListener.onFlushEntity`, and `JpaTransactionManager.doCommit`. To verify the committed value, read from a fresh transaction rather than calling `find` again in the original context.

**Key points**
- The service proxy applies transaction rules; the shared `EntityManager` proxy finds the thread-bound delegate.
- Hibernate tracks entity identity and state separately from queued SQL actions.
- A method that joins a transaction does not own its commit, and its local read-only declaration does not change the outer transaction.

## Rollback and Propagation

A rollback rule tells Spring what to do when an exception leaves an advised method. By default, `RuntimeException` and `Error` trigger rollback; a checked `IOException` does not. If a method changes managed stock and then throws `IOException`, Spring can flush and commit that change before rethrowing the exception. Use `rollbackFor` when that checked failure means the database work must not stand. If your application wants checked exceptions to roll back by default, `@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)` changes the global default.

```java
package com.example.library;

import java.io.IOException;
import java.io.OutputStream;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReceiptCheckout {

    private final CheckoutService checkouts;

    public ReceiptCheckout(CheckoutService checkouts) {
        this.checkouts = checkouts;
    }

    @Transactional
    public void defaultRule(long bookId, OutputStream receipt) throws IOException {
        checkouts.checkout(bookId);
        receipt.write(1); // An IOException can escape after stock commits.
    }

    @Transactional(rollbackFor = IOException.class)
    public void rollbackOnReceiptFailure(long bookId, OutputStream receipt)
            throws IOException {
        checkouts.checkout(bookId);
        receipt.write(1); // An escaping IOException now triggers rollback.
    }
}
```

In both methods, `checkout` joins the transaction started by `ReceiptCheckout`. The stream is just a way to demonstrate a checked exception. Rolling back the database cannot retract bytes already written, and putting a real receipt delivery inside the transaction makes it wait on I/O.

**Propagation** determines how an advised call relates to a transaction already in progress. A **rollback-only** flag says a transaction may continue executing code but cannot commit. Suppose checkout changes stock and calls an optional step on another Spring bean. That step throws an `IllegalStateException`, which checkout catches. The catch does not decide the outcome on its own; the proxy for the optional step has already seen the exception.

```mermaid
flowchart TD
    A["Outer checkout starts transaction"] --> B{"Inner call crosses a proxy"}
    B -->|"REQUIRED"| C["Inner joins outer transaction"]
    B -->|"REQUIRES_NEW"| D["Outer is suspended and inner starts a transaction"]
    C --> E["Inner failure marks shared transaction rollback-only"]
    D --> F["Inner failure rolls back inner transaction"]
    E --> G["Outer catches and returns normally"]
    F --> H["Outer resumes, catches, and returns normally"]
    G --> I["Outer rolls back with UnexpectedRollbackException"]
    H --> J["Outer can commit its stock change"]
```

1. `Outer checkout starts transaction` and changes managed stock. `Inner call crosses a proxy`, so the inner method's propagation and rollback rules apply.
2. With `REQUIRED`, `Inner joins outer transaction`. Its unchecked exception leaves the inner method and `Inner failure marks shared transaction rollback-only` under Spring's default participation behavior.
3. `Outer catches and returns normally`, but the shared transaction cannot commit. `Outer rolls back with UnexpectedRollbackException` tells the caller that the apparent success did not produce a commit.
4. With `REQUIRES_NEW`, `Outer is suspended and inner starts a transaction`. The new transaction has a separate persistence context in this setup. `Inner failure rolls back inner transaction` without marking the outer one.
5. `Outer resumes, catches, and returns normally`. `Outer can commit its stock change` if nothing else prevents it. If the exception instead escapes the outer method, the outer rollback rules still apply.

Use `REQUIRES_NEW` only when independent completion is intended. An independently committed audit record can survive a failed checkout; an independently committed order that was supposed to match stock cannot be undone by rolling back the outer transaction. The outer transaction also keeps its acquired resources while suspended. The inner transaction may need another pooled connection and can wait on a row lock held by the outer transaction that's waiting for it to finish.

`NESTED` is different: where supported, it uses a **savepoint**, a point you can roll back to within the same database transaction. Successful nested work still depends on the outer commit. `JpaTransactionManager` does not enable nested transactions by default. Even with JDBC savepoints enabled and supported, rolling back to one does not rewind the JPA persistence context. Do not use `NESTED` as partial rollback for managed entities.

`NOT_SUPPORTED` suspends the current transaction and runs the method without it. That does not commit the suspended work, release its locks, or prevent a downstream transactional method from starting a new transaction. Use it to express that a method must not participate, not as a way to deliver a payment safely.

A direct call on `this` never crosses the service proxy. That matters even inside a transaction: a self-call to a `REQUIRES_NEW` method keeps running in the outer transaction. Private methods cannot be advised in proxy mode, and a final method on a class-based proxy is not advised. A final class cannot be subclassed for class-based proxying, so proxy creation fails.

```java
package com.example.library;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutBoundary {

    private final CheckoutService checkouts;

    public CheckoutBoundary(CheckoutService checkouts) {
        this.checkouts = checkouts;
    }

    public int wrong(long bookId) {
        return this.independentCheckout(bookId); // Skips REQUIRES_NEW advice.
    }

    public int right(long bookId, IndependentCheckout worker) {
        return worker.run(bookId); // Pass the Spring-managed worker proxy.
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public int independentCheckout(long bookId) {
        return checkouts.checkout(bookId);
    }
}

@Service
class IndependentCheckout {

    private final CheckoutService checkouts;

    IndependentCheckout(CheckoutService checkouts) {
        this.checkouts = checkouts;
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public int run(long bookId) {
        return checkouts.checkout(bookId);
    }
}
```

Notice the subtlety in `wrong`: `CheckoutService` is a different proxied bean, so its `REQUIRED` still applies. With no outer transaction, it starts one; with an outer transaction, it joins instead of suspending it. Prefer a separate bean injected through the constructor. If you must stay in one bean, true self-injection means obtaining a Spring-managed reference to your own **proxy**, not assigning `this`; it introduces a circular dependency to manage. `TransactionTemplate` makes the boundary explicit in code without a proxy call. AspectJ transaction mode, when configured with weaving, can advise self-invocation because it does not depend on an external call crossing a Spring proxy.

**Key points**
- A checked exception does not cause rollback by default; use `rollbackFor` when the checked failure invalidates the database work.
- Catching an inner `REQUIRED` failure does not clear rollback-only; `REQUIRES_NEW` gives the inner call a separate outcome.
- A savepoint rolls back JDBC work, not managed Java state; suspension does not release outer locks.
- A method's annotation matters only if transaction advice actually runs.

## Production Concerns and Pitfalls

**Isolation** controls what concurrent database transactions can observe and which conflicting operations may commit. PostgreSQL defaults to `READ COMMITTED`: each ordinary `SELECT` sees a snapshot of data committed when that statement starts, plus the transaction's own changes. Two transactions can both read stock `1`. Hibernate's identity map does not help: each transaction has its own managed `Book`.

```mermaid
sequenceDiagram
    participant A as Checkout A
    participant D as PostgreSQL
    participant B as Checkout B
    A->>D: SELECT stock
    D-->>A: Stock 1
    B->>D: SELECT stock
    D-->>B: Stock 1
    A->>D: UPDATE stock to 0
    B->>D: UPDATE stock to 0
    A->>D: Commit
    D-->>B: Waiting UPDATE succeeds
    B->>D: Commit
```

1. `Checkout A` and `Checkout B` each ask `PostgreSQL` for stock before either writes. Both get `1` and pass the Java check.
2. `Checkout A` writes `0` and locks the row. `Checkout B` tries to write its already computed `0` and waits for the conflicting update.
3. `Checkout A` commits. `PostgreSQL` lets the waiting update proceed because the row still matches the update's ID predicate. The statement does not check that the old stock was `1`.
4. `Checkout B` commits too. Both calls report success, yet the row records only one decrement. This is a **lost update**: the second write overwrites using a value calculated from stale input.

Choose a fix that protects the rule, not just the final value. For a single counter, you can let the database check and decrement in one statement. At `READ COMMITTED`, the second writer rechecks the predicate against the updated row after the first commits, so it affects zero rows. Treat that row count as failure to reserve, and do not mix the statement with a previously loaded `Book` you expect Hibernate to refresh automatically.

```sql
-- A row count of 1 reserves a copy; 0 means no matching copy was available.
UPDATE book
SET stock = stock - 1
WHERE id = 42 AND stock > 0;
```

When the business rule needs a read before the write, **pessimistic locking** acquires a database lock before checking stock. On PostgreSQL, `SELECT ... FOR UPDATE` locks selected rows against conflicting updates and locks. The locks normally last until transaction completion, but rolling back to an earlier savepoint releases locks acquired after it. It does not block ordinary readers, and locking a book row does not lock other books, protect an absent row, or enforce a rule spanning a range of rows. Load and check the book under the lock. If this method joins a transaction that already has the book managed, `find` with `PESSIMISTIC_WRITE` can lock the row without refreshing the instance. If you need a fresh read in that context, use `refresh(book, LockModeType.PESSIMISTIC_WRITE)` before checking, provided it is safe to discard any pending changes to the book.

```java
package com.example.library;

import jakarta.persistence.EntityManager;
import jakarta.persistence.LockModeType;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class LockedCheckoutService {

    private final EntityManager entityManager;

    public LockedCheckoutService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(timeout = 3)
    public void checkout(long bookId) {
        Book book = entityManager.find(Book.class, bookId, LockModeType.PESSIMISTIC_WRITE);
        if (book == null) {
            throw new IllegalArgumentException("No book " + bookId);
        }
        book.takeCopy(); // Check stock after acquiring the row lock.
    }
}
```

**Optimistic locking** lets both readers proceed but detects an intervening write. A mapped `@Version` field makes Hibernate include the expected version in the update predicate and advance the version when it writes. The stale writer affects zero rows and fails instead of reporting success. Retry, if appropriate, in a new transaction with a fresh read; with one copy left, the retry should report sold out. A hot row can make either approach expensive: pessimistic locking queues callers, while optimistic locking can waste work on retries.

PostgreSQL `REPEATABLE READ` keeps a stable snapshot. If both checkouts read it and try to update the same row, the stale updater can fail with a serialization error rather than silently overwrite it. That level can still allow **write skew**: two transactions read the same rule across several rows and change different rows, violating the rule together without writing the same row. `SERIALIZABLE` rejects transactions whose combined effects cannot be explained by any serial order. For a serialization failure, retry the whole transaction with bounded attempts, not just the last SQL statement. A single conditional update is simpler when your rule fits in one row.

Spring exposes these choices through `@Transactional(isolation = Isolation.REPEATABLE_READ)` or `Isolation.SERIALIZABLE`. Like `timeout`, expressed in seconds, isolation applies when starting a transaction, not when a `REQUIRED` call joins one. A transaction timeout is not a wall-clock interrupt for arbitrary Java code or a timeout for an HTTP client. Decide which layer must bound database waits and which must bound network waits.

**Flush and clear serve different purposes.** A big update job that flushes every 100 books still retains managed objects and their bookkeeping. After each flush, `clear()` detaches them, allowing memory to be reclaimed if nothing else holds references. Clear before flushing and you can discard pending changes. Do not load all the books into a list first: that list can keep them reachable even after `clear()`.

```java
package com.example.library;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StockBatch {

    private final EntityManager entityManager;

    public StockBatch(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void reserveOnePerBook(Iterable<Long> bookIds) {
        int pending = 0;
        for (long bookId : bookIds) {
            Book book = entityManager.find(Book.class, bookId);
            if (book == null) {
                throw new IllegalArgumentException("No book " + bookId);
            }
            book.takeCopy();
            if (++pending == 100) {
                entityManager.flush();
                entityManager.clear(); // Flush alone leaves the books managed.
                pending = 0;
            }
        }
    }
}
```

Commit flushes the final partial chunk. This job still uses one transaction: `clear()` does not release row locks or return the connection. If partial progress is acceptable, committing separate chunks shortens resource holds, but then you need a way to resume without repeating reservations already committed.

**Key points**
- Two transactions can pass the same Java stock check; the final write must enforce or protect the rule.
- Lock before deciding, use a version to detect stale writes, or make the check part of the update.
- Retry serialization failures from the transaction boundary with a fresh read.
- Flush bounds pending work; clearing bounds context retention; committing bounds the transaction.

## What a Transaction Is NOT

### It Is Not a Save Button

`save` is not a promise about when SQL runs. Spring Data JPA uses `persist` for a new entity and `merge` otherwise. With this book's `IDENTITY` key, Hibernate can insert early to obtain the ID. `saveAndFlush` requests a flush of pending context work, not just the one entity. It does not commit an outer transaction or guarantee that a deferred constraint will pass. An unnecessary flush per row can also prevent compatible statements from accumulating for JDBC batching.

### It Is Not the Same Thing as the Persistence Context

In this setup, the manager closes the context it created at transaction completion. In Boot's servlet JPA setup with Open EntityManager in View enabled, normally the default, the request-bound context can remain open across service transactions. A setter outside a transaction does not immediately write, but a later writable transaction that reuses the context can flush that mutation. With Open EntityManager in View disabled and no existing transaction or bound context, a nontransactional `find` through the shared proxy can use a temporary context. Its returned entity is detached once that context closes.

```mermaid
flowchart LR
    N["New Book instance"] -->|"persist"| M["Managed instance"]
    M -->|"detach, clear, or close"| D["Detached instance"]
    D -->|"merge copies state and returns"| R["Managed merge result"]
```

1. `New Book instance` is not tracked. `persist` associates that instance with the context as a `Managed instance`.
2. `detach, clear, or close` leaves a `Detached instance`. A held Java reference still works, but ordinary field changes are no longer tracked by that context.
3. `merge copies state and returns` the `Managed merge result` in the receiving context. The detached argument stays detached; use the returned instance for further managed changes.

### It Is Not an Undo Log for Java Objects

If a `Book` says zero when rollback occurs, the Java object can still say zero afterward. The same problem appears after rolling database work back to a savepoint: a managed object may still hold the values set after the savepoint. Do not keep working from those values as though rollback restored them. End the failed unit of work and reload in a fresh context when you need the committed state.

**Key points**
- Saving, flushing, and committing are different operations with different failure points.
- A context can outlive a transaction; detachment follows the context boundary, not the commit alone.
- `merge` returns a managed instance; rollback does not restore Java fields.

## Putting It All Together

A production checkout has more to do than take a copy: it must request payment. Calling the provider from inside the stock transaction holds any acquired connection and locks while the provider responds. Calling the provider after commit avoids holding those resources, but a crash between commit and the call can lose the payment request.

A **transactional outbox** is a table of pending work written in the same database transaction as the business change. Reserve stock and insert an order plus its payment request together. A worker delivers the committed request afterward. Give the provider a stable **idempotency key**, a value that identifies the same intended payment on retries, so repeated delivery does not mean repeated charges.

```mermaid
flowchart LR
    A["Checkout reserves stock and inserts order"] --> B["Same transaction inserts payment request"]
    B --> C{"Database outcome"}
    C -->|"Rollback"| D["Neither order nor request survives"]
    C -->|"Commit"| E["Worker can claim committed request"]
    E --> F["Worker calls provider with stable key"]
    F --> G["Worker records success in a new transaction"]
```

1. `Checkout reserves stock and inserts order` using a concurrency-safe stock operation. `Same transaction inserts payment request` records the intent to charge alongside the business changes.
2. At `Database outcome`, `Rollback` leaves neither the order nor the request, and also undoes the stock reservation. `Commit` makes all three visible together.
3. `Worker can claim committed request` in a short transaction. `Worker calls provider with stable key` outside that transaction so the network call does not hold its locks.
4. `Worker records success in a new transaction`. If it crashes after the provider charges but before recording success, the claim must be recoverable and a retry must reuse the same key.

An `afterCommit` callback or `@TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)` can wake the worker promptly, but the callback itself is not durable. Let the worker find committed outbox rows even if it never receives the wake-up. If a callback itself needs to write to the database, give that write its own transaction; the original commit has already happened.

When debugging checkout, ask three questions in order: was the object managed when you changed it, did the SQL execute and commit, and what protected the stock rule from another checkout? Those questions separate a missing flush, an unexpected rollback, and a lost update even when all three look like “checkout returned the wrong stock.”

**Key points**
- Commit the stock reservation, order, and payment intent together; perform the network call afterward.
- Use a durable outbox for recovery and a stable idempotency key for delivery retries.
- Diagnose managed state, transaction outcome, and concurrency separately.
