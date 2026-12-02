# Building an Order Platform: Production Readiness

At 10:02, a customer submits order `8b21`. The Orders service saves it, but the network drops the response. The customer tries again. In staging, the first request always returned before anyone tried a second one. In production, the team has to answer a harder question: did the second request recover the first order or create another one?

At 10:04, Kafka stops accepting writes from the order publisher. The Orders database is still healthy, so the checkout endpoint can keep accepting orders. But Inventory cannot reserve items until it hears about them. If the site says “confirmed” at this point, it has promised something the system has not done.

At 10:06, someone deploys a new Orders version. Some requests still go to the old version while others reach the new one. The two versions must agree on what a repeated request means and must be able to read the same database records. Rolling back the application will not erase anything the new version has already written.

The team changes the promise: checkout acknowledges a saved order, not a reservation. It tests lost responses and duplicate deliveries, watches how long accepted orders wait, and pauses deployments when that wait grows. Now an operator can tell the difference between a healthy checkout endpoint and a healthy order platform.

**Production readiness is the ability to keep a service’s promises during failures and changes, and to detect when it can no longer keep them.**

## Make Acceptance a Promise You Can Keep

A `202 Accepted` response says the server accepted a request for processing, not that processing finished. In this platform, it means Orders committed an order with status `PENDING` and recorded the work needed to start a reservation. Give the client a `Location` header pointing to `/orders/{orderId}` so it can check the outcome. Only a confirmed reservation changes the order to `CONFIRMED`; a stock refusal changes it to `REJECTED`. A slow reservation stays `PENDING`. Delay alone is not evidence that stock is unavailable.

An *idempotency key* identifies one intended operation across repeated requests. Require it on `POST /orders`, and scope it to the authenticated customer. Compute a *request fingerprint*, a digest of the validated fields that determine the order, using a stable representation. Include the product and quantity, for example, but not a trace ID that changes on each attempt. The same customer and key with the same fingerprint get the original order ID and `Location`; the same key with a different fingerprint gets `409 Conflict`. The status URL, not the repeated submit response, tells the client whether the order has since been confirmed.

An *outbox* is a database table that records events for publication. In this design, a row with no `published_at` is still pending from the relay’s point of view. Write the order and its outbox row in the same PostgreSQL transaction, a group of changes that commit or roll back together. This makes `202` meaningful even when Kafka is unavailable. It does not give you unlimited permission to accept work: if the backlog threatens your promised processing time or available storage, reject **new** submissions with `503 Service Unavailable` before writing them. Keep order lookups and recovery of already accepted requests available when you can.

```mermaid
flowchart TD
    A["Checkout"] --> B["Orders"]
    B --> C["PostgreSQL commit"]
    C --> D["202 and status URL"]
    C --> E["Outbox relay"]
    E --> F["Kafka"]
    F --> G["Inventory"]
    G --> H["Reservation result"]
    H --> B
```
1. **Checkout** sends the order and idempotency key to **Orders**. It keeps the key if the HTTP response is lost.
2. **Orders** uses **PostgreSQL commit** to save the order and outbox event together. A rollback leaves neither change visible.
3. **PostgreSQL commit** makes it safe to return **202 and status URL**. This acknowledges durable acceptance, not available stock.
4. **PostgreSQL commit** also makes the outbox row visible to the **Outbox relay**, the worker that publishes committed events.
5. The **Outbox relay** sends the event to **Kafka**, so the reservation can proceed without holding the checkout request open.
6. **Kafka** delivers the event to **Inventory**, which attempts to reserve stock in its own database.
7. **Inventory** records a **Reservation result** and publishes it through its own outbox. Recording the result with the stock change prevents a crash from losing the outcome.
8. **Reservation result** reaches **Orders**, which applies it to the order so the status URL can report the outcome.

Write the promise before choosing alert thresholds. For example, a team might target 99% of accepted orders reaching a terminal state within two minutes. That is a service-level objective: a measurable target, not a prediction. Measure it by acceptance cohort: of the orders accepted in a given window, how many finished within two minutes? Count orders that are still pending after their deadline as misses. A latency graph that includes only completed orders can look better when the slowest orders stop completing, because those orders are left out.

**Key points**
- `202 Accepted` means the order and its outbox event committed, not that stock was reserved.
- The same customer, key, and fingerprint recover the same order after a lost response.
- Bound how much new work you accept when downstream processing falls behind.

## Put the Guarantees in the Database

An application-side existence check cannot settle a race. Two request threads can both query for a key, see no row, and try to insert. The database must decide which request owns the key. First, consider this deliberately incomplete PostgreSQL example. The placeholders are parameters supplied by the caller.

```sql
BEGIN;
SELECT order_id FROM orders
WHERE customer_id = :customerId AND request_key = :requestKey; -- Not a claim.
-- If the query found nothing, the application attempts the insert.
INSERT INTO orders (order_id, customer_id, request_key, request_fingerprint)
VALUES (:orderId, :customerId, :requestKey, :fingerprint);
COMMIT;
```

Without a unique constraint, both inserts can succeed. With the constraint below, one insert fails, and that PostgreSQL transaction cannot simply continue with a lookup. Use `ON CONFLICT` to handle the expected collision without turning it into a failed transaction. The constraint is the guarantee; the conflict clause controls what the losing request does next.

```sql
CREATE TABLE orders (
    order_id uuid PRIMARY KEY,
    customer_id uuid NOT NULL,
    request_key text NOT NULL,
    request_fingerprint text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'CONFIRMED', 'REJECTED')),
    accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (customer_id, request_key) -- One order per customer and key.
);

CREATE TABLE order_outbox (
    event_id uuid PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES orders (order_id),
    product_code text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_at timestamptz
);

CREATE INDEX order_outbox_pending_idx
    ON order_outbox (created_at, event_id)
    WHERE published_at IS NULL;
```

The example uses `JdbcClient`, Spring Framework’s API for parameterized SQL. Include `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver. This service assumes authentication has already supplied the customer ID, and the HTTP boundary has validated the key, product code, and quantity. `accept` returns `Optional.empty()` for a fingerprint conflict; the HTTP boundary maps that result to `409`, and a present ID to `202` with `Location`. It should not send either response until the service call returns.

```java
package com.example.orders;

import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderAcceptance {
    private final JdbcClient jdbc;

    public OrderAcceptance(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public Optional<UUID> accept(UUID customerId, String requestKey,
            String fingerprint, String productCode, int quantity) {
        UUID proposedOrderId = UUID.randomUUID();
        Optional<UUID> inserted = jdbc.sql("""
                INSERT INTO orders
                    (order_id, customer_id, request_key, request_fingerprint)
                VALUES (:orderId, :customerId, :requestKey, :fingerprint)
                ON CONFLICT (customer_id, request_key) DO NOTHING
                RETURNING order_id
                """)
                .param("orderId", proposedOrderId)
                .param("customerId", customerId)
                .param("requestKey", requestKey)
                .param("fingerprint", fingerprint)
                .query(UUID.class)
                .optional();

        if (inserted.isPresent()) {
            jdbc.sql("""
                    INSERT INTO order_outbox
                        (event_id, order_id, product_code, quantity)
                    VALUES (:eventId, :orderId, :productCode, :quantity)
                    """)
                    .param("eventId", UUID.randomUUID())
                    .param("orderId", proposedOrderId)
                    .param("productCode", productCode)
                    .param("quantity", quantity)
                    .update(); // A failed insert rolls back the order as well.
            return inserted;
        }

        return jdbc.sql("""
                SELECT order_id
                FROM orders
                WHERE customer_id = :customerId
                  AND request_key = :requestKey
                  AND request_fingerprint = :fingerprint
                """)
                .param("customerId", customerId)
                .param("requestKey", requestKey)
                .param("fingerprint", fingerprint)
                .query(UUID.class)
                .optional();
    }
}
```

```mermaid
flowchart TD
    A["Insert the order"] --> B{"New row returned?"}
    B -->|Yes| C["Insert the outbox row"]
    C --> D["Commit and return order ID"]
    B -->|No| E["Find order by customer, key, and fingerprint"]
    E -->|Match| F["Commit and return the original order ID"]
    E -->|No match| G["Commit and return an empty result"]
```
1. **Insert the order** asks PostgreSQL to claim the customer and key without raising an error for the expected collision.
2. **New row returned?** distinguishes a claim this transaction won from a claim another transaction already owns.
3. On **Yes**, **Insert the outbox row** records the reservation work in the same transaction.
4. **Commit and return order ID** makes both rows visible together. If the transaction fails, the caller does not receive a successful acceptance.
5. On **No**, **Find order by customer, key, and fingerprint** runs a separate SQL statement that returns only a matching order ID.
6. On **Match**, **Commit and return the original order ID** lets the controller return the same status URL without inserting another event.
7. On **No match**, **Commit and return an empty result** lets the controller send `409 Conflict`, assuming the existing order has been retained.

`READ COMMITTED` is a PostgreSQL isolation level at which each statement gets a fresh view of committed rows. If the winning insertion is still in progress, the losing insert can wait on it. When the winner commits, the losing insert returns no row, and the next statement can see the winner. This is why the lookup is a separate statement. The example assumes accepted rows are retained for the advertised retry period. If a cleanup job can delete them during retries, the missing lookup is no longer proof of a different fingerprint. Decide how long keys remain valid before implementing deletion.

**Key points**
- Use a unique constraint, not a preliminary `SELECT`, to arbitrate concurrent submissions.
- Insert the order and the outbox event in one transaction.
- At `READ COMMITTED`, use a separate statement to read the winning row after a conflict.

## Under the Hood

Start with the line the controller writes: `acceptance.accept(customerId, requestKey, fingerprint, productCode, quantity)`. The important detail is that `acceptance` is an injected Spring bean. The controller does not construct it with `new`, and another method on the same instance does not call `accept` directly. The transaction starts because this call enters a Spring proxy, an object that intercepts calls to the service.

At startup, Spring creates the `OrderAcceptance` bean and injects `JdbcClient`. When transaction management is enabled, Spring detects the transactional method and wraps this service with a class-based proxy. The method and class are not `final`, so the generated subclass can intercept the method. With a single JDBC `DataSource` and no competing transaction manager, Boot can configure `JdbcTransactionManager`. That manager works with the JDBC connection used by the service. None of this startup work performs an order insert.

At request time, the servlet request thread enters `TransactionInterceptor`. For a controller call with no existing transaction, the interceptor asks the transaction manager to begin one. The manager obtains a JDBC connection from the `DataSource`, applies the transaction settings, disables auto-commit if needed, and binds the connection to the current thread through `TransactionSynchronizationManager`. A connection pool reuses physical connections, but a request still needs a checked-out connection for the duration of its transaction.

```mermaid
sequenceDiagram
    participant Web as Controller
    participant Tx as Tx proxy
    participant Tm as Transaction manager
    participant Svc as Acceptance
    participant Jdbc as Spring JDBC
    participant Db as Postgres
    Web->>Tx: call accept
    Tx->>Tm: begin transaction
    Tm-->>Tx: return after binding JDBC connection
    Tx->>Svc: invoke accept
    Svc->>Jdbc: insert order
    Jdbc->>Db: execute INSERT with RETURNING
    Db-->>Jdbc: return new ID or no row
    Jdbc-->>Svc: return Optional insert result
    alt New order inserted
        Svc->>Jdbc: insert outbox row
        Jdbc->>Db: execute outbox INSERT
        Db-->>Jdbc: return affected row count
        Jdbc-->>Svc: return affected row count
    else Key already claimed
        Svc->>Jdbc: look up matching order
        Jdbc->>Db: SELECT by customer, key, and fingerprint
        Db-->>Jdbc: return original ID or no row
        Jdbc-->>Svc: return Optional lookup result
    end
    Svc-->>Tx: return Optional result
    Tx->>Tm: commit transaction
    Tm->>Db: commit via JDBC connection
    Db-->>Tm: acknowledge commit via JDBC
    Tm-->>Tx: return after unbinding and releasing connection
    Tx-->>Web: return Optional result
```
1. **Controller** calls **Tx proxy** before writing a response, so transaction advice runs first.
2. **Tx proxy** asks the **Transaction manager** to begin the transaction and bind the JDBC connection to the request thread.
3. **Tx proxy** invokes **Acceptance** after the connection is bound.
4. **Acceptance** runs the order insert through **Spring JDBC** and receives an `Optional<UUID>` before choosing the next statement.
5. If the insert returns an ID, **Acceptance** inserts the outbox row through **Spring JDBC**. The update returns an affected-row count, which the service ignores.
6. If the insert returns no ID, **Acceptance** uses **Spring JDBC** to query **Postgres** by customer, key, and fingerprint. It gets the original ID on a match and an empty optional otherwise.
7. **Acceptance** returns the `Optional<UUID>` to **Tx proxy**. Neither the statement results nor the target’s normal return show that the transaction committed.
8. **Tx proxy** asks the **Transaction manager** to commit. The manager calls `commit()` on the bound JDBC connection.
9. **Postgres** commits the transaction and acknowledges it. If the connection drops while the application waits for that acknowledgement, the commit outcome may be unknown.
10. The **Transaction manager** unbinds the connection and returns it to the pool. On normal completion, **Tx proxy** returns the optional to **Controller**, which sends `202` with `Location` for a present ID or `409` for an empty result.

`JdbcClient` delegates to Spring’s JDBC operations. `JdbcTemplate` obtains the connection through `DataSourceUtils`, which finds the connection already bound to the request thread. That is why the two `jdbc.sql(...)` calls participate in one transaction despite looking independent. On a translated JDBC failure, such as an outbox constraint violation, Spring throws an unchecked `DataAccessException`; the transaction interceptor rolls back. The default rollback rule does not cover checked exceptions, so do not assume that throwing any exception undoes the writes.

This design keeps Kafka off the servlet thread, but it does not make the database work nonblocking. A duplicate-key contender can wait while holding a connection. A burst of duplicate requests can therefore exhaust the pool even though most of those requests insert nothing. Keep this transaction short, cap concurrent work, and make the database wait limits fit within the HTTP deadline. Do not add an Inventory HTTP call inside `accept`: it would extend the lifetime of the connection and any locks held by the transaction.

After commit, a **different** thread in the relay reads committed outbox rows. The relay sends the order ID as the Kafka record key and includes the stable event ID in the payload. `KafkaProducer.send` queues the record for its background sender; a successful return from `send` is not a broker acknowledgement. The relay waits for the send result before marking the row published. With `acks=all`, the leader waits for the full set of current in-sync replicas to acknowledge the write; `min.insync.replicas` sets the minimum size that set must have for the write to be accepted with that acknowledgement setting.

There is still a gap between the successful send result and the database update. If the relay dies in that gap, the replacement worker sees the row as unpublished and sends it again. Marking it published *before* sending would replace a duplicate you can handle with a lost event you might never notice. Inventory must commit the event ID, any stock change, and the result outbox row in one local database transaction. Only after that commit may the consumer commit a Kafka offset that covers the record. A consumer that dies after that database commit but before its offset is committed can safely receive the record again. The offset is the consumer group’s position in a Kafka partition; it is not proof that the stock change committed.

### See It Yourself

Temporarily enable these levels in a development profile. Statement logs can be noisy and may expose sensitive SQL, so do not use this as a permanent production setting.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Set a breakpoint on the outbox insert and submit a new order. From another SQL session, query that order while the breakpoint holds the transaction open: the row is not visible. Resume and query again after commit: both rows are visible. Next, submit the same payload with the same key and watch the insert followed by the lookup, with no outbox insert. Run this with the relay paused if you want the outbox state to stay unchanged during the exercise.

**Key points**
- The proxy opens the transaction before the service runs and commits before returning to the controller.
- Spring JDBC reuses the connection bound to the request thread; waiting requests still consume connections.
- Broker acknowledgement and the outbox update are separate operations, so safe delivery includes duplicates.

## Operate the Failure Paths

A *readiness probe* is Kubernetes’ periodic check of whether a pod should receive traffic. A *liveness probe* checks whether Kubernetes should restart the container. When Kafka is unavailable, restarting Orders does not restore Kafka. Making Orders unready solely because Kafka is down also removes working status endpoints and idempotent recovery from traffic. Instead, use a separate admission rule for new orders. If the order database is unhealthy, decide explicitly whether you want the pod removed from traffic or kept reachable to serve a controlled error. Neither choice should ever let it return `202` without a commit.

Avoid this liveness probe. `/actuator/health` is aggregate health, and can report `DOWN` for dependencies in the application’s health configuration. Kubernetes would respond to that failure by restarting a container that may be functioning correctly.

```yaml
livenessProbe:
  httpGet:
    path: /actuator/health # Wrong: an aggregate check can restart healthy code.
    port: 8080
```

With `spring-boot-starter-actuator`, enable the dedicated health groups. Keep them on the application port so a separate management server cannot pass the probe while the application port is unreachable. Configure the application’s security rules to allow kubelet access to these health paths without exposing other management endpoints to public traffic.

```yaml
management:
  endpoint:
    health:
      probes:
        enabled: true
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
server:
  shutdown: graceful
```

This is a Deployment pod template fragment, not a complete Deployment. A *startup probe* delays liveness and readiness probing until startup succeeds. Size it for measured cold starts, including application initialization. The termination grace period is the time Kubernetes allows the pod to stop before forcing termination. It must cover the shutdown path you actually run, including any `preStop` hook and relevant shutdown phases, not just the timeout of one phase.

```yaml
spec:
  terminationGracePeriodSeconds: 40
  containers:
    - name: orders
      image: registry.example.com/orders:2026-12-01
      ports:
        - containerPort: 8080
      startupProbe:
        httpGet:
          path: /actuator/health/liveness
          port: 8080
        periodSeconds: 2
        failureThreshold: 30
      livenessProbe:
        httpGet:
          path: /actuator/health/liveness # Restart on application liveness failure.
          port: 8080
      readinessProbe:
        httpGet:
          path: /actuator/health/readiness # Route traffic by readiness, not Kafka health.
          port: 8080
```

```mermaid
flowchart TD
    A["Orders container starts"] --> B{"Startup probe passes?"}
    B -->|Not yet| C["Withhold traffic"]
    C -->|Startup failure threshold not reached| B
    C -->|Startup failure threshold reached| D["Restart container"]
    B -->|Yes| E{"Pod ready?"}
    B -->|Yes| L["Run liveness probes independently"]
    E -->|No| F["Keep pod out of service"]
    F -->|Probe again| E
    E -->|Yes| G["Route requests"]
    G -->|Pod becomes unready| F
    L -->|Liveness failure threshold reached| D
    D --> A
```
1. When the **Orders container starts**, Kubernetes runs the startup probe before activating the other probes.
2. Until startup succeeds, Kubernetes keeps the pod out of normal Service traffic.
3. Kubernetes retries the startup probe until it passes or reaches its failure threshold. Reaching the threshold triggers a container restart.
4. After startup succeeds, readiness determines whether the pod should receive Service traffic, and liveness runs independently.
5. An unready pod stays out of normal Service routing without being restarted by readiness. Further probes let it become ready later.
6. A ready pod receives Service traffic. If it becomes unready later, it goes out of normal Service routing again.
7. Reaching the liveness failure threshold restarts the container whether the pod is ready or not. The startup probe runs again for the restarted container in the same pod.

During a rollout, expect some requests to reach a terminating pod while routing changes propagate. Graceful shutdown gives in-flight requests time to finish; it does not guarantee the client gets the response. Confirm that a client retry after termination uses the same key and reaches the same order on a different replica. For a relay or consumer, stop taking new work during shutdown and bound how long current work can continue. Any interruption must remain safe to replay.

Track user outcomes and the queues that explain them. For Orders, watch the age of the oldest unpublished outbox row, the number of pending orders past their deadline, and the time requests wait for a database connection. For Inventory, watch Kafka consumer lag, the gap between a group’s committed position and the end of its partitions. A large lag might clear quickly; an old outbox row can mean nothing has reached Kafka yet. Start with the indicator closest to the user promise, then use queue and dependency indicators to locate the delay.

Use structured logs with order ID, event ID, outcome, and trace ID so you can reconstruct one order’s path. Do not put order IDs in metric labels: a new label value per order creates a new time series, increasing cost and slowing queries. If the oldest outbox row is aging and the relay reports send failures, check broker availability before adding relay replicas. More workers against a failing dependency can increase retries without increasing throughput.

**Key points**
- Readiness controls routing; liveness controls restarts; neither replaces an admission rule.
- Alert on overdue orders as well as transport and database indicators.
- Treat termination as another possible lost response or duplicate delivery.

## What Production Readiness Is NOT

### A Passing Health Check

A ready pod can accept HTTP requests while orders accumulate unprocessed. Use a synthetic order, a request issued by monitoring, with a dedicated test customer and non-customer stock allocation. Verify it reaches the expected terminal state within the agreed time, not just that checkout returns `202`. Keep synthetic outcomes identifiable so test traffic does not hide real customer failures.

### More Retries at Every Layer

A retry is another attempt at the same operation. If checkout tries three times and each attempt triggers three database attempts, one customer action can cause up to nine database attempts. Decide which layer owns retrying each operation, bound the total time, and add jitter, a small random variation in retry delays, to avoid every caller retrying at once. Never retry a fingerprint conflict as if it were a temporary fault. A provisioning problem or exhausted connection pool needs reduced demand or restored capacity, not a larger retry multiplier.

### A Rollback Button

A *canary* sends a small share of production traffic to a new version before you expand the rollout. It limits how much traffic reaches the new version, but a defect that affects shared state or dependencies can still harm other requests. A canary does not undo state already written. Use *expand and contract*: add a compatible field first, deploy readers and writers that tolerate both forms, then remove the old form after you no longer need to run or restore the older version. For events, keep old consumers able to decode records written by the new producer throughout the rollback window.

```mermaid
flowchart LR
    A["Add a compatible field"] --> B["Run old and new versions"]
    B --> C{"Canary stays healthy?"}
    C -->|No| D["Restore old application"]
    C -->|Yes| E["Expand rollout"]
    E --> F["Retire the old field later"]
```
1. **Add a compatible field** changes the database or event format without making old code unable to read or write it.
2. **Run old and new versions** exercises both versions against the shared database and event stream.
3. **Canary stays healthy?** checks both errors and customer outcomes, including whether orders accepted by the canary finish on time.
4. On **No**, **Restore old application** returns traffic and workers to the old code. It can still read the data written during the canary.
5. On **Yes**, **Expand rollout** gives the new version more work rather than assuming a small sample proves behavior at full load.
6. **Retire the old field later** removes compatibility only after old readers, retained events that need it, and the rollback window have been accounted for.

**Key points**
- Health checks establish routing and restart behavior, not completion of customer work.
- Give retries an owner, a limit, and an operation that can safely be repeated.
- Roll back code only when it can still read the state the new version wrote.

## Putting It All Together

Rehearse the release as a series of failures with observable outcomes. Start with a production-like environment: actual PostgreSQL constraints, a real Kafka broker, and at least two Orders replicas. In the database integration suite, use Testcontainers with the `testcontainers-postgresql` module rather than substituting a database with different concurrency semantics. Send two requests on separate connections with the same customer, key, and fingerprint. Assert that both recover the same ID and that exactly one order and one outbox row exist. Repeat with different fingerprints and assert that one succeeds and one conflicts. The test should not depend on which request wins.

Next, stop the relay after broker acknowledgement but before it updates `published_at`. Restart it and let it send the same event again. Verify that Inventory records only one reservation and that Orders reaches a terminal state. Stopping the relay *before* it sends proves replay of pending work, but it does not exercise the duplicate window. Test both. Also make Kafka unavailable long enough to trip your admission rule, verify that new orders are refused without rows being written, and confirm that existing order IDs are still recoverable.

Use a few database queries in the exercise and in the incident runbook, the instructions an operator follows during a failure. These examples run against Orders’ database. The overdue query uses the insert-time `accepted_at` as a diagnostic approximation. To measure a two-minute SLO from durable acceptance, start the clock at the acceptance transaction’s commit. Counts and age aggregations take work; on a large backlog, check the query plan and avoid treating an expensive diagnostic as a high-frequency monitoring query.

```sql
SELECT count(*) AS unpublished,
       clock_timestamp() - min(created_at) AS oldest_unpublished_age
FROM order_outbox
WHERE published_at IS NULL;

SELECT count(*) AS overdue_pending
FROM orders
WHERE status = 'PENDING'
  AND accepted_at < clock_timestamp() - interval '2 minutes';

SELECT order_id, status, accepted_at
FROM orders
WHERE customer_id = :customerId
  AND request_key = :requestKey;
```

An empty outbox gives a count of zero and a `NULL` age. A growing outbox and growing overdue count point to a publication problem; a healthy outbox with growing overdue orders sends you downstream to Inventory and result processing. The last query lets an authorized operator resolve one customer’s lost response without creating another order. Do not use a manual insert or republish as the first diagnostic step. Find the committed state and verify which part of the normal recovery path has stopped.

```mermaid
flowchart TD
    A["Verify acceptance and replay"] --> B["Deploy a small canary"]
    B --> C["Watch orders through deadline"]
    C --> D{"Targets hold?"}
    D -->|Yes| I{"At full exposure?"}
    I -->|No| E["Increase traffic"]
    E --> C
    I -->|Yes| J["Finish rollout"]
    D -->|No| F["Stop expansion"]
    F --> G["Locate the stalled stage"]
    G --> H["Recover and verify backlog"]
```
1. **Verify acceptance and replay** checks that the rehearsed duplicate and interruption scenarios do not create extra orders or reservations.
2. **Deploy a small canary** exposes the new version to real traffic without changing all replicas at once.
3. **Watch orders through deadline** gives accepted orders enough time to finish or register as misses. Immediate HTTP success is insufficient.
4. **Targets hold?** compares order outcomes and resource signals with the thresholds set before the rollout.
5. On **Yes**, **At full exposure?** determines the next step. If exposure can still increase, raise it and watch another cohort because contention can emerge at higher load. If targets hold at full exposure, finish the rollout.
6. On **No**, **Stop expansion** limits exposure while preserving the records needed to diagnose the failure.
7. **Locate the stalled stage** distinguishes acceptance, publication, reservation, and result application so the team acts on the right system.
8. **Recover and verify backlog** checks that old orders finish and age returns to normal before the team tries again. Recovery is not just a green deployment.

The release is ready when another engineer can run that rehearsal, identify a stalled stage, and recover without guessing whether an order exists. Favor designs that make that question cheap to answer. The same evidence that lets you ship a small canary with confidence is what lets you stop one before a slow checkout turns into a customer support incident.

**Key points**
- Test the failure windows, including the one after Kafka acknowledges the event.
- Judge a rollout by completed orders as well as successful HTTP responses.
- Finish recovery by verifying the backlog drains, not merely that the service is ready.
