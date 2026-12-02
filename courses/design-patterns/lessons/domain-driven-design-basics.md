# Domain-Driven Design Basics

On Monday, a warehouse ships a parcel that support had already promised to cancel. Both actions returned success. The cancellation endpoint checked that the parcel had not shipped; the shipping endpoint checked that it had not been cancelled. Both checks were correct when they ran. Neither stopped the other request from writing a conflicting decision.

The team starts by replacing status strings with an enum. That prevents spelling mistakes, but the decision still lives in two places. Worse, the two endpoints disagree on what “shipped” means: support means the customer has a tracking number, while the warehouse means the carrier has taken custody.

The next change starts with a conversation, not a class. The warehouse and support teams agree that, for fulfillment, a tracking number is not a handoff. Cancellation is allowed before the recorded handoff. After handoff, the customer needs a return, not a cancellation.

The code now has one place to decide which state changes are legal. The database also checks that the state used to make a decision is still current at the time of the write. If two requests make incompatible decisions from the same starting state, only one can commit.

**Domain-driven design (DDD) is an approach to building software around an explicit model of the business, using agreed terms within clear boundaries and putting business decisions in the code that owns them.**

## Start With the Business Decision

A *domain* is the part of the business you are trying to understand and support. Here it is order fulfillment: preparing goods and handing them to a carrier. A *model* is a deliberately incomplete representation of that work. It needs to distinguish a label from a handoff because that distinction changes the cancellation decision. It does not need to represent the printer that produced the label.

A *ubiquitous language* is the vocabulary that domain experts and developers use consistently within a model. Make it precise enough to test. “An order can be cancelled after its label is printed but before the carrier takes custody” is useful. “Don't cancel shipped orders” leaves the most important word open to interpretation. Carry the precise term into method names, tests, and operational messages: `recordCarrierHandoff`, not `updateStatus`.

A *bounded context* is the boundary inside which those terms and rules have one agreed meaning. In Sales, an order represents a commercial agreement. In Fulfillment, it tracks the work needed to deliver goods. They can share an order reference without sharing a Java class or a status enum. A Sales order can be confirmed while its Fulfillment order is still awaiting handoff. Neither view is wrong.

```mermaid
flowchart LR
    A["Sales: confirmed order"] --> B["Order reference"]
    B -->|"Links to"| C["Fulfillment: awaiting handoff (none recorded)"]
    C -->|"Cancel"| D["Fulfillment: cancelled"]
    C -->|"Record carrier handoff"| E["Fulfillment: handoff recorded"]
```

1. **Sales: confirmed order** means the commercial agreement exists. It says nothing about carrier custody.
2. The **Order reference** lets Fulfillment identify which sale it is fulfilling without importing Sales' model.
3. **Fulfillment: awaiting handoff (none recorded)** means the order is still active and no handoff has been recorded. It does not prove that the parcel is still at the warehouse. Printing a label does not change that state.
4. **Fulfillment: cancelled** is one allowed outcome from awaiting handoff. No handoff may be recorded from that state.
5. **Fulfillment: handoff recorded** is the other allowed outcome. Cancellation is no longer available; a return is a separate process.

The boundary is semantic first. You can give Sales and Fulfillment separate packages in one application and still keep their models distinct. You can also deploy them separately and fail to establish a boundary if both mutate the same order row. Ask who owns each decision before asking where to deploy it.

Write down what the model considers evidence. In this lesson, recording handoff means an authorized caller has evidence that the carrier took custody. The example models the recording of that fact; it does not verify a carrier scan. This distinction matters because no Java method or database transaction can undo a parcel physically leaving the warehouse.

**Key points**
- Start with a decision people disagree about, then make the terms measurable.
- A bounded context owns the meaning of its model, not necessarily its own deployment.
- Share a reference across contexts without making them share a lifecycle.

## Model the Order Around Its Rules

An *entity* is an object whose identity persists as its attributes change. A `FulfillmentOrder` is the same order before and after cancellation because its ID is the same. A *value object* is defined by its value rather than a separate identity. A `FulfillmentOrderId` wraps a UUID so that code expecting an order ID cannot accidentally accept another kind of identifier just because both use UUIDs.

An *invariant* is a condition that must remain true after a successful change. Here, cancellation and carrier handoff are mutually exclusive outcomes. An *aggregate* is a consistency boundary for domain state, and its *root* is the entity through which callers make changes that preserve the aggregate's invariants. This aggregate contains just one entity. That is enough: you don't need child objects to justify a boundary around a decision.

```mermaid
flowchart TD
    A["Awaiting handoff"] -->|"Cancel"| B["Cancelled"]
    A -->|"Record carrier handoff"| C["Handed to carrier"]
    B -->|"Cancel or record handoff"| D["Transition refused"]
    C -->|"Cancel or record handoff"| D
```

1. **Awaiting handoff** is the starting state. The root accepts either business action from here.
2. **Cancel** moves the order to **Cancelled**. The action does not accept an arbitrary replacement state.
3. **Record carrier handoff** moves it to **Handed to carrier**. It uses the same starting condition as cancellation.
4. From **Cancelled**, either of these actions leads to **Transition refused**. The existing state is unchanged.
5. From **Handed to carrier**, either action also leads to **Transition refused**. Here a repeated action is explicitly invalid; recognizing a duplicate request as an earlier success is a separate policy.

Here is the value object. The compact record constructor rejects invalid input at creation, so the aggregate does not need to recheck it.

```java
package com.example.fulfillment;

import java.util.Objects;
import java.util.UUID;

public record FulfillmentOrderId(UUID value) {

    public FulfillmentOrderId {
        Objects.requireNonNull(value, "Fulfillment order ID is required");
    }
}
```

The root exposes actions rather than a `setState` method. This example maps the domain entity directly with Jakarta Persistence, the standard API Hibernate implements. The annotations describe storage; they do not make the business decision. Use a separate persistence model if the table layout starts forcing compromises in the business model. For a single row and three states, the second representation would add mapping with little benefit.

```java
package com.example.fulfillment;

import java.util.Objects;
import java.util.UUID;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

@Entity
@Table(name = "fulfillment_order")
public class FulfillmentOrder {

    public enum Status {
        AWAITING_HANDOFF,
        CANCELLED,
        HANDED_TO_CARRIER
    }

    @Id
    private UUID id;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private Status status;

    @Version
    private long version; // Reject a write based on a stale order.

    protected FulfillmentOrder() {
    }

    public FulfillmentOrder(FulfillmentOrderId id) {
        this.id = Objects.requireNonNull(id, "Order ID is required").value();
        this.status = Status.AWAITING_HANDOFF;
    }

    public FulfillmentOrderId id() {
        return new FulfillmentOrderId(id);
    }

    public Status status() {
        return status;
    }

    public void cancel() {
        requireAwaitingHandoff("cancel");
        status = Status.CANCELLED;
    }

    public void recordCarrierHandoff() {
        requireAwaitingHandoff("record carrier handoff");
        status = Status.HANDED_TO_CARRIER;
    }

    private void requireAwaitingHandoff(String action) {
        if (status != Status.AWAITING_HANDOFF) {
            throw new IllegalStateException(
                    "Cannot " + action + " for order " + id + " in " + status);
        }
    }
}
```

The entity uses field access because `@Id` is on a field. Hibernate can restore the fields of an existing order without a public status setter and without pretending to perform a new handoff. The public constructor creates a new order; the protected no-argument constructor gives the persistence provider a way to instantiate an existing one. Persisting status by name means the database contains `AWAITING_HANDOFF`, not the enum's position. If you rename a constant, migrate existing rows as part of that change.

A *repository* provides access to stored aggregates. Expose the operations that callers need. Spring Data JPA can implement `findById` from its standard repository implementation even though the interface does not expose the entire set of CRUD operations. The repository takes a UUID because that is the mapped identifier type; the application service unwraps the typed ID at this boundary.

```java
package com.example.fulfillment;

import java.util.Optional;
import java.util.UUID;

import org.springframework.data.repository.Repository;

public interface FulfillmentOrderRepository
        extends Repository<FulfillmentOrder, UUID> {

    Optional<FulfillmentOrder> findById(UUID id);
}
```

An *application service* coordinates a use case. It finds the order, invokes the domain action, and sets the transaction boundary. A *transaction* groups database work so that its changes commit together or are rolled back. The service does not repeat `AWAITING_HANDOFF` checks. A warehouse job calling this service gets the same rule as a support endpoint calling it.

```java
package com.example.fulfillment;

import java.util.NoSuchElementException;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class FulfillmentCommands {

    private final FulfillmentOrderRepository orders;

    public FulfillmentCommands(FulfillmentOrderRepository orders) {
        this.orders = orders;
    }

    @Transactional
    public void cancel(FulfillmentOrderId id) {
        requireOrder(id).cancel();
    }

    @Transactional
    public void recordCarrierHandoff(FulfillmentOrderId id) {
        requireOrder(id).recordCarrierHandoff();
    }

    private FulfillmentOrder requireOrder(FulfillmentOrderId id) {
        return orders.findById(id.value())
                .orElseThrow(() -> new NoSuchElementException("Unknown order " + id));
    }
}
```

There is no `save` after the action. The order was loaded inside the transaction and is still *managed*: Hibernate tracks it and can write changes when the transaction ends. That is not a claim that any call to `order.cancel()` writes to the database. An order created in a unit test has no persistence provider tracking it. The next section follows the difference.

**Key points**
- Put the transition on the aggregate root; let the application service coordinate the use case.
- Give new orders a valid starting state and expose no arbitrary state setter.
- Keep identity, state, and version separate: they answer different questions.

## Under the Hood

Consider a servlet request that invokes `FulfillmentCommands.cancel(id)` on an injected Spring bean. The caller does not already have a transaction, and this example uses one PostgreSQL database, with Hibernate as the Jakarta Persistence provider. The sequence is synchronous: a request thread executes the Java calls and waits for database responses. Spring does not start a background worker to do the write.

```mermaid
sequenceDiagram
    participant R as Request handler
    participant P as Tx proxy
    participant T as JpaTransactionManager
    participant S as Commands
    participant O as FulfillmentOrder
    participant H as Hibernate
    participant D as Postgres
    R->>P: cancel(id)
    P->>T: Get transaction (REQUIRED)
    T->>H: EntityTransaction.begin()
    H-->>T: Begin returns
    T-->>P: Transaction ready
    P->>S: Invoke cancel
    S->>H: Find order by ID via repository
    H->>D: Select row
    D-->>H: Mapped columns, including status and version
    H-->>S: Managed order via repository
    S->>O: cancel()
    O-->>S: Return
    S-->>P: Method returns
    P->>T: Commit transaction
    T->>H: EntityTransaction.commit()
    H->>D: Update with version check
    D-->>H: One row changed
    H->>D: Commit
    D-->>H: Commit acknowledged
    H-->>T: Commit complete
    T-->>P: Commit returns
    P-->>R: Call returns
```

1. **Request handler** calls `cancel` on **Tx proxy**, the Spring object that wraps the application service.
2. The interceptor on **Tx proxy** asks **JpaTransactionManager** for a transaction. Because there is no existing transaction to join, the manager begins one through the JPA transaction API implemented by **Hibernate**.
3. Once the transaction is ready, **Tx proxy** invokes `cancel` on **Commands**, the actual service.
4. **Commands** asks its repository to find the order by ID. The repository delegates the entity lookup to **Hibernate**; the diagram groups those calls to keep the persistence path readable.
5. On this database-load path, **Hibernate** asks **Postgres** for the row; **Postgres** returns the state and version, among the mapped columns.
6. **Hibernate** tracks the loaded order and returns it via the repository. **Commands** calls `cancel()` on the **FulfillmentOrder** instance, which changes the Java field only if the transition is legal.
7. **Commands** returns to **Tx proxy**. The transaction has not yet committed.
8. The interceptor on **Tx proxy** asks **JpaTransactionManager** to commit. The manager calls the JPA commit API; during the flush, **Hibernate** sends **Postgres** an update conditioned on the original version. **Postgres** reports one changed row on this successful path.
9. **Hibernate** commits the database transaction and returns to **JpaTransactionManager**. After the manager returns to **Tx proxy**, the call returns successfully to **Request handler**.

### What Spring Builds at Startup

Spring registers `FulfillmentCommands` as a bean. With transaction management enabled, Spring detects `@Transactional` and wraps the bean in a proxy. A *proxy* is an object that intercepts calls before forwarding them to the actual service. `TransactionInterceptor` performs that interception and passes the transaction metadata to the transaction manager, which applies the propagation policy to decide whether to start or join a transaction. Nothing about creating the proxy opens a database transaction for a future request.

Spring Data creates a separate proxy for `FulfillmentOrderRepository`. Its standard JPA implementation, `SimpleJpaRepository`, supplies `findById` and delegates the lookup to `EntityManager.find`. The `EntityManager` is the Jakarta Persistence interface for accessing and tracking entities. Hibernate builds mapping metadata for `FulfillmentOrder` when the `EntityManagerFactory` starts. That metadata describes the identifier, columns, enum representation, and version field; it does not contain the rows for individual orders.

### What Hibernate Tracks During the Call

At invocation time, `JpaTransactionManager` opens or obtains an `EntityManager` and binds it to the current thread for the transaction. The repository uses that transaction's `EntityManager`. Its *persistence context* is the collection of managed objects and their tracking data. For a loaded order, Hibernate tracks the Java instance by entity type and identifier, together with the information needed to recognize changes and check its version. A second lookup of the same order in that context can return the same instance without another select.

The call to `cancel()` is ordinary Java. It does not call JDBC. In this path, Hibernate performs a *flush* as part of committing: a flush synchronizes pending changes to the database. Hibernate's *dirty checking* identifies the change to the managed entity and prepares the update. A flush can also occur earlier, for example before certain queries, so code should not take the absence of an explicit `save` as proof that SQL cannot yet have run. Flushing sends writes; committing makes them final.

Here's the shape of the update, with concrete values substituted. This is illustrative SQL, not a promise about the exact column order or parameter formatting in the log.

```sql
UPDATE fulfillment_order
SET status = 'CANCELLED', version = 8
WHERE id = '7a93a37e-72be-4d00-8fb6-98f57b404084'
  AND version = 7; -- Only write the version the command evaluated.
```

Now put cancellation and handoff on two request threads. Each has its own persistence context and may read a different Java instance representing the same row, both at version `7`. Both local checks can pass. If cancellation writes and commits first, the handoff update cannot match version `7`. If it reaches the row while the first update is still uncommitted, it may wait for that transaction. Under PostgreSQL's `READ COMMITTED` isolation, after the winner commits, the waiting update rechecks its condition and no longer matches.

Hibernate treats the zero-row update as a stale write. This is *optimistic locking*: transactions are allowed to make decisions concurrently, but a write based on stale data is rejected. The losing transaction rolls back. If the service joined a transaction started by its caller instead of starting its own, the outer boundary owns the commit, and the failure may surface there. Either way, catching only around `order.cancel()` cannot catch a conflict that occurs later at flush or commit.

### See It Yourself

Use this `application.yml` logging configuration locally. It shows transaction activity, SQL, and the values Hibernate binds to placeholders. Do not leave bind logging enabled by default in production; values can be sensitive and the log volume rises with request volume.

```yaml
logging:
  level:
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Set a breakpoint inside `FulfillmentOrder.cancel()`. In one request, confirm the select precedes the breakpoint and the update follows it. To observe the conflict, pause only the cancel request's thread after it has loaded the order, let a separate handoff request complete, then resume cancellation. Observe the version in both attempted updates and the rollback of cancellation. Do this against disposable data: the handoff request in this experiment really commits.

**Key points**
- Spring builds proxies and Hibernate builds mappings at startup; the request gets its persistence context at run time.
- The aggregate decides whether the transition is legal; the version check decides whether the state used for that decision is still current.
- Returning from the target method is not the same as committing the transaction.

## Design for Contention and Failure

Consider a shortcut a team might introduce when it wants a one-statement update. *Bulk JPQL* is a persistence query that updates rows directly rather than changing managed entities one at a time. It can be useful for maintenance work, but the following command neither calls the root nor advances or checks its version. It can overwrite a recorded handoff, and a managed instance already loaded in the same persistence context does not automatically pick up the new state.

```java
package com.example.fulfillment;

import jakarta.persistence.EntityManager;

import org.springframework.transaction.annotation.Transactional;

public class BulkCancellationShortcut {

    private final EntityManager entityManager;

    public BulkCancellationShortcut(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public int cancel(FulfillmentOrderId id) {
        return entityManager.createQuery("""
                update FulfillmentOrder orderRow
                set orderRow.status = :status
                where orderRow.id = :id
                """) // Bypasses the transition and version check.
                .setParameter("status", FulfillmentOrder.Status.CANCELLED)
                .setParameter("id", id.value())
                .executeUpdate();
    }
}
```

The right write path is `FulfillmentCommands.cancel`: load, decide through the root, and commit with a version check. A conditional SQL update can also be a deliberate design for a simple transition. If you take that route, the predicate must express the transition rule, the write must maintain the version if versioned writers coexist, and the caller must interpret the affected-row count. Do not implement a second, weaker cancellation path just because it is faster to write.

```mermaid
flowchart TD
    A["Cancellation request"] --> B["Load order and evaluate rule"]
    B -->|"Not awaiting handoff"| C["Reject business action"]
    B -->|"Awaiting handoff"| D["Write with original version"]
    D -->|"One row changed"| E["Commit cancellation"]
    D -->|"No row changed"| F["Roll back and report conflict"]
```

1. **Cancellation request** starts an attempt to make one business decision.
2. **Load order and evaluate rule** reads the current state and version, then calls the aggregate rather than accepting a requested status.
3. **Not awaiting handoff** goes to **Reject business action**. The rule rejects the action before an update is attempted.
4. **Awaiting handoff** goes to **Write with original version**. A valid in-memory decision now needs to survive the database check.
5. **One row changed** leads to **Commit cancellation** on the successful path. Treat the cancellation as final only after commit succeeds.
6. **No row changed** leads to **Roll back and report conflict**. Another write or deletion made this attempt stale; the caller must not receive a success response for it.

Those two rejection paths deserve separate diagnostics. A refused business action means the rule did its job on the state read. A stale write means the rule was evaluated on a snapshot that lost a race. If you choose to retry the latter, start a new transaction, reload the order, and evaluate the action again. Keep retries bounded. After handoff wins, the correct result on retry is a refusal, not a cancellation that eventually succeeds. Don't retry a rejected business decision or a physical action merely because a transaction failed.

Under load, watch where users contend, not just how often they contend. A wave of requests for different order IDs need not fight over one version. A wave of requests for the same order ID can wait on the same row, consume database connections, then fail and retry together. Keep this transaction short: don't call a carrier API while holding a database write open. Optimistic locking prevents a lost update; it does not eliminate lock waits or make external work part of the commit.

There is also a gap between commit and telling someone the result. If the service must publish an event reliably, an *outbox* is a table of messages to send: write an outbox row in the same transaction as the state change, then let a separate publisher send committed entries. A publisher can send twice if it crashes after sending but before recording success. Give the event a stable ID so the consumer can recognize a repeat. The outbox solves the database-to-message gap, not the physical handoff problem.

The physical race needs a business protocol. If a worker can pass a parcel to a carrier without first coordinating with the fulfillment system, the database can accept cancellation even though custody has changed. When that cannot happen safely, add a workflow state such as *handoff in progress*: claim the work before the irreversible action, block cancellation while the claim is active, and send uncertain outcomes to reconciliation instead of automatically reopening cancellation. That extra state costs operational work; add it because the real process needs it, not because the model looks more complete with another enum constant.

**Key points**
- All write paths must preserve the rule and participate in the same concurrency policy.
- Retry stale writes only from fresh state, and keep slow external calls out of the transaction.
- A database commit cannot reverse a physical action or guarantee that a message gets delivered.

## What Domain-Driven Design Is NOT

```mermaid
flowchart TD
    A["Start with the decision"] --> B["Complex rule with an owner"]
    A --> C["Simple data maintenance"]
    B --> D["Model the rule explicitly"]
    C --> E["Use a direct data operation"]
    D --> F["Choose deployment separately"]
    E --> F
```

1. **Start with the decision** means asking what must be true after a write and who can say why.
2. **Complex rule with an owner** describes work such as deciding which fulfillment actions remain allowed after custody changes.
3. **Simple data maintenance** is work such as correcting the display name of a warehouse printer, assuming the change has no coupled rule.
4. **Model the rule explicitly** puts the shared business language and behavior in the part of the code that owns the decision.
5. **Use a direct data operation** avoids adding a behavioral model where ordinary data validation and persistence are sufficient.
6. **Choose deployment separately** applies to both branches. Model complexity and deployment boundaries answer different questions.

### Not a Class for Every Noun

A term deserves a Java type when the type gives you something useful: distinct identity, validated quantities, or behavior you can name and test. `FulfillmentOrderId` protects against mixing identifiers, and `FulfillmentOrder` owns a transition. The label printer could stay a configuration value if this model never reasons about individual printers. More types do not make unexplained business rules easier to understand.

### Not a Requirement to Split Into Services

Sales and Fulfillment can be separate contexts in a single Spring Boot application. Separate ownership of the decision does not require a network call. Splitting the deployment introduces partial failure: Sales can commit while Fulfillment is unavailable, and a retry may arrive twice. Introduce that cost for a reason such as independent release or operational isolation, not to prove the contexts are distinct.

### Not a Model for Every Screen

A support list needs order references and current statuses; it does not need objects that can cancel or record handoff. A *projection* is a read shape containing just the values a consumer needs. For this list, PostgreSQL can produce the projection directly. The query does not mutate the aggregate, and its result does not authorize a later cancellation: the write path must still apply the rule to current state.

```sql
SELECT id, status
FROM fulfillment_order
WHERE status = 'AWAITING_HANDOFF'
ORDER BY id
LIMIT 50; -- Display a page without loading writable entities.
```

**Key points**
- Model valuable differences, not every noun in a requirements document.
- A bounded context can live in a single deployment alongside other contexts.
- Reads can use a purpose-built shape; decisions still belong on the write path.

## Putting It All Together

Start testing with the agreement that stopped the support and warehouse teams from talking past each other: a handed-off order cannot be cancelled, and a cancelled order cannot be handed off. These tests need no Spring context or database. They show that the language of the rule matches the language of the code, and that rejection does not mutate the order.

```java
package com.example.fulfillment;

import java.util.UUID;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class FulfillmentOrderTest {

    @Test
    void cannotCancelAfterCarrierHandoff() {
        var order = new FulfillmentOrder(new FulfillmentOrderId(UUID.randomUUID()));
        order.recordCarrierHandoff();

        assertThrows(IllegalStateException.class, order::cancel);
        assertEquals(FulfillmentOrder.Status.HANDED_TO_CARRIER, order.status());
    }

    @Test
    void cannotRecordHandoffAfterCancellation() {
        var order = new FulfillmentOrder(new FulfillmentOrderId(UUID.randomUUID()));
        order.cancel();

        assertThrows(IllegalStateException.class, order::recordCarrierHandoff);
        assertEquals(FulfillmentOrder.Status.CANCELLED, order.status());
    }
}
```

Next test the promise those tests cannot make: two requests reading the same valid starting state cannot both commit. Use PostgreSQL and two independent transactions, with a synchronization point after both have read the same version. Let the first commit before the second flushes. Assert that the second fails, then read from a fresh transaction and verify that the winner's state remains. Putting both calls in one test transaction would share state and miss the race this design is meant to handle.

```mermaid
flowchart LR
    A["Warehouse and support agreement"] --> B["Aggregate unit tests"]
    A --> C["Two transactions on Postgres"]
    B --> D["Rule rejects invalid transitions"]
    C --> E["Stale write rejected"]
    D --> F["Cancellation contract"]
    E --> F
```

1. **Warehouse and support agreement** supplies the rule: cancellation ends when carrier custody begins.
2. **Aggregate unit tests** check the allowed state changes without needing persistence.
3. **Two transactions on Postgres** exercise the case where both callers saw a valid starting state.
4. **Rule rejects invalid transitions** proves the aggregate refuses an action that does not fit the state it sees.
5. **Stale write rejected** proves the database write cannot overwrite a newer decision that the aggregate did not see.
6. The **Cancellation contract** needs both guarantees. A state check alone misses concurrent changes; a version check alone could preserve an update that never should have been attempted.

Use this order of work on your own system. Pick one disputed decision, agree on the terms and evidence, and write the transition in the vocabulary the people doing the work use. Then identify what the object can guarantee, what needs a database concurrency check, and what requires coordination with the outside world. For this order, the useful design is not the presence of a repository or an enum. It's that you can point to exactly where each guarantee starts and ends.

**Key points**
- Test the business rule without infrastructure and the concurrency guarantee with the actual database.
- Keep the same terms in discussions, methods, and tests so disagreements surface early.
- Begin with one valuable decision; add modeling detail only when it changes what the system must do.
