# Observer

A warehouse API reserves the last unit of a product. The reservation succeeds, but the request takes two seconds because the service also sends a notification and updates a dashboard. When the notification provider goes down, customers see errors even though their stock may already be reserved.

The next requirement is to count reservations by warehouse. The obvious change is another call inside `reserve`. Now the code that decides whether stock is available also decides who hears about the reservation, in what order, and what happens if one of them fails.

Instead, the reservation service can publish a `StockReserved` event: an immutable record of something that happened. A dashboard and a counter can each subscribe to that event. The service still owns the stock decision, but adding a subscriber no longer requires editing it.

That change removes named dependencies from the service. It does not make delivery fast, reliable, or independent of the request. If both subscribers run on the request thread, their work still adds to request latency. If the event is only in memory, a restart can erase it.

**Observer is a behavioral pattern in which a publisher reports a change through a notification contract, and registered observers receive that notification without the publisher naming them individually.**

## Where to Draw the Boundary

The publisher is the code that reports a change. An observer, also called a listener, is code registered to react. Together they depend on a notification contract: what the event contains, when it is published, and what delivery guarantees come with it. The publisher need not know which observers are registered, but every observer still depends on that contract.

Start with one question: does the reservation need the answer from this code before it can succeed? Checking available stock is part of the decision. Incrementing an operational counter is a reaction. Publishing `StockReserved` so that a listener can decide whether the customer qualifies would hide a required business step behind optional registration. Call that step directly.

```mermaid
flowchart TD
    A["Reservation request"] --> B["Stock decision"]
    B -->|"Not enough stock"| C["Reservation rejected"]
    B -->|"Reservation recorded"| D["StockReserved"]
    D --> E["Reservation counter"]
    D --> F["Dashboard listener"]
```
1. **Reservation request** enters **Stock decision**, which checks and changes the stock the service owns.
2. If there is not enough stock, **Stock decision** ends at **Reservation rejected**. There is no successful reservation to report.
3. If the reservation is recorded, **Stock decision** produces **StockReserved**, a description of the accepted change.
4. **StockReserved** goes to **Reservation counter**, which counts the change without making the stock decision.
5. **StockReserved** also goes to **Dashboard listener**, which can react to the same change. The diagram does not promise parallel delivery or a particular order.

Use a fact in the past tense for the event name. `StockReserved` says what happened; `UpdateDashboard` tells a particular recipient what to do. An event should carry the values that describe the change at publication time. If a listener needs to know that nine units remained immediately after this reservation, give it nine. If it needs the latest balance when it runs, have it query for that explicitly. Those are different questions under concurrent traffic.

The counter in this lesson is deliberately process-local: it counts successful reservations observed by one running Java process. It resets on restart and is not a business record. That limited requirement gives us room to study delivery without pretending that an in-memory listener is an audit trail.

**Key points**
- Keep decisions on the direct call path; publish facts for independent reactions.
- Define what the event means and when it becomes true.
- Removing named recipients does not remove delivery costs or failure modes.

## Implement the Contract

A small Java implementation makes the mechanics visible. A subscription is the association between an event source and a callback, a function the source calls when it has a notification. It needs an owner and an end: if a long-lived source retains a callback after its owner is finished, the objects captured by that callback can stay in memory too.

Start with the values a listener will see. A Java record gives those values named accessors, and these particular components are all immutable. A mutable list or entity inside a record would not become immutable just because the outer type is a record.

```java
package com.example.observer;

import java.util.Objects;
import java.util.UUID;

public record StockReserved(
        UUID reservationId, String sku, int quantity, int remaining) {

    public StockReserved {
        Objects.requireNonNull(reservationId, "reservationId");
        Objects.requireNonNull(sku, "sku");
        if (sku.isBlank() || quantity <= 0 || remaining < 0) {
            throw new IllegalArgumentException("Invalid reservation event");
        }
    }
}
```

Here is an explicit source. Each call to `subscribe` creates a distinct registration, so two subscriptions using the same callback can be closed independently. `Subscription` implements `AutoCloseable`, which lets the caller tie registration to a Java scope with try-with-resources.

```java
package com.example.observer;

import java.util.Objects;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;

public final class StockNotifications {

    private final CopyOnWriteArrayList<Registration> registrations =
            new CopyOnWriteArrayList<>();

    public Subscription subscribe(Consumer<StockReserved> listener) {
        var registration = new Registration(
                Objects.requireNonNull(listener, "listener"));
        registrations.add(registration);
        return () -> registrations.remove(registration);
    }

    public void publish(StockReserved event) {
        Objects.requireNonNull(event, "event");
        for (Registration registration : registrations) {
            registration.listener.accept(event); // Runs on the publisher's thread.
        }
    }

    private static final class Registration {
        private final Consumer<StockReserved> listener;

        private Registration(Consumer<StockReserved> listener) {
            this.listener = listener;
        }
    }

    @FunctionalInterface
    public interface Subscription extends AutoCloseable {
        @Override
        void close();
    }
}
```

`CopyOnWriteArrayList` gives each traversal a snapshot: the iterator sees the array that existed when traversal began. Adding or removing a registration copies the backing array. That makes sense when there are few listeners, registration changes are rare, and publications are common. Closing a subscription removes it from future snapshots; it does not cancel a callback already selected by an in-progress traversal. The list protects the registrations, not the listener's own mutable state.

```mermaid
sequenceDiagram
    participant Demo
    participant Source
    participant Counter
    Demo->>Source: Subscribe Counter
    Source-->>Demo: Return Subscription
    Demo->>Source: Publish StockReserved
    Source->>Counter: Accept event
    Counter-->>Source: Return
    Source-->>Demo: Return
    Demo->>Subscription: Close subscription
    Note over Subscription,Source: Remove this registration from the source's list
```
1. **Demo** asks **Source** to subscribe **Counter**, passing the callback to register.
2. **Source** stores the registration and returns a **Subscription** to **Demo** so the caller can remove exactly that registration.
3. **Demo** publishes **StockReserved** to **Source**, which begins traversing its current snapshot.
4. **Source** calls **Counter** with the event on the same thread.
5. **Counter** increments its count and returns to **Source**.
6. **Source** returns to **Demo** after traversal completes.
7. **Demo** closes **Subscription**, which removes the registration from **Source** for future traversals.

```java
package com.example.observer;

import java.util.UUID;
import java.util.concurrent.atomic.LongAdder;

public final class ObserverDemo {

    public static void main(String[] args) {
        var source = new StockNotifications();
        var counter = new LongAdder();
        var event = new StockReserved(UUID.randomUUID(), "HAND-SCANNER", 1, 9);

        try (var subscription = source.subscribe(ignored -> counter.increment())) {
            source.publish(event);
            System.out.println(counter.sum());
        }

        source.publish(event);
        System.out.println(counter.sum());
    }
}
```

The program prints `1` twice. The first publication invokes the counter before `publish` returns. The second finds no registration. If a callback throws, this implementation stops the loop and propagates the exception. That is a policy, not a requirement of Observer. Choose it deliberately: a later callback might never run, even though an earlier one already changed state.

One process can also have several Java threads call `publish` at the same time. Each call gets its own traversal, so the same listener can execute concurrently. `LongAdder` is suitable for a concurrent operational count; its `sum()` is not an atomic snapshot while other threads are incrementing it. The single-threaded demo, in contrast, prints an exact count.

**Key points**
- A registration connects a callback to a source; give it a clear lifetime.
- Snapshot iteration makes traversal safe during registration changes, not cancellation immediate.
- Synchronous callbacks can still run concurrently when multiple callers publish.

## Under the Hood

In a Spring application you can let the application context maintain registrations. This example assumes annotation-driven transaction management is enabled, for example with `@EnableTransactionManagement` or applicable Spring Boot auto-configuration. In the default proxy mode, call `reserve` through the transactional proxy for `ReservationService`; self-invocation bypasses that advice. A transaction groups database work into a unit that either commits or rolls back. The example assumes one configured `DataSource` and a Spring transaction manager for it, with `JdbcTemplate` using that same `DataSource`.

The database row for `HAND-SCANNER` begins with ten units. The update checks availability and subtracts in one SQL statement rather than reading the count into Java and writing back a computed value. PostgreSQL's `RETURNING` clause returns the balance set by that update. At PostgreSQL's default Read Committed isolation level, two guarded updates cannot both spend the last unit. If the second update encounters the first transaction's row lock, it waits and, if the first transaction commits, rechecks the condition against the updated row. If the second update starts after that commit, it sees the new balance without waiting.

```sql
CREATE TABLE warehouse_stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

CREATE TABLE stock_reservation (
    reservation_id uuid PRIMARY KEY,
    sku text NOT NULL REFERENCES warehouse_stock (sku),
    quantity integer NOT NULL CHECK (quantity > 0)
);

INSERT INTO warehouse_stock (sku, available)
VALUES ('HAND-SCANNER', 10);
```

```java
package com.example.observer;

import java.util.List;
import java.util.Objects;
import java.util.UUID;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReservationService {

    private final JdbcTemplate jdbc;
    private final ApplicationEventPublisher events;

    public ReservationService(JdbcTemplate jdbc, ApplicationEventPublisher events) {
        this.jdbc = jdbc;
        this.events = events;
    }

    @Transactional
    public UUID reserve(String sku, int quantity) {
        Objects.requireNonNull(sku, "sku");
        if (sku.isBlank() || quantity <= 0) {
            throw new IllegalArgumentException("SKU and positive quantity required");
        }

        List<Integer> balances = jdbc.query("""
                UPDATE warehouse_stock
                   SET available = available - ?
                 WHERE sku = ? AND available >= ?
                RETURNING available
                """, (result, rowNumber) -> result.getInt("available"),
                quantity, sku, quantity);

        if (balances.isEmpty()) {
            throw new IllegalStateException("Requested stock unavailable: " + sku);
        }

        UUID reservationId = UUID.randomUUID();
        jdbc.update("""
                INSERT INTO stock_reservation (reservation_id, sku, quantity)
                VALUES (?, ?, ?)
                """, reservationId, sku, quantity);
        events.publishEvent(new StockReserved(
                reservationId, sku, quantity, balances.getFirst()));
        return reservationId;
    }
}
```

Use a transaction-bound listener if the counter must reflect commits, not attempts. The annotation's `AFTER_COMMIT` phase means the method is invoked after the transaction has committed. An active transaction is required by default; if the event is published without one, this listener is not called.

```java
package com.example.observer;

import java.util.concurrent.atomic.LongAdder;

import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

@Component
public class CommittedReservationCounter {

    private final LongAdder reservations = new LongAdder();

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void count(StockReserved event) {
        reservations.increment(); // Count only after a successful commit.
    }

    public long total() {
        return reservations.sum();
    }
}
```

### What Spring builds at startup

The application context initializes an application event multicaster, the object that matches a published event to listeners and sends it to each match. With no custom bean named `applicationEventMulticaster`, `AbstractApplicationContext` uses `SimpleApplicationEventMulticaster`. The default configuration does not hand ordinary events to a worker thread.

`EventListenerMethodProcessor` runs after regular singleton creation and inspects bean types for event listener methods. It recognizes `@TransactionalEventListener` through its relationship to `@EventListener`. `TransactionalEventListenerFactory` creates a `TransactionalApplicationListenerMethodAdapter` for the method. An adapter is an object that exposes an interface the dispatch machinery already understands. Here it holds the target bean name and method information, the supported event type, and the transaction phase. Spring registers the adapter with the context. It does not discover all annotated methods again on every publication.

### What happens on one request

The diagram starts inside `reserve`, after the two SQL statements succeed. It shows the transaction machinery twice: first when it records work to do at completion, then when it runs that work. The transaction commit itself happens between those interactions.

```mermaid
sequenceDiagram
    participant Service
    participant Context
    participant Multi
    participant Adapter
    participant Tx
    participant Sync as TransactionSynchronization
    participant Counter as CommittedReservationCounter
    Service->>Context: Publish StockReserved
    Context->>Multi: Multicast payload event
    Multi->>Adapter: Deliver matching event
    Adapter->>Tx: Register synchronization holding the event
    Adapter-->>Multi: Return
    Multi-->>Context: Return
    Context-->>Service: Return from publishEvent
    Note over Service,Tx: Service body returns, commit at the owning transaction boundary
    Tx->>Sync: afterCompletion(STATUS_COMMITTED)
    Sync->>Adapter: processEvent with the stored event
    Adapter->>Context: Resolve counter bean
    Context-->>Adapter: Return counter bean
    Adapter->>Counter: Invoke count with the StockReserved payload
```
1. **Service** publishes **StockReserved** through the injected `ApplicationEventPublisher`, after writing the stock change and the reservation row.
2. **Context** wraps the plain record in a `PayloadApplicationEvent` and gives **Multi**, the multicaster, the event and its type information.
3. **Multi** selects matching listeners and delivers the event to **Adapter**. This first delivery is not yet a call to the counter.
4. **Adapter** registers a completion callback with **Tx**, the transaction synchronization machinery. The publication call then returns through **Multi** and **Context** to **Service**.
5. After **Service** finishes its method body, **Tx** commits the database work if this invocation owns the transaction. If the service joined an outer transaction, completion waits for that outer boundary instead.
6. **Tx** notifies **Adapter** through the registered synchronization when the transaction completes successfully. The committed outcome matches `AFTER_COMMIT`; a rollback does not.
7. **Adapter** asks **Context** for the counter bean, then invokes its method with the original **StockReserved** payload. Only now does the counter increment.

`AbstractApplicationContext.publishEvent` performs the wrapping. The wrapper carries the payload's type, so the matcher can distinguish a `StockReserved` payload from another kind of application event. `AbstractApplicationEventMulticaster` keeps registered listeners and caches matching listener collections when the event and source types are cache-safe. Those collections hold listeners, not past events. A call to `publishEvent` does not append to a history that a late subscriber can read.

On the usual imperative JDBC path, `TransactionalApplicationListenerMethodAdapter.onApplicationEvent` causes a `TransactionSynchronization` to be registered through `TransactionSynchronizationManager`. A synchronization is a callback attached to transaction lifecycle phases. For this transaction model, the manager holds the active transaction's synchronizations in thread-local state. The adapter registers the event there rather than running the method immediately. The work stays on the transaction thread; moving the publication to an arbitrary worker would not carry that thread's transaction with it.

`TransactionInterceptor` surrounds the service invocation. When the service starts its own transaction and returns normally, the interceptor asks the transaction manager to commit. The transaction-bound listener's `AFTER_COMMIT` path is dispatched on `afterCompletion` with the committed status, not on `TransactionSynchronization.afterCommit`. By then the database decision is final, even though transaction resource cleanup may still be pending. The caller of the transactional proxy normally waits for this synchronous completion work before receiving the result.

### See It Yourself

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Run one reservation through the Spring-managed service with `HAND-SCANNER` stocked. Set breakpoints in `SimpleApplicationEventMulticaster.multicastEvent`, `TransactionalApplicationListenerMethodAdapter.onApplicationEvent`, and `CommittedReservationCounter.count`. Start at the service's `publishEvent` line if unrelated application events make the first breakpoint noisy. Watch the adapter run while the service body is still on the stack. At `count`, the service body has returned, and the stack is in transaction completion on the same thread.

To see the difference on failure, temporarily replace `return reservationId;` with `throw new IllegalStateException("Force rollback");`. Publication still reaches the adapter, but the counter breakpoint does not fire, and the stock decrement and reservation insert roll back. Restore the return statement before continuing.

**Key points**
- Spring discovers listener methods and registers adapters at startup.
- Publication matches an event type to listeners at run time; it does not retain history.
- A transaction-bound adapter registers work at publication and invokes the method at the requested phase.
- `AFTER_COMMIT` means after the database commits, not after the request returns.

## When Delivery Gets Expensive

A common mistake is to count a database change with a plain `@EventListener`. It ordinarily runs at the line that publishes the event. If the transaction fails at commit or an outer transaction rolls back later, the JVM counter cannot roll back with it.

```java
package com.example.observer;

import java.util.concurrent.atomic.LongAdder;

import org.springframework.context.event.EventListener;

public class PrematureReservationCounter {

    private final LongAdder reservations = new LongAdder();

    @EventListener // Wrong for committed totals: runs during publication by default.
    public void count(StockReserved event) {
        reservations.increment();
    }

    public long total() {
        return reservations.sum();
    }
}
```

This class is intentionally not a component. If registered as a Spring bean, it counts publication attempts; `CommittedReservationCounter` is the correct replacement for counting commits in the current process. A plain listener that throws a runtime exception can also stop default synchronous dispatch and mark the transaction for rollback if the failure escapes the transactional call. That does not undo a callback's earlier file write or remote request. With the `AFTER_COMMIT` listener, a failure cannot undo the commit at all. In the imperative synchronization path, Spring logs exceptions from `afterCompletion`; it does not retry the failed listener.

```mermaid
flowchart TD
    A["Commit outcome"] -->|"Rollback"| B["Skip commit listener"]
    A -->|"Commit"| C["Run commit listener"]
    C -->|"Slow callback"| D["Request still waits"]
    C -->|"Callback fails"| E["Commit remains"]
    C -->|"Callback returns"| F["Request can finish"]
```
1. **Commit outcome** determines whether the reservation is still a fact to report to a commit-bound observer.
2. A rollback leads to **Skip commit listener**, because the phase was not reached with a committed outcome.
3. A successful commit leads to **Run commit listener** on the transaction thread.
4. With a slow callback, **Request still waits**. The service proxy has not returned, even though the database work has committed.
5. If the callback fails, **Commit remains**. The failed reaction is not made durable or retried by this mechanism.
6. When the callback returns and remaining completion work is done, **Request can finish**.

Under load, a tiny increment and a network call are very different observers. With inline dispatch, one slow network call ties up the request thread; every caller publishing the same event can get stuck at that same listener. A plain listener running before commit can also prolong the time that the stock row is locked. Keep network calls and expensive reads off that path. Track listener failures and time spent in dispatch separately from the stock update so a slowdown is attributable to the right operation.

Moving work to a worker pool changes who waits, not how much work there is. If requests submit tasks faster than workers can finish them, an unbounded queue grows in memory. A bounded queue forces a decision when full: reject, block, or deliberately discard work that the product can afford to lose. Name that policy and measure queue depth, waiting time, and rejections. Do not assume that wrapping every listener in background execution preserves transaction context, ordering, or error reporting. In particular, a transaction-bound listener has to register its synchronization while the publishing transaction is active.

If a post-commit observer must write to the database, do not assume it can keep writing in the old transaction. The old work has already committed. Use a separate Spring-managed service with an explicitly new transaction when the observer's write is allowed to succeed or fail independently. If both writes must succeed together, put both on the original business path. A new transaction started after commit cannot restore atomicity.

Finally, design for concurrent publication. Even if a single dispatch has a defined listener order, two request threads can interleave deliveries. One callback might see a higher remaining balance after it has processed a lower one. Do not turn `remaining` into a dashboard's current balance by overwriting it on every arrival. Query the current balance, or use a projection, a stored view built from changes, with an explicit ordering rule such as a persisted version per SKU. The example's counter needs neither ordering nor a version because addition is order-independent.

**Key points**
- Plain listeners and commit-bound listeners observe different points in the transaction.
- A slow synchronous listener adds latency even after the database commits.
- A worker queue needs a capacity, an overload policy, and measurements.
- Per-event listener order says nothing about order across request threads.

## What Observer Is NOT

### Not a required business step

If a reservation must claim stock before returning success, call the code that claims it from the service. With a direct call you can see the dependency, handle its result, and cover it in the main use-case test. With a listener the step might disappear when a bean is excluded from a deployment, or run later than you expected. Use an event to report the result, not to ask subscribers to make it true.

### Not a durable message queue

A durable queue stores work so another process can recover it after failure. Neither the Java list nor Spring's default application event multicaster does that. There is a gap between the database commit and a post-commit listener completing. If the process stops in that gap, PostgreSQL still has the reservation, but a notification may never have left the process.

Use a transactional outbox if the requirement is to retain the intent to notify. An outbox is a database table of pending messages written in the same transaction as the business change. The SQL below illustrates the extra insert the service would perform before returning, not an insert made by the post-commit observer. The reservation ID identifies this notification because this example creates exactly one fulfillment notification per reservation.

```sql
CREATE TABLE reservation_outbox (
    reservation_id uuid PRIMARY KEY
        REFERENCES stock_reservation (reservation_id),
    recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO reservation_outbox (reservation_id)
VALUES ('14b45c77-99a4-4a22-877c-873435324452');
```

The insert assumes that the referenced reservation row already exists in the same transaction. A separate worker can read committed outbox rows, send the notification, and record what it has sent. The worker can still crash after sending and before recording success, so a later attempt can send again. If duplicate sends are unacceptable, use the reservation ID as an idempotency key: an identifier the recipient uses to treat repeat requests as the same logical operation.

### Not a pipeline with hidden stages

Several observers can react independently to the same event. They should not depend on mutations made by the previous observer. Otherwise registration order becomes an undocumented workflow, and moving one observer off-thread can change the result. When step two needs the output of step one, call them in a visible sequence and pass the result explicitly. You can still publish an event once the required sequence is done.

```mermaid
flowchart TD
    A["Delivery requirement"] -->|"Required result or ordered stages"| B["Explicit calls"]
    A -->|"Independent local reaction"| C["In-process observer"]
    A -->|"Must survive a restart"| D["Transactional outbox"]
```
1. **Delivery requirement** is the question you answer before choosing how to connect two pieces of code.
2. Choose **Explicit calls** when the operation needs a result or when a later step needs an earlier step's output.
3. Choose **In-process observer** for an independent reaction that can run within the application's delivery and lifetime limits.
4. Choose **Transactional outbox** when a committed change must leave a recoverable record of work still to do. The worker still needs a retry and duplicate-handling policy.

**Key points**
- Prefer explicit calls for required steps and ordered dependencies.
- In-memory publication is not durable and offers no replay.
- An outbox preserves intent to send; it does not guarantee exactly-once effects.

## Putting It All Together

Keep three responsibilities separate in the warehouse. `ReservationService` decides and records whether stock can be reserved. `StockReserved` describes the accepted change and carries the balance captured by the SQL update. `CommittedReservationCounter` consumes the event after commit. If a fulfillment request must survive a restart, record the outbox row alongside the reservation. That row is required work for the service, not another optional reaction.

```mermaid
flowchart TD
    A["Reserve stock"] --> B["Write stock and reservation"]
    B -->|"If durable delivery is required"| C["Write outbox row"]
    B -->|"If only local delivery is needed"| D["Publish StockReserved"]
    C --> D
    D --> E["Commit transaction"]
    E -->|"Commit succeeds"| F["Increment local counter"]
    E -->|"Commit succeeds and outbox row exists"| G["Worker reads committed row"]
```
1. **Reserve stock** starts the use case and enters **Write stock and reservation**, where the service applies the availability rule and records the reservation within one transaction.
2. If fulfillment must survive a restart, **Write stock and reservation** proceeds to **Write outbox row** within that same transaction.
3. If only local delivery is needed, **Write stock and reservation** goes directly to **Publish StockReserved**. The listener adapter registers completion work but does not increment the count yet.
4. If an outbox row was written, **Write outbox row** also proceeds to **Publish StockReserved**; the local counter is useful in either case.
5. After **Publish StockReserved**, the service returns from its method body and Spring reaches **Commit transaction** at the owning transaction boundary.
6. A successful **Commit transaction** triggers **Increment local counter** on the transaction thread. A rollback reaches neither post-commit outcome.
7. When an outbox row exists, a successful **Commit transaction** also makes it visible so **Worker reads committed row** can happen independently. There is no ordering promise between the worker and the counter.

Verify the boundaries separately. The small Java example can prove registration and removal without Spring. For the database path, use an integration test against PostgreSQL and call the actual Spring-managed service. In a test that is not wrapped in its own transaction, a successful call can complete its commit before you read `total()`. In a test wrapped in a transaction that rolls back, even a normal return from `reserve` does not prove a commit and should not increment the counter. To test rollback explicitly, call the service inside a transaction you roll back, then check the stock, reservation rows, and counter from outside it.

Keep one concurrency check for the stock rule. Seed one unit, issue two reservation calls from separate threads and transactions, and compare the final state with a baseline: one successful reservation, zero units available, and an increase of one in the counter. If the system also writes an outbox row, check for one committed row. This confirms that competing requests cannot both claim the last unit and that a rejected request does not become an event counted as success.

The useful test is not whether you can replace every call with a publication. It is whether you can add an independent reaction without editing the reservation decision, while still predicting what happens if that reaction is slow, fails, or never runs.

**Key points**
- Publish facts from the code that owns the state change.
- Test commit, rollback, and concurrent requests at the actual transaction boundary.
- Keep recoverable work in durable storage and local reactions small.
