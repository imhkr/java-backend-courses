# Command and State

At 09:00, a customer submits order `42`. At 09:01, they cancel it. At the same time, a warehouse worker clicks **Ship**. Both requests read the order before either writes. The customer gets a cancellation confirmation, the warehouse gets a shipping confirmation, and the last database write decides which status survives.

The first fix is to add an `if` statement to the shipping endpoint. Then support adds a cancellation tool, and the warehouse adds a background worker. Each entry point now has its own copy of the rules. Fixing one copy does nothing for the others, and even identical checks cannot stop two requests from reading the same old status.

The next version separates two questions. A request becomes a named, immutable value such as `CancelOrder(42)`, which says what someone wants to happen. The order itself decides whether that request is legal given its current status. That one decision applies whether the request came from a browser, a worker, or a support tool.

There is still a race to handle. The database now checks that the loaded row has not changed before saving it. One request commits; the other gets a conflict. If the losing request is evaluated again, it must use the newly committed status rather than repeat a decision made from the old one.

**Command represents a requested action as an object, while State puts lifecycle-dependent behavior in objects that represent the stages of an entity’s life.**

## Separate the Request from the Rules

A *command* names an action the caller wants to perform. It is not a report that the action happened. `CancelOrder(42)` can be accepted, rejected, or never executed. Its name stays the same in each case. The command in this lesson carries only an order ID; a *handler* is the code that takes the command and coordinates its execution. This is the data-plus-handler form of Command: the value describes the action without holding a database connection, a service, or a method reference.

A *state* is a stage that changes what an order can do. Here, `DRAFT` accepts submission or cancellation, `SUBMITTED` accepts shipment or cancellation, and `SHIPPED` and `CANCELLED` accept no actions. Moving from one state to another is a *transition*. The entity owns the transition: callers ask it to ship rather than assigning `SHIPPED` directly. In the State pattern, the entity delegates the decision to an object representing its current stage.

```mermaid
flowchart LR
    A["Warehouse request"] --> B["ShipOrder"]
    B --> C["OrderCommandHandler"]
    C --> D["PurchaseOrder"]
    D --> E["Current state"]
    E --> F["Allowed next state"]
    E --> G["Action rejected"]
```

1. **Warehouse request** expresses the operator’s intent to ship a particular order.
2. **ShipOrder** captures that intent and the order ID in a value that does not change after construction.
3. **OrderCommandHandler** loads the order and routes `ShipOrder` to the shipping operation. It does not decide which stages permit shipment.
4. **PurchaseOrder** asks **Current state** to decide whether shipment is legal.
5. **Current state** returns an **Allowed next state**, which `PurchaseOrder` assigns, or reports **Action rejected**, in which case the order stays unchanged.

The two patterns have different reasons to change. A second entry point for `ShipOrder` changes how a command reaches the handler, not what shipment means. A new `ON_HOLD` stage changes which actions are legal, not what information the warehouse sends. Keeping those axes separate also makes reviews easier: you can inspect the command to see what the caller supplies, and inspect the states to see what each stage permits.

You do not need either pattern merely because you have an endpoint and a status column. A direct service method is often the clearest route from one controller to one operation. A small transition table may be enough when every decision is just a pair of statuses. Use command objects when naming and passing the request helps; use State when grouping behavior by stage makes the rules easier to find and change.

**Key points**
- A command asks for a change; it does not announce that a change happened.
- A handler coordinates execution; the entity owns the transition rules.
- Use the patterns independently when only one solves a real problem.

## Implement an Order Lifecycle

Use `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver in a Boot application that scans `com.example.orders`. The lesson keeps HTTP out of the implementation so you can see the boundary clearly: an adapter constructs a command and calls the handler after checking that the caller is allowed to act on that order.

```mermaid
stateDiagram-v2
    [*] --> DRAFT: create order
    DRAFT --> SUBMITTED: submit
    DRAFT --> CANCELLED: cancel
    SUBMITTED --> SHIPPED: ship
    SUBMITTED --> CANCELLED: cancel
```

1. **create order** enters **DRAFT**, where the order exists but has not been sent for fulfillment.
2. **submit** moves **DRAFT** to **SUBMITTED**, where fulfillment can begin.
3. **cancel** moves **DRAFT** to **CANCELLED** if the customer abandons the order before submission.
4. **ship** moves **SUBMITTED** to **SHIPPED** if shipment wins.
5. **cancel** moves **SUBMITTED** to **CANCELLED** if cancellation wins. Neither **SHIPPED** nor **CANCELLED** has an outgoing transition. Any action without an arrow from its current stage is rejected.

The first block defines the requests. A `sealed` interface restricts which types can implement it. That allows Java to check that a `switch` handles every command type without a fallback branch. Records give each command an immutable `orderId` component. Save this block as `OrderCommand.java`.

```java
package com.example.orders;

public sealed interface OrderCommand
        permits OrderCommand.SubmitOrder,
                OrderCommand.ShipOrder,
                OrderCommand.CancelOrder {

    long orderId();

    record SubmitOrder(long orderId) implements OrderCommand {}

    record ShipOrder(long orderId) implements OrderCommand {}

    record CancelOrder(long orderId) implements OrderCommand {}
}
```

The entity uses enum constants as State objects. Each constant can override operations, so the allowed actions for a stage live together. The enum’s fallback implementations reject actions that a constant does not override. JPA stores the enum name as text, not the Java object or its numeric position. The `@Version` field is a revision number managed by the persistence provider, not another lifecycle state. Save this as `PurchaseOrder.java`.

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {

    @Id
    private Long id;

    @Version
    @Column(nullable = false)
    private Long version;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private Stage stage;

    protected PurchaseOrder() {}

    public PurchaseOrder(long id) {
        this.id = id;
        this.stage = Stage.DRAFT;
    }

    public Stage stage() {
        return stage;
    }

    public void submit() {
        stage = stage.submit();
    }

    public void ship() {
        stage = stage.ship();
    }

    public void cancel() {
        stage = stage.cancel();
    }

    public enum Stage {
        DRAFT {
            @Override
            Stage submit() {
                return SUBMITTED;
            }

            @Override
            Stage cancel() {
                return CANCELLED;
            }
        },
        SUBMITTED {
            @Override
            Stage ship() {
                return SHIPPED;
            }

            @Override
            Stage cancel() {
                return CANCELLED;
            }
        },
        SHIPPED,
        CANCELLED;

        Stage submit() {
            throw rejected("submit");
        }

        Stage ship() {
            throw rejected("ship");
        }

        Stage cancel() {
            throw rejected("cancel");
        }

        private TransitionRejected rejected(String action) {
            return new TransitionRejected(action, this);
        }
    }

    public static final class TransitionRejected extends RuntimeException {
        public TransitionRejected(String action, Stage stage) {
            super("Cannot " + action + " an order in " + stage);
        }
    }
}
```

If `DRAFT.ship()` throws, the right-hand side of `stage = stage.ship()` never produces a value, so the assignment never happens. Removing an override removes permission for that action. Adding a constant with no overrides makes it terminal. The state objects hold no order-specific mutable data: `DRAFT` is a shared enum constant, while each order has its own `stage` field.

The repository declares the entity and identifier types. Spring Data supplies its implementation. Save this as `OrderRepository.java`.

```java
package com.example.orders;

import org.springframework.data.jpa.repository.JpaRepository;

public interface OrderRepository extends JpaRepository<PurchaseOrder, Long> {}
```

The handler provides the transaction boundary. A *transaction* groups database work into a unit that commits or rolls back. This transaction covers both the load and the change. `findById` returns a *managed entity*: its current persistence context tracks it and can write changes without a separate `save` call. Save this as `OrderCommandHandler.java`.

```java
package com.example.orders;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderCommandHandler {

    private final OrderRepository orders;

    public OrderCommandHandler(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional
    public PurchaseOrder.Stage handle(OrderCommand command) {
        PurchaseOrder order = orders.findById(command.orderId())
                .orElseThrow(() -> new MissingOrder(command.orderId()));

        switch (command) {
            case OrderCommand.SubmitOrder submit -> order.submit();
            case OrderCommand.ShipOrder ship -> order.ship();
            case OrderCommand.CancelOrder cancel -> order.cancel();
        }

        return order.stage();
    }

    public static final class MissingOrder extends RuntimeException {
        public MissingOrder(long orderId) {
            super("Order " + orderId + " does not exist");
        }
    }
}
```

For a local exercise, point the application at a PostgreSQL database named `orders` with the `purchase_order` table shown below. With `ddl-auto: validate`, Hibernate checks the schema rather than creating it. In a deployed application, run the table definition through your normal database migration process.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: ${ORDERS_DB_USER}
    password: ${ORDERS_DB_PASSWORD}
  jpa:
    hibernate:
      ddl-auto: validate
```

```sql
CREATE TABLE purchase_order (
    id bigint PRIMARY KEY,
    version bigint NOT NULL,
    stage varchar(32) NOT NULL,
    CONSTRAINT purchase_order_stage CHECK (
        stage IN ('DRAFT', 'SUBMITTED', 'SHIPPED', 'CANCELLED')
    )
);

INSERT INTO purchase_order (id, version, stage)
VALUES (42, 0, 'SUBMITTED');
```

The check constraint rejects an unknown stage name. It cannot tell whether `DRAFT` was changed directly to `SHIPPED`; it only checks the resulting value. Treat stage names as stored data when you rename them. Changing the Java enum alone can leave rows that Hibernate can no longer read.

**Key points**
- The sealed command hierarchy lets the compiler check dispatch coverage.
- State objects express allowed transitions; the database stores the stage name.
- Update a managed entity inside the transaction that loaded it.

## Under the Hood

Consider an adapter calling `handler.handle(new OrderCommand.ShipOrder(42))` with no existing transaction. With Boot’s JPA and transaction setup active, Spring wraps the handler bean in a *proxy*, an object that intercepts calls before passing them to the target. During bean creation, Spring builds the repository proxy and applies transaction advice to the handler. *Advice* is code that runs around the target call; Spring uses the transaction metadata from `@Transactional` to determine when to apply it. None of this loads order `42` at startup.

At runtime the adapter constructs a plain Java record. Constructing it does not call Spring or query PostgreSQL. The annotated method call crosses the proxy boundary, which is where transaction handling begins.

```mermaid
sequenceDiagram
    participant A as Caller
    participant P as Tx proxy
    participant T as JpaTransactionManager
    participant H as Handler
    participant O as Order
    participant S as SUBMITTED state
    participant J as Hibernate
    participant D as PostgreSQL
    A->>P: handle ShipOrder 42
    P->>T: Obtain transaction
    T->>J: Begin JPA transaction
    J-->>T: Transaction begun
    T-->>P: Return transaction status
    P->>H: Invoke handle
    H->>D: Load row via repository
    D-->>H: SUBMITTED and version 0
    H->>O: ship()
    O->>S: ship()
    S-->>O: Return SHIPPED
    O->>O: Assign stage = SHIPPED
    O-->>H: Return from ship()
    H->>O: stage()
    O-->>H: Return SHIPPED
    H-->>P: Return SHIPPED
    P->>T: Commit transaction
    T->>J: EntityTransaction.commit()
    J->>D: Execute versioned UPDATE during flush
    D-->>J: One row updated
    J->>D: Commit via JDBC
    D-->>J: Commit confirmed
    J-->>T: Commit completed
    T-->>P: Commit completed
    P-->>A: Return SHIPPED
```

1. **Caller** passes `ShipOrder(42)` to **Tx proxy**. The command holds the ID; the proxy handles the transaction.
2. **Tx proxy** begins a transaction and invokes **Handler**. The load and write can now share one transaction.
3. **Handler** reaches **PostgreSQL** through the repository and Hibernate. **PostgreSQL** returns the row with stage `SUBMITTED` and version `0`.
4. **Handler** calls `ship` on **Order**. **Order** dispatches to `SUBMITTED`, which returns `SHIPPED`. **Order** assigns that value, and **Handler** reads the new stage.
5. **Handler** returns `SHIPPED` to **Tx proxy**. It is a candidate result: the write has not yet succeeded.
6. **Tx proxy** triggers the commit path. Hibernate flushes the versioned update to **PostgreSQL**, which reports that one row matched.
7. **Tx proxy** completes the commit through the transaction manager. **PostgreSQL** confirms it; only then does **Tx proxy** return `SHIPPED` to **Caller**.

### From annotation to row update

`TransactionInterceptor` delegates to Spring’s transaction support, which uses `JpaTransactionManager` for this setup. For the top-level call shown here, the manager starts a JPA transaction and binds the transaction’s `EntityManager` to the calling thread. The *persistence context* is the set of managed objects associated with that entity manager. The handler and repository run on the same thread; creating a command does not schedule work on a worker. If you start work on another thread, do not assume the original thread’s transaction follows it.

The repository call reaches `SimpleJpaRepository.findById`, which uses `EntityManager.find`. Hibernate’s persistence context tracks managed entities by identity, so a second lookup of the same order in that context can reuse the managed instance. In the sequence, this is the first load. Hibernate reads the row, maps its text `SUBMITTED` to the corresponding enum constant, and tracks the loaded state and version for writing changes.

Java handles the next two decisions. The pattern `switch` selects the `ShipOrder` branch from the command’s type. `PurchaseOrder.ship()` then makes a virtual method call on the current enum constant. The implementation for `SUBMITTED` returns `SHIPPED`. That call is not a database operation. The enum object does not change; the order field changes to reference a different constant.

On commit, Hibernate synchronizes in-memory changes with the database. This step is called a *flush*. Hibernate detects the changed field and issues an update that matches both the ID and the version it loaded. The SQL below shows the shape of the update with values substituted; Hibernate normally sends bind parameters.

```sql
UPDATE purchase_order
SET stage = 'SHIPPED', version = 1
WHERE id = 42 AND version = 0;
```

The version predicate turns a stale decision into a detectable failure. If cancellation commits first, version `0` no longer matches. Hibernate expects one updated row, sees zero, and reports an *optimistic locking* failure: the writer proceeded without reserving the row at read time, then checked that it was still writing the revision it read. In that case the transaction does not commit the shipment, and the caller receives an exception rather than `SHIPPED`.

The timing depends on who owns the transaction. If the handler joins an existing transaction, returning from `handle` does not prove that the outer transaction committed. An explicit flush can surface some failures sooner, but it does not make the result durable. The outermost transaction boundary decides whether the change commits.

### See It Yourself

Enable these loggers in a local profile. SQL logs show when the row is read and written; the bind logger lets you distinguish the old version in the predicate from the new version in the update. Keep bind logging off in production unless you have checked what values it exposes and how much output it generates.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Put a breakpoint in `PurchaseOrder.ship()` and run `ShipOrder(42)` against the seeded row. Step over the assignment: the Java stage is now `SHIPPED`, but the update has not yet occurred in this handler. Continue past the transaction boundary, then query from a separate database session. To reproduce contention, pause two calls on separate threads after both have loaded the order, then allow one transaction to commit before the other continues.

```sql
SELECT id, stage, version
FROM purchase_order
WHERE id = 42;
```

**Key points**
- Crossing the Spring proxy starts or joins the transaction; constructing a command does neither.
- The enum call changes Java state; Hibernate writes the managed change at flush.
- The version predicate detects stale writes, and commit determines durability.

## Design for Races and Retries

A rule can be correct in Java and still fail as a system. Shipping and cancellation both pass their state checks when they read `SUBMITTED`. The version check decides which write succeeds. This is why you keep both mechanisms: State answers whether a transition is allowed from the stage you read; optimistic locking answers whether that stage was read from a revision you can still update.

```mermaid
flowchart TD
    A["Ship and cancel read version 0"] --> B["Cancel commits version 1"]
    B --> C["Ship update matches zero rows"]
    C --> D["Return conflict"]
    C --> E["Re-evaluate in a new transaction"]
    E --> F["CANCELLED rejects ship"]
```

1. **Ship and cancel read version 0** means both requests applied valid rules to the same snapshot of order `42`.
2. **Cancel commits version 1** makes `CANCELLED` the durable outcome and advances the revision.
3. **Ship update matches zero rows** because the stale shipment still expects version `0`. The failed attempt must roll back.
4. **Return conflict** gives a synchronous caller an honest result. For an HTTP adapter, `409 Conflict` can tell the client to reload and decide what to do next.
5. **Re-evaluate in a new transaction** is an alternative for work that your application has decided may be retried. Load the order again and apply the command to what you read now.
6. **CANCELLED rejects ship** means the retry did not turn into an unconditional overwrite. The new state decides the result.

### Do not bypass the entity

The following SQL is the wrong way to implement an operator’s **Ship** button. It can change a cancelled order to shipped. It also leaves the version unchanged, so another writer holding that version cannot detect this update through its version predicate.

```sql
UPDATE purchase_order
SET stage = 'SHIPPED' -- Bypasses the transition and version checks.
WHERE id = 42;
```

The right path for that button is a call to the injected handler. Do not create the handler with `new` in the adapter: that would call a plain object, not the Spring proxy. This thin entry point can be invoked after the caller has been authorized.

```java
package com.example.orders;

import org.springframework.stereotype.Component;

@Component
public class WarehouseActions {

    private final OrderCommandHandler commands;

    public WarehouseActions(OrderCommandHandler commands) {
        this.commands = commands;
    }

    public PurchaseOrder.Stage markShipped(long orderId) {
        return commands.handle(new OrderCommand.ShipOrder(orderId)); // Cross the proxy.
    }
}
```

### Decide what a repeated request means

Retries for contention and duplicate delivery are not the same problem. In a contention retry, you know the first attempt failed to commit. In a duplicate delivery, the first attempt may already have committed but the caller never saw the response. For this lesson, a second `ShipOrder(42)` against `SHIPPED` is rejected. That is explicit behavior, not a guarantee that callers can repeat requests and get the original response.

If the client needs that guarantee, give each logical request an *idempotency key*: a caller-supplied identifier reused on retries of the same action. Store it with the request identity and its outcome in the same transaction as the order change. Enforce uniqueness in the database, and do not return a stored result for the same key if the new payload describes a different action. The example does not implement that protocol, so its handler does not claim duplicate-safe responses.

Optimistic locking works well when conflicts are occasional. Under a burst of writes to one order, attempts can spend time loading rows, waiting on database connections or row locks, and then failing to update. Each retry adds work to the same hot path. Bound automatic retries, and do not retry an illegal transition as if it were a transient database failure. If a small set of orders routinely attracts concurrent writers, consider routing their writes through a single worker per order key instead of making every caller compete. That trades conflict retries for queue latency and requires you to manage worker failures and backlog.

**Key points**
- A version check prevents stale writes; it does not replace transition rules.
- Re-evaluate a retry from a fresh read, not a stale managed entity.
- Duplicate-safe responses require a request identity and a durable recorded outcome.

## What Command and State Is NOT

The class diagram separates the two jobs and shows what is not wired into the example. A solid relationship marks a reference; a dashed one marks a use.

```mermaid
classDiagram
    class OrderCommand
    class OrderCommandHandler
    class PurchaseOrder
    class Stage
    OrderCommandHandler ..> OrderCommand : accepts
    OrderCommandHandler ..> PurchaseOrder : invokes
    PurchaseOrder --> Stage : holds current stage
```

1. **OrderCommandHandler** accepts **OrderCommand** as input. There is no queue or worker in that relationship; this is a synchronous method call.
2. **OrderCommandHandler** invokes **PurchaseOrder**. A command does not contain a matching inverse operation or a command history.
3. **PurchaseOrder** holds its current **Stage**. `Stage` decides transitions within one order; it does not track work running elsewhere.

### Not a Queue

An object does not make a request asynchronous. The example passes a record directly to a Spring bean and waits on the same thread. A queue changes the contract: acceptance can mean only that the request has been recorded for later processing, not that the order shipped. Use a queue when you need that separation. Then decide how the worker reports rejection, how it handles repeated delivery, and whether commands for the same order must be processed in order.

### Not Automatic Undo

Rolling back an uncommitted `ShipOrder` leaves the database unchanged. It does not undo a shipment after commit, and it cannot recall a parcel already collected by a carrier. If the business permits a reversal, model it as a new action with its own rules, such as requesting a return. Do not attach an `undo()` method that assigns the previous stage while ignoring what happened outside the database.

### Not a Workflow Engine

The enum answers what one order can do now. It does not wake up tomorrow to cancel an unpaid order or remember that a carrier has not responded. Those requirements introduce scheduled work or a durable process that records progress across transactions. Keep the state rules on the order even if you add such a process: a timer can request cancellation, but it should not be able to bypass the rules for a shipped order.

**Key points**
- A command object implies neither asynchronous execution nor durable delivery.
- A rollback is not an undo of an action that has already committed.
- State organizes local behavior; it does not schedule or coordinate long-running work.

## Putting It All Together

Test the two decisions separately. A plain Java test can verify which transitions are legal without starting Spring. A database test must verify that two legal decisions made from the same revision cannot both commit. If you run only the first test, a missing `@Version` can slip through. If you run only the second, it is harder to tell whether a failure comes from the lifecycle rules or the persistence behavior.

```mermaid
flowchart TD
    A["Submit order 42"] --> B["SUBMITTED at version 1"]
    B --> C["Cancel and ship race"]
    C --> D["Cancel commits CANCELLED"]
    D --> E["Ship reports conflict"]
    E --> F["Fresh ship sees CANCELLED"]
    F --> G["Transition rejected"]
```

1. **Submit order 42** starts from a newly persisted `DRAFT` at version `0` and requests submission.
2. **SUBMITTED at version 1** is the committed result of that request.
3. **Cancel and ship race** means separate transactions each load that revision before either writes.
4. **Cancel commits CANCELLED** depicts one controlled ordering: cancellation updates the row to version `2`.
5. **Ship reports conflict** because the shipment still expects version `1`. The race itself does not guarantee that cancellation wins; the test arranges this outcome.
6. **Fresh ship sees CANCELLED** after a new transaction reloads the row instead of retaining a reference from the failed attempt.
7. **Transition rejected** confirms that a new decision against `CANCELLED` fails for a business reason, not for another stale write.

These JUnit tests cover the in-memory behavior. The second test checks both the exception and the unchanged stage, which catches an implementation that mutates first and rejects second. Save this as `PurchaseOrderTest.java` in the test sources.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class PurchaseOrderTest {

    @Test
    void submittedOrderCanShip() {
        PurchaseOrder order = new PurchaseOrder(42);
        order.submit();

        order.ship();

        assertEquals(PurchaseOrder.Stage.SHIPPED, order.stage());
    }

    @Test
    void cancelledOrderCannotShip() {
        PurchaseOrder order = new PurchaseOrder(42);
        order.submit();
        order.cancel();

        assertThrows(PurchaseOrder.TransitionRejected.class, order::ship);

        assertEquals(PurchaseOrder.Stage.CANCELLED, order.stage());
    }
}
```

For the database test, use PostgreSQL and two independent transactions. Coordinate the two loads with an explicit test barrier rather than sleeps: both writers must have read before you let either commit. Let cancellation finish first, then release the shipment attempt and check that it fails. Read the row in a third transaction and verify `CANCELLED` at version `2`. A separate test that calls the Spring-managed handler can check that the caller sees success only after a top-level transaction commits.

The useful boundary is simple: the command names what the caller wants, the state says whether the order permits it, and the database says whether the decision was made on a revision that can still be changed. When an order does not ship, those boundaries let you distinguish a prohibited action from a lost race without inspecting every entry point in the application.

**Key points**
- Test transition rules without Spring and write conflicts against the database.
- Use explicit coordination to make concurrency tests repeatable.
- Keep the command, the state decision, and the committed outcome distinct.
