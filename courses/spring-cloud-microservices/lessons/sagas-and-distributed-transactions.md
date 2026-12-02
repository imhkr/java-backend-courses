# Sagas and Distributed Transactions

At 10:04, a customer places order `8421` for the last pair of size-42 boots. The order service saves the order in its PostgreSQL database. The inventory service reserves the boots in a different database. Then the payment service declines the customer's card.

The order service can roll back its own uncommitted changes. It cannot roll back a reservation that inventory already committed. If the order service simply marks the order as cancelled, the boots stay unavailable and the next customer cannot buy them.

Now suppose payment approves the card, but its reply is delayed. From the order service's point of view, both a slow approval and a lost request look like silence. Treating silence as a decline can release the boots while the customer's money is still on hold.

In the revised design, the order starts as pending. The order service records what it is waiting for and what to do when a result arrives. After a confirmed decline, it asks inventory to release the boots and waits for confirmation before declaring the order cancelled.

**A saga coordinates a business operation across services as a series of transactions that commit independently, with explicit corrective actions for steps that have already committed.**

## Decide What Each Service Can Promise

A *local transaction* groups changes in one database so they commit together or not at all. A *distributed transaction* coordinates changes across multiple resources. Two-phase commit is one way to make multiple participating resources reach a single commit decision: first they prepare, then a coordinator tells them to commit or roll back. Every participant must support the protocol, and prepared resources can remain tied up while a decision is unavailable. An external card provider generally does not participate in your database's commit protocol.

A saga makes a different promise. Each service commits locally, so intermediate results can be visible before the business operation is complete. A *compensation* is a new transaction that corrects the business effect of an earlier commit. Releasing the boots makes them available again; it does not erase the fact that they were reserved. Other shoppers may already have seen them as unavailable.

An *orchestrator* records progress and chooses the next action. It sends a *command*, a request for a specific service to do work, and consumes a *result*, a report of what that service actually committed. In *choreography*, services instead react to one another's published facts without a single component choosing the entire path. For this checkout, use orchestration: the order service needs one durable answer to “What are we waiting for, and can we cancel yet?”

```mermaid
flowchart TD
    Pending["Pending order"] --> Reserve["Reserve stock"]
    Reserve -->|Unavailable| Cancelled["Cancelled"]
    Reserve -->|Reserved| Authorize["Authorize payment"]
    Authorize -->|Approved; hold assumed valid| Confirmed["Confirmed"]
    Authorize -->|Declined| Release["Release stock"]
    Release -->|Released| Cancelled
```
1. **Pending order** is the initial commitment to try checkout, not a promise that checkout succeeded. It leads to **Reserve stock**.
2. **Reserve stock** asks inventory to hold one pair of boots for order `8421`. **Unavailable** leads directly to **Cancelled** because no stock was held.
3. **Reserved** leads to **Authorize payment**. An authorization asks the card provider to hold funds; it is not the same as collecting them.
4. **Approved** leads to **Confirmed** in this example because stock remains held and the authorization is assumed to remain valid through confirmation. The code does not check authorization expiry. If the hold can expire or be voided before confirmation, the workflow must account for that rather than treat a delayed approval as proof of a live hold.
5. **Declined** leads to **Release stock** because the reservation was committed and will not disappear when payment fails.
6. **Released** leads to **Cancelled**. Cancellation now tells the customer something stronger than “a release request was sent.”

Choose the guarantees before writing the state transitions. Here, a reservation must not expire independently while the order is waiting for payment; if the business requires expiry, expiry becomes another result the design must handle. Likewise, confirmation means authorization, not shipment or settlement. Those distinctions determine which service has work left to do when a step fails.

If orders and inventory can share one service boundary and the business needs an immediate guarantee across both, a local transaction may be simpler. A saga is useful when the separate owners are justified and the business can tolerate a pending outcome.

**Key points**
- A saga coordinates local commits; it does not provide a cross-service rollback.
- Name the business conditions for every terminal outcome before implementing transitions.
- Use orchestration when owning the full decision path in one place helps recovery.

## Store the Decision Before Sending the Command

A *state machine* is a set of allowed transitions from a current state in response to an input. The order service stores one state-machine row per order. It also stores an *outbox*: a table of messages to publish after the transaction commits. When a transition needs another command, the order service writes the new state and the outbox row in the same local transaction, so the two writes commit together. A terminal transition has no next command.

Each command has a UUID, a stable identifier that travels with every delivery of that command. The active order row records the one command ID it is waiting for. A result must identify both the order and that command. This prevents an old result from being mistaken for the answer to a later step.

```mermaid
flowchart LR
    Input["Start or result"] --> Tx["Order database transaction"]
    Tx --> State["Saga row"]
    Tx -->|If another action is needed| Outbox["Outbox row"]
    Outbox -->|After commit| Relay["Publisher"]
    Relay --> Kafka["Kafka"]
```
1. **Start or result** is either a new checkout or an outcome reported by another service. It enters the **Order database transaction**.
2. The **Order database transaction** inserts or updates the **Saga row**, the record of what is pending or finished.
3. The same **Order database transaction** inserts an **Outbox row** if another action is needed. A terminal transition has no next command.
4. After commit, the **Publisher** reads the **Outbox row**. It does not need the original web request or consumer thread to still be alive.
5. The **Publisher** sends the durable command to **Kafka**, which retains it for the intended service to consume.

Run this migration in the order service's PostgreSQL database. The order ID doubles as the saga ID because this example permits one checkout per order. `expected_command_id` is null only when no command is outstanding. The order service gives its clients a stable order ID and reuses it on retries; a second start with that ID does not enqueue a second reservation.

```sql
CREATE TABLE order_saga (
    order_id bigint PRIMARY KEY,
    state text NOT NULL,
    expected_command_id uuid,
    CHECK (state IN (
        'WAITING_STOCK', 'WAITING_PAYMENT', 'WAITING_RELEASE',
        'CONFIRMED', 'CANCELLED'
    )),
    CHECK (
        (state IN ('CONFIRMED', 'CANCELLED'))
        = (expected_command_id IS NULL)
    )
);

CREATE TABLE order_outbox (
    command_id uuid PRIMARY KEY,
    order_id bigint NOT NULL REFERENCES order_saga(order_id),
    kind text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    published_at timestamptz
);

CREATE INDEX order_outbox_pending
    ON order_outbox (created_at, command_id)
    WHERE published_at IS NULL;
```

The next class is the order service's transaction boundary. Use `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver. The authorization command carries `orderId` in its envelope and `amountCents` and `currency` in its payload. It carries no raw card data. In a real integration, payment resolves a payment reference it is authorized to use. For this one-product checkout, the server fixes the item at one pair of boots and the price at 7900 USD cents.

```java
package com.example.checkout;

import java.util.Objects;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutSaga {
    public enum State {
        WAITING_STOCK, WAITING_PAYMENT, WAITING_RELEASE,
        CONFIRMED, CANCELLED
    }

    public enum Outcome {
        STOCK_RESERVED, STOCK_UNAVAILABLE,
        PAYMENT_APPROVED, PAYMENT_DECLINED, STOCK_RELEASED
    }

    public record Result(long orderId, UUID commandId, Outcome outcome) {}

    private record SagaRow(State state, UUID expectedCommandId) {}

    private final JdbcClient jdbc;

    public CheckoutSaga(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void start(long orderId) {
        UUID commandId = UUID.randomUUID();
        int inserted = jdbc.sql("""
                INSERT INTO order_saga (order_id, state, expected_command_id)
                VALUES (:orderId, 'WAITING_STOCK', :commandId)
                ON CONFLICT (order_id) DO NOTHING
                """)
                .param("orderId", orderId)
                .param("commandId", commandId)
                .update();

        if (inserted == 1) {
            enqueue(orderId, commandId, "RESERVE_STOCK",
                    """
                    {"sku":"BOOT-42","quantity":1}
                    """);
        }
    }

    @Transactional
    public void accept(Result result) {
        Objects.requireNonNull(result.commandId(), "commandId");
        SagaRow saga = jdbc.sql("""
                SELECT state, expected_command_id
                FROM order_saga
                WHERE order_id = :orderId
                FOR UPDATE
                """)
                .param("orderId", result.orderId())
                .query((row, index) -> new SagaRow(
                        State.valueOf(row.getString("state")),
                        row.getObject("expected_command_id", UUID.class)))
                .single();

        // A replay cannot move the saga past the command it already answered.
        if (!result.commandId().equals(saga.expectedCommandId())) {
            return;
        }

        long orderId = result.orderId();
        switch (result.outcome()) {
            case STOCK_RESERVED -> {
                requireState(saga, State.WAITING_STOCK);
                advance(orderId, State.WAITING_PAYMENT, "AUTHORIZE_PAYMENT",
                        """
                        {"amountCents":7900,"currency":"USD"}
                        """);
            }
            case STOCK_UNAVAILABLE -> {
                requireState(saga, State.WAITING_STOCK);
                finish(orderId, State.CANCELLED);
            }
            case PAYMENT_APPROVED -> {
                requireState(saga, State.WAITING_PAYMENT);
                finish(orderId, State.CONFIRMED);
            }
            case PAYMENT_DECLINED -> {
                requireState(saga, State.WAITING_PAYMENT);
                advance(orderId, State.WAITING_RELEASE, "RELEASE_STOCK", "{}");
            }
            case STOCK_RELEASED -> {
                requireState(saga, State.WAITING_RELEASE);
                finish(orderId, State.CANCELLED);
            }
        }
    }

    private void advance(long orderId, State nextState, String kind, String payload) {
        UUID commandId = UUID.randomUUID();
        jdbc.sql("""
                UPDATE order_saga
                SET state = :state, expected_command_id = :commandId
                WHERE order_id = :orderId
                """)
                .param("state", nextState.name())
                .param("commandId", commandId)
                .param("orderId", orderId)
                .update();
        // Both writes commit together, before any Kafka send.
        enqueue(orderId, commandId, kind, payload);
    }

    private void finish(long orderId, State state) {
        jdbc.sql("""
                UPDATE order_saga
                SET state = :state, expected_command_id = NULL
                WHERE order_id = :orderId
                """)
                .param("state", state.name())
                .param("orderId", orderId)
                .update();
    }

    private void enqueue(long orderId, UUID commandId, String kind, String payload) {
        jdbc.sql("""
                INSERT INTO order_outbox (command_id, order_id, kind, payload)
                VALUES (:commandId, :orderId, :kind, CAST(:payload AS jsonb))
                """)
                .param("commandId", commandId)
                .param("orderId", orderId)
                .param("kind", kind)
                .param("payload", payload)
                .update();
    }

    private static void requireState(SagaRow saga, State expected) {
        if (saga.state() != expected) {
            throw new IllegalStateException(
                    "Expected " + expected + " but was " + saga.state());
        }
    }
}
```

The listener and publisher are separate from this class. The publisher sends `commandId`, `orderId`, `kind`, and `payload`, and marks `published_at` only after Kafka acknowledges the send. It routes reservation and release commands to inventory and authorization commands to payment. The result listener calls the injected `CheckoutSaga` and treats the record as processed only after `accept` returns successfully. A result for a missing order is an investigation case. For an existing order, an outcome that contradicts the current step is an investigation case only if the command ID matches the outstanding command. A nonmatching command ID causes a no-op before the outcome is checked.

The command ID check protects the orchestrator, not the downstream action. Inventory must also make reservation and release *idempotent*: applying the same command again must not change the business result a second time. Store the command ID and its result in the same inventory transaction that changes stock. On a duplicate, preserve the original outcome and its durable publication path. Otherwise a duplicate reservation could consume two pairs even though the order service advanced just once.

**Key points**
- Commit the saga transition and its next outbox message together.
- Correlate results to the active command, not just to the order.
- Make each receiver safe to call again with the same command ID.

## Under the Hood

Follow `CheckoutSaga.accept(result)` when payment reports a decline. The calling code looks like an ordinary Java method call, but the object injected into the result listener is a Spring *proxy*: an object that intercepts the call to apply transaction behavior around the target method.

At startup, Spring's transaction infrastructure registers a `BeanFactoryTransactionAttributeSourceAdvisor` and a `TransactionInterceptor`. An advisor pairs the rule for selecting methods with the interceptor to run. Spring finds the `@Transactional` metadata and creates a class-based proxy for this service, which has no service interface. The proxy and the transaction rules are built or resolved by Spring; the database connection and transaction for this particular result do not exist yet. In the JDBC-only setup here, assume Boot configures a `JdbcTransactionManager` for the order service's data source.

```mermaid
sequenceDiagram
    participant L as Listener
    participant T as Tx proxy
    participant S as Saga
    participant D as Postgres
    participant R as Relay
    L->>T: accept decline
    Note over T: JDBC transaction manager obtains the connection, disables auto-commit if needed, and binds it
    T->>S: Invoke accept
    S->>D: Lock and read saga row
    S->>D: Update state and insert command
    S-->>T: Return
    T->>D: Commit via JDBC transaction manager
    Note over D: Commit becomes visible
    par Listener path
        D-->>T: Commit succeeds
        T-->>L: Return successfully
    and Independent relay path
        R->>D: Read committed outbox row
    end
```
1. **Listener** calls `accept` on **Tx proxy** on the consumer thread. It does not yet report this Kafka record as processed.
2. **Tx proxy** asks the transaction manager to start a JDBC transaction against **Postgres** before the target executes.
3. **Tx proxy** invokes **Saga** on that same thread. The interceptor did not dispatch the business code to another worker.
4. **Saga** locks and reads the order's row in **Postgres**. Checking the command ID after taking the lock prevents two deliveries from both deciding on the same old state.
5. **Saga** updates the row to `WAITING_RELEASE` and inserts `RELEASE_STOCK` in **Postgres**. Neither write is committed yet.
6. **Saga** returns to **Tx proxy**. A return from the target method is not proof that the commit succeeded.
7. **Tx proxy** asks the transaction manager to commit against **Postgres**. The state and command become visible together, and the row lock is released.
8. **Tx proxy** returns successfully to **Listener** only after the commit succeeds. The listener can now return normally, allowing the container to commit the offset past the record when its acknowledgment policy permits.
9. **Relay**, on a separate worker, reads the committed outbox row from **Postgres**. It may see that row as soon as the commit is visible; it does not depend on the listener returning or committing a Kafka offset.

At runtime, `TransactionInterceptor.invoke` delegates to `TransactionAspectSupport.invokeWithinTransaction`. The default propagation behavior is `REQUIRED`: join an existing transaction or start one. This listener calls the proxy without an existing database transaction. `JdbcTransactionManager` extends `DataSourceTransactionManager`, which obtains a JDBC `Connection` from the data source and disables auto-commit if needed. With PostgreSQL, do not expect a separate network round trip for `BEGIN` at the instant Spring sets up the connection; the driver can start the server transaction when work first runs.

The manager binds a `ConnectionHolder` to the listener's thread through `TransactionSynchronizationManager`. The thread-bound resource map is keyed by the data source. `JdbcClient` uses `NamedParameterJdbcTemplate` for the named parameters in this lesson; JDBC operations obtain the transaction's connection through `DataSourceUtils`. Thus the lock, update, and insert all run in the same database transaction without passing a connection through the Java signatures. Moving these operations to another thread does not move that binding.

The query filters by the primary key, so it can match at most one order row. PostgreSQL can use the primary-key index or choose another scan plan. `FOR UPDATE` locks the matching row until commit or rollback in this transaction. At `READ COMMITTED`, if a duplicate listener invocation waits for the first to commit, it can then read the new row version. Its command ID no longer matches, so it makes no changes. Without the lock, both invocations could read `WAITING_PAYMENT` and each enqueue a different release command. The lock is per order row, not a lock on all checkout traffic.

The transaction manager commits the JDBC connection on success, or rolls back on an unchecked exception under Spring's default rules. That includes `IllegalStateException` from a contradictory outcome. A checked exception does not trigger rollback by default. The transaction manager then cleans up the thread binding and releases the connection. If commit fails or the connection drops at commit time, the caller must not assume whether the database committed. A replay with the same identifiers is how the application handles that uncertainty.

A Kafka *offset* identifies a record's position within a partition, an ordered subdivision of a topic. The consumer group's committed offset records where it can resume. It is stored separately from the order transaction: if the order database commits but the process dies before the offset is committed, the group can receive the result again. There is another gap on the publishing side: if Kafka accepts a command but the relay dies before marking it published, the relay can send it again. The outbox closes the gap between recording a decision and recording the intent to publish, not the gap between publishing and marking it done.

### See It Yourself

Enable these logger categories in a local `application.yml`. The first shows the JDBC transaction manager's activity; the second shows statements executed through `JdbcTemplate`. Keep payloads and sensitive parameter values out of shared logs.

```yaml
logging:
  level:
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

With the authorization already sent and the order in `WAITING_PAYMENT`, pause the relay before delivering the valid decline twice with the same `commandId`. Then query PostgreSQL from another session. You should see `WAITING_RELEASE` and one `RELEASE_STOCK` row whose ID matches `expected_command_id`. For a closer look at the lock, use a fresh order in `WAITING_PAYMENT` and set a breakpoint in `advance` before its update. Deliver the first valid decline. While the application is paused, open a transaction in another PostgreSQL session and run the locking query with that order's ID in place of `:orderId`. The query waits for the application transaction to finish. Resume the application, then roll back the inspection transaction when done.

```sql
SELECT state, expected_command_id
FROM order_saga
WHERE order_id = 8421;

SELECT command_id, kind, published_at
FROM order_outbox
WHERE order_id = 8421
ORDER BY created_at, command_id;
```

**Key points**
- The Spring proxy surrounds the target invocation with the local JDBC transaction.
- The row lock makes checking and advancing an order one serialized decision.
- Database commit, Kafka publication, and Kafka offset commit are separate events.

## Design for the Failures You Cannot Roll Back

A *deadline* marks the end of the initial waiting window. Here it triggers a payment status check without ending the checkout. It is not proof of the remote outcome. If payment has not answered within 30 seconds, the orchestrator knows only that it has no answer within 30 seconds. It does not know whether the command is still in Kafka, whether payment is slow, or whether a provider approved the request and the response was lost.

*Reconciliation* means checking durable evidence at the service that owns the fact. For authorization, payment owns the provider reference and can query the provider using that reference if the provider supports it. When a provider supports an idempotency key, payment should reuse the same key for retries of that authorization. If the provider cannot give a reliable answer, keep the order pending and escalate; do not manufacture a terminal outcome.

```mermaid
flowchart TD
    Due["Payment deadline"] --> Check["Check payment outcome"]
    Check -->|Approved| Confirm["Confirm order"]
    Check -->|Definitively declined| Release["Request stock release"]
    Check -->|Still unresolved| Pending["Keep order pending"]
    Pending -->|Next check| Check
    Pending -->|Budget exhausted| Review["Operator review"]
```
1. **Payment deadline** triggers **Check payment outcome** because elapsed time says nothing about whether a card hold exists.
2. An **Approved** answer permits **Confirm order**, using the existing payment command ID to identify the result.
3. **Definitively declined** permits **Request stock release** because payment has established a terminal negative outcome for that authorization.
4. **Still unresolved** leads to **Keep order pending**. Inventory remains held while the facts disagree or are incomplete.
5. **Next check** returns to **Check payment outcome** after a delay, without creating a new authorization.
6. **Budget exhausted** leads to **Operator review**. The order stays pending while an operator uses the payment reference to investigate.

The wrong policy translates a timer directly into a decline. This is not merely early cancellation: an approval that arrives later has the old command ID, and the state machine will ignore it after moving on to release. The incorrect policy can therefore hide the evidence of a real hold.

```java
package com.example.checkout;

import java.util.UUID;

public final class IncorrectPaymentDeadline {
    private final CheckoutSaga saga;

    public IncorrectPaymentDeadline(CheckoutSaga saga) {
        this.saga = saga;
    }

    public void onDeadline(long orderId, UUID authorizationCommandId) {
        // Wrong: the timer supplies no evidence of a decline.
        saga.accept(new CheckoutSaga.Result(orderId, authorizationCommandId,
                CheckoutSaga.Outcome.PAYMENT_DECLINED));
    }
}
```

The corrected policy asks payment for its current answer and publishes no synthetic result when it is unknown. The `PaymentStatusLookup` interface is a port to the payment service, not an invitation for orders to query the payment database. Its adapter must check the given order and command and return `DECLINED` only when the authorization cannot later succeed. Call the lookup outside a database transaction. A lookup exception means the answer is still unknown; the caller should schedule another check or escalate.

```java
package com.example.checkout;

import java.util.UUID;

public final class PaymentDeadlineCheck {
    public enum Status {
        APPROVED, DECLINED, UNKNOWN
    }

    public interface PaymentStatusLookup {
        Status lookup(long orderId, UUID authorizationCommandId);
    }

    private final CheckoutSaga saga;
    private final PaymentStatusLookup payment;

    public PaymentDeadlineCheck(CheckoutSaga saga, PaymentStatusLookup payment) {
        this.saga = saga;
        this.payment = payment;
    }

    public boolean reconcile(long orderId, UUID authorizationCommandId) {
        Status status = payment.lookup(orderId, authorizationCommandId);
        CheckoutSaga.Outcome outcome = switch (status) {
            case APPROVED -> CheckoutSaga.Outcome.PAYMENT_APPROVED;
            case DECLINED -> CheckoutSaga.Outcome.PAYMENT_DECLINED;
            case UNKNOWN -> null;
        };
        if (outcome == null) {
            // No terminal evidence: leave the saga waiting.
            return false;
        }
        saga.accept(new CheckoutSaga.Result(orderId, authorizationCommandId, outcome));
        return true;
    }
}
```

A `true` return means lookup produced a terminal answer and handed it to the saga; it does not mean this invocation advanced the order. A real result could already have won the race. The state machine's command check and row lock give both paths the same transition rules.

Compensation has its own failures. Inventory might be unavailable for ten minutes after a decline. Keep `WAITING_RELEASE` durable, retry the same release command with increasing delays and a limit, and verify that the identified reservation is no longer held before accepting `STOCK_RELEASED`. Do not add stock blindly: release the reservation for this order once. If automatic recovery stops, keep the reason and the identifiers operators need to complete that same release safely.

Under load, the queue of unfinished work is often more useful than the HTTP error rate. Track the age of the oldest unpublished command, time spent in each waiting state, unresolved payment checks, and age of pending releases. Bound the number of concurrent lookups and relay sends so a recovery surge does not exhaust database connections or payment-provider capacity. Do not hold the saga row lock while making a network call. A slow provider would otherwise turn a short database decision into a long lock hold.

**Key points**
- A timeout is a missing answer, not a negative answer.
- A compensation is another action that can fail and must be recoverable.
- Measure the age of unfinished work, not just the rate of new failures.

## What Sagas Are NOT

A saga's guarantees stop at the boundaries the design actually controls. Every committed step can be observed locally, and every remote outcome must arrive as evidence. The order of business decisions comes from persisted state and matching results, not from a universal transaction or a universal message order.

```mermaid
flowchart TD
    Saga["Saga"] --> Local["Local commits"]
    Saga --> Repair["Explicit repairs"]
    Saga --> Rules["Guarded transitions"]
```
1. **Saga** uses **Local commits**: each service commits only within its own transactional boundary.
2. **Saga** uses **Explicit repairs**: a compensating action has its own request, result, and failure path.
3. **Saga** uses **Guarded transitions**: the current order state and command ID determine whether an incoming result can advance the operation.

### Not One Atomic Checkout

An *atomic* operation is one whose changes take effect together or not at all. While order `8421` is pending, stock can already be reserved even though checkout is not confirmed. The saga does not hide the reservation from other readers. Protect critical rules where they are enforced: inventory prevents overselling in its own transaction, while orders expose pending rather than presenting it as success.

### Not Exactly-Once Business Execution

Kafka preserves the order of records within a partition, not across all topics and services. Using the order ID as a message key helps place records for that order on the same partition within a topic; it does not prevent retries or order results across different topics. Nor can a Kafka transaction make a PostgreSQL update or a card authorization atomic with a Kafka write. A repeated delivery must still be safe at the service that owns the business effect.

### Not an Undo Button

Releasing stock restores availability. It cannot restore a sale you lost while the boots were held. Some effects, such as handing a package to a carrier, cannot be reversed on demand. Delay irreversible steps until the prerequisites are established. If you must act sooner, define the actual corrective work, such as a return, and state who owns it.

**Key points**
- Intermediate effects are visible and must be acceptable to the business.
- Broker guarantees do not replace service-level idempotency.
- Model what compensation really does, including effects it cannot reverse.

## Putting It All Together

Start checkout with a durable order ID and tell the customer it is pending. A status endpoint reads the persisted saga state. It can report “cancellation pending” for `WAITING_RELEASE` rather than claiming the order is already cancelled. The API does not need to keep a request thread open until inventory and payment finish.

Test the boundaries where a service can crash after making a durable change. A happy-path test proves the transitions are connected; a crash-and-replay test proves the order can recover without requiring the original process to remember what happened.

```mermaid
sequenceDiagram
    participant O as Orders
    participant R as Orders relay
    participant K as Kafka
    participant I as Inventory
    participant P as Payment
    O->>I: Reserve one pair via relay and Kafka
    I-->>O: Report stock reserved via Kafka
    O->>P: Authorize 7900 cents via relay and Kafka
    P-->>O: Report payment declined via Kafka
    O->>O: Commit WAITING_RELEASE and release outbox row
    R->>K: Publish release command
    K-->>R: Acknowledge send
    Note over R: Crash before setting published_at
    K->>I: Deliver release command
    I->>I: Commit release and result outbox row
    R->>K: Restart and publish the same release command ID
    K->>I: Deliver duplicate release command
    I->>I: Recognize duplicate without changing stock
    I-->>O: Deliver original stock released result via Kafka
    O->>O: Commit CANCELLED
```
1. **Orders** persists the pending checkout and sends **Inventory** a command to reserve one pair.
2. **Inventory** commits the hold and returns **Stock reserved**. The result carries the reservation command ID.
3. **Orders** accepts that result and commands **Payment** to authorize 7900 cents. It now waits for the authorization command ID.
4. **Payment** establishes a terminal decline and reports **Payment declined**. **Orders** moves to `WAITING_RELEASE`, not `CANCELLED`.
5. **Orders** sends **Inventory** the release command. In this test, **Inventory** commits the release before **Orders** sees its result.
6. **Orders** replays the same command through its relay, simulating a crash after Kafka accepted the command but before the relay marked it published. **Inventory** recognizes the command ID and does not add stock again.
7. **Inventory** reports **Stock released** through the durable result path. The result may be delayed or repeated, but it names the same release command.
8. **Orders** marks the order `CANCELLED` on the first matching result. A repeated result finds no outstanding command and does not change that outcome.

Run that scenario with separate service databases. Verify inventory's available count returns to its original value, not one higher. Then stop the order consumer just after it commits `WAITING_RELEASE` but before it commits the Kafka offset. Restart it and verify that only one release command exists. Finally, delay the ordinary approval result beyond the checkout deadline. Verify that the order stays pending while neither path has supplied definitive evidence. To test reconciliation specifically, withhold the ordinary result until the lookup reports the original approval, then verify that the order confirms without releasing stock.

The standard is not “every checkout finishes immediately.” It is that each committed decision leaves enough evidence for the next worker to continue, repeat safely, or ask for help without guessing what happened.

**Key points**
- Report pending until the service that owns the next fact supplies it.
- Test crashes on both sides of each database-to-message boundary.
- Make every unfinished order diagnosable by its order ID, state, and outstanding command.
