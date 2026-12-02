# Building an Order Platform: Architecture

A customer orders two mugs. The checkout request reserves stock, calls the payment provider, and waits. The provider approves the payment, but its reply never reaches checkout. The customer sees an error and presses Buy again. Did the first order fail, or did only its reply fail?

You can add a retry, but that does not answer the question. If the second request creates a new order and starts a new payment operation, the customer can end up with two orders. If you treat the missing reply as a decline, you can release stock for an order whose payment was approved.

Start by changing what checkout promises. It records one order in `PENDING` and returns a receipt containing the order ID. The order resource reports the current status, which may already have changed by the time the client reads it. If the response is lost, the customer can send the same request with the same request key and recover that ID. Stock and payment can take longer without keeping the checkout request open.

The trade-off is visible to the customer: accepted does not mean confirmed. Your system now has to finish pending orders, explain why some are stuck, and recover when an operation succeeds but its reply is lost.

**An order platform is a set of services that durably accepts a purchase request and coordinates stock and payment to reach a customer-visible outcome.**

## Draw the Service Boundaries

Start with the decisions, not the deployment diagram. **Orders** decides which purchase request was accepted and what outcome the customer sees. **Inventory** decides whether units are available and records a reservation, a hold on those units for one order. **Payments** records what it knows about an authorization, the provider's approval to hold funds without capturing them. Each service owns the records it needs to make its decisions. Other services ask it to act rather than writing those records directly.

An **event** is a record that something happened. `OrderPlaced` means Orders accepted a purchase request; it says nothing about stock or payment. An **outbox** is a table of events waiting to be sent. A **relay** is the worker that reads those rows and publishes them to Kafka, a broker that stores records for consumers to read independently of the publisher.

The **Order workflow** is the part of Orders that chooses the next action and records its progress. It receives `OrderPlaced` through Kafka, then sends commands to Inventory and Payments. A **command** asks another service to do something; unlike an event announcing a fact, it can be refused. The API, relay, and workflow all belong to Orders. They do not need to be three separately deployed services.

```mermaid
flowchart LR
    CLIENT["Client"] --> API["Orders API"]
    API --> ODB["Orders DB"]
    RELAY["Outbox relay"] --> ODB
    RELAY --> KAFKA["Kafka"]
    KAFKA --> WORK["Order workflow"]
    WORK --> ODB
    WORK --> INV["Inventory"]
    INV --> IDB["Inventory DB"]
    WORK --> PAY["Payments"]
    PAY --> PDB["Payments DB"]
    PAY --> PROVIDER["Payment provider"]
```
1. **Client** sends checkout to **Orders API**, which accepts the request without waiting for stock or payment.
2. **Orders API** writes the order and the `OrderPlaced` outbox row to **Orders DB** together, so an accepted order cannot be left without a record of work to publish.
3. **Outbox relay** reads waiting rows from **Orders DB** and sends them to **Kafka**, keeping broker availability off the checkout request path.
4. **Kafka** makes `OrderPlaced` available to **Order workflow**, which uses **Orders DB** to store the next action and recover its progress after a restart.
5. **Order workflow** asks **Inventory** to reserve units. **Inventory** checks and updates **Inventory DB**, where it can enforce that two orders cannot reserve the same last unit.
6. **Order workflow** asks **Payments** to authorize the order amount. **Payments** keeps the operation record in **Payments DB** and calls **Payment provider** to obtain or reconcile the outcome.

Reserve stock first. That avoids authorizing a payment for an item you already know you cannot sell. If authorization is definitively declined, release the stock before marking the order `REJECTED`. Releasing a hold to undo the business effect of an earlier step is **compensation**. It is a new operation that can fail, not a rollback of the original database write. If the authorization outcome is unknown, leave the order `PENDING` and check the existing operation.

Database ownership restricts who can write, not which hardware you buy. A small deployment can put separate databases on one PostgreSQL instance, with credentials scoped to the owning service. That still gives you clear write boundaries, but an instance outage can take down all three services. Do not mistake separate credentials for independent availability.

**Key points**
- Orders owns the customer-visible outcome; Inventory owns holds; Payments owns authorization records.
- `OrderPlaced` means the checkout request was accepted, not that the order is confirmed.
- Compensation is an explicit business operation with its own failure modes.

## Make Order Acceptance Atomic

Make `POST /orders` mean exactly one thing: Orders has saved the request and the event needed to start processing it. Return `202 Accepted` with a `Location` such as `/orders/0de70c4d-bd26-44a8-80f3-b37410bb66ed`. The receipt contains the order ID; the resource at that location reports current status. Replaying a checkout returns the same receipt, even if the status has since changed.

The client chooses a UUID for the `Idempotency-Key` header and keeps it when retrying the same purchase. **Idempotency** here means that repeated submissions of the same request produce one order, not that the server executes the request only once. Scope the key to the authenticated account. A second valid request with the same account and key but a different quantity gets `409 Conflict`; it is not a new checkout.

```mermaid
flowchart TD
    POST["POST /orders"] --> INSERT["Try to insert order"]
    INSERT --> NEW{"New order?"}
    NEW -->|Yes| APPEND["Append OrderPlaced"]
    APPEND --> COMMIT["Commit"]
    NEW -->|No| LOAD["Load existing order"]
    LOAD --> MATCH{"Same checkout?"}
    MATCH -->|Yes| COMMIT
    MATCH -->|No| CONFLICT["409 Conflict"]
    COMMIT --> RECEIPT["202 Accepted receipt"]
```
1. **POST /orders** reaches **Try to insert order** after request validation. The database checks uniqueness for the account and request key.
2. At **New order?**, a successful insert goes to **Append OrderPlaced**. The order and event become visible together at **Commit**.
3. If no row was inserted, **Load existing order** reads the order already associated with that key. **Same checkout?** compares the stored SKU and quantity with the valid incoming request.
4. A match goes to **Commit** without inserting another event. A mismatch goes to **409 Conflict** without changing the existing order.
5. Only after **Commit** does the controller return the **202 Accepted receipt**, for either the new order or the replay.

Use two tables in the Orders database. `orders` holds the accepted request and the price Orders used. `order_outbox` holds the event payload and the relay's delivery bookkeeping. The event ID identifies a message published by Orders; the request key identifies a checkout attempt made by the client. They have different jobs.

```sql
CREATE TABLE orders (
    order_id uuid PRIMARY KEY,
    account_id text NOT NULL,
    request_key uuid NOT NULL,
    sku text NOT NULL,
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
    unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
    currency text NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'REJECTED')),
    UNIQUE (account_id, request_key)
);

CREATE TABLE order_outbox (
    event_id uuid PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES orders (order_id),
    event_type text NOT NULL,
    schema_version smallint NOT NULL DEFAULT 1,
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    claim_token uuid,
    claimed_until timestamptz,
    published_at timestamptz
);

CREATE INDEX order_outbox_unpublished
    ON order_outbox (created_at, event_id)
    WHERE published_at IS NULL;
```

The tempting route is to read first and insert only if the read finds nothing. Two transactions can both find nothing. With the account/key unique constraint, a conflicting plain insert can wait for the first transaction. If the first commits, the waiting insert gets a uniqueness error instead of the original receipt. If the first rolls back, the waiting insert can succeed. Without the account/key constraint, requests that generate different order IDs can both commit an order for the same key.

```sql
SELECT order_id
FROM orders
WHERE account_id = 'acct-42'
  AND request_key = '11111111-1111-4111-8111-111111111111';
-- Wrong: an empty result does not reserve the request key.

INSERT INTO orders (
    order_id, account_id, request_key, sku, quantity,
    unit_price_cents, currency, status
)
VALUES (
    '22222222-2222-4222-8222-222222222222',
    'acct-42', '11111111-1111-4111-8111-111111111111',
    'MUG-01', 2, 2500, 'USD', 'PENDING'
);
```

Instead, let the unique constraint decide which request inserts the order. An **atomic** write is one that commits all its changes or none of them. Put the winning order insert and the event insert in the same PostgreSQL transaction. The example has one SKU at a server-set price of 2,500 US cents per unit. Neither the price nor the currency comes from the client.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class OrderAcceptance {
    private static final String SUPPORTED_SKU = "MUG-01";
    private static final int UNIT_PRICE_CENTS = 2_500;

    private final JdbcTemplate jdbc;

    public OrderAcceptance(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public Receipt accept(String accountId, UUID requestKey, String sku, int quantity) {
        if (!SUPPORTED_SKU.equals(sku) || quantity < 1 || quantity > 10) {
            throw new ResponseStatusException(
                    HttpStatus.BAD_REQUEST, "Unsupported SKU or quantity");
        }

        UUID orderId = UUID.randomUUID();
        int inserted = jdbc.update("""
                INSERT INTO orders (
                    order_id, account_id, request_key, sku, quantity,
                    unit_price_cents, currency, status
                )
                VALUES (?, ?, ?, ?, ?, ?, 'USD', 'PENDING')
                ON CONFLICT (account_id, request_key) DO NOTHING
                """, orderId, accountId, requestKey, sku, quantity, UNIT_PRICE_CENTS);

        if (inserted == 0) {
            // Read in a new statement so a concurrent winner is visible.
            ExistingOrder existing = jdbc.queryForObject("""
                    SELECT order_id, sku, quantity
                    FROM orders
                    WHERE account_id = ? AND request_key = ?
                    """, (resultSet, rowNumber) -> new ExistingOrder(
                            resultSet.getObject("order_id", UUID.class),
                            resultSet.getString("sku"),
                            resultSet.getInt("quantity")),
                    accountId, requestKey);

            if (!existing.sku().equals(sku) || existing.quantity() != quantity) {
                throw new ResponseStatusException(
                        HttpStatus.CONFLICT, "Request key belongs to another checkout");
            }
            return new Receipt(existing.orderId());
        }

        // Append the event using the same database transaction as the order.
        jdbc.update("""
                INSERT INTO order_outbox (event_id, order_id, event_type, payload)
                SELECT ?, order_id, 'OrderPlaced',
                       jsonb_build_object(
                           'orderId', order_id,
                           'sku', sku,
                           'quantity', quantity,
                           'unitPriceCents', unit_price_cents,
                           'currency', currency
                       )
                FROM orders
                WHERE order_id = ?
                """, UUID.randomUUID(), orderId);
        return new Receipt(orderId);
    }

    public record Receipt(UUID orderId) {}

    private record ExistingOrder(UUID orderId, String sku, int quantity) {}
}
```

Keep account identity at the HTTP boundary. This controller assumes the security configuration authenticates the caller and maps the principal name to a stable account ID such as `acct-42`. Do not take that ID from the body or from an unverified header. The status endpoint must enforce the same ownership check when it looks up an order ID.

```java
package com.example.orders;

import java.net.URI;
import java.security.Principal;
import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class OrderController {
    private final OrderAcceptance acceptance;

    public OrderController(OrderAcceptance acceptance) {
        this.acceptance = acceptance;
    }

    @PostMapping("/orders")
    public ResponseEntity<OrderAcceptance.Receipt> place(
            Principal caller,
            @RequestHeader("Idempotency-Key") UUID requestKey,
            @RequestBody CheckoutRequest checkout) {
        if (caller == null) {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        }

        OrderAcceptance.Receipt receipt = acceptance.accept(
                caller.getName(), requestKey, checkout.sku(), checkout.quantity());

        return ResponseEntity.accepted()
                .location(URI.create("/orders/" + receipt.orderId()))
                .body(receipt);
    }

    public record CheckoutRequest(String sku, int quantity) {}
}
```

The example keeps the request fields and requested quantity unchanged on the order row. If you later let customers amend orders, store the original checkout separately from the amended state. Otherwise a legitimate retry can stop matching its own request. Retain that original request at least as long as you promise to recognize its key.

**Key points**
- The database unique constraint, not a preliminary read, arbitrates concurrent checkout attempts.
- Only the winning insert appends `OrderPlaced`, in the same transaction.
- A replay returns the original receipt; the order resource reports current status.

## Under the Hood

In a Spring Boot servlet application using `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, and the PostgreSQL JDBC driver, the controller and the transaction machinery are assembled at startup. `RequestMappingHandlerMapping` registers the `POST /orders` mapping. For the service, `AnnotationTransactionAttributeSource` reads `@Transactional` metadata, and `BeanFactoryTransactionAttributeSourceAdvisor` connects matching methods to `TransactionInterceptor`. Spring exposes `OrderAcceptance` through a class-based **proxy**, an object that intercepts calls before delegating to the service. The controller receives that proxy through its constructor. At startup there is no transaction for any particular order.

At request time, the servlet container hands the request to `DispatcherServlet` on a request thread. The registered mapping selects `OrderController.place`. `RequestMappingHandlerAdapter` invokes it after argument resolution converts the request key to a `UUID` and reads the JSON body into `CheckoutRequest`. The important call is `acceptance.accept(...)`: it crosses from the controller into the proxy. A call from a method on the target to another method on the same target does not cross that boundary. Keep the advised entry point public and non-final, and call it through the injected bean.

```mermaid
sequenceDiagram
    participant C as OrderController
    participant P as Tx proxy
    participant A as OrderAcceptance
    participant J as JDBC
    participant D as PostgreSQL
    C->>P: Call accept
    P->>J: Acquire and bind connection
    P->>A: Invoke target
    A->>J: Insert order
    J->>D: INSERT orders
    D-->>J: One row inserted
    J-->>A: Return update count
    A->>J: Insert outbox event
    J->>D: INSERT order_outbox
    D-->>J: One row inserted
    J-->>A: Return update count
    A-->>P: Return receipt
    P->>J: Commit transaction
    J->>D: COMMIT
    D-->>J: Commit acknowledged
    J-->>P: Commit returned
    P-->>C: Return receipt
```
1. **OrderController** calls `accept` on **Tx proxy**. `TransactionInterceptor` goes through `TransactionAspectSupport.invokeWithinTransaction` and asks the transaction manager to start a transaction before invoking **OrderAcceptance**.
2. In **JDBC**, `JdbcTransactionManager` uses the transaction-begin logic inherited from `DataSourceTransactionManager`. It obtains a connection from the configured data source, prepares it for the requested isolation and manual commit, and binds a `ConnectionHolder` to the request thread. **Tx proxy** then invokes the **OrderAcceptance** target.
3. **OrderAcceptance** asks **JDBC** to insert the order. `JdbcTemplate` gets the bound connection through `DataSourceUtils`, prepares the statement, binds the arguments, and sends the insert to **PostgreSQL**. PostgreSQL checks the unique constraint. On the path shown, it inserts one row, and `JdbcTemplate` returns that update count to **OrderAcceptance**.
4. **OrderAcceptance** sees the count of one and asks **JDBC** to insert the outbox event. `JdbcTemplate` uses the same bound connection. **PostgreSQL** reads the order inserted by this transaction to build the payload, inserts the outbox row, and returns its update count through **JDBC**.
5. **OrderAcceptance** returns a receipt to **Tx proxy**. The receipt exists in Java memory, but it has not reached the controller. **Tx proxy** asks the transaction manager in **JDBC** to commit; the connection sends `COMMIT` to **PostgreSQL**.
6. **PostgreSQL** acknowledges the commit. The transaction manager finishes cleanup, unbinds the connection, and releases it back to the pool. **JDBC** returns from commit to **Tx proxy**, which finally returns the receipt to **OrderController**. Only then can the controller build the `202` response.

`TransactionSynchronizationManager` holds the thread-bound resources in a map keyed by data source. That is how the two `JdbcTemplate.update` calls find the same connection without passing it as a method argument. It is also why moving the outbox write to a different thread breaks this design: the new thread does not inherit the bound JDBC connection. The code here does both writes on the request thread.

The duplicate path depends on PostgreSQL's `READ COMMITTED` isolation. That level gives each statement a fresh view of committed data. If two inserts race on the same account and key, the unique index can make the second wait for the first transaction's outcome. If the first commits, the second insert returns zero. The following `SELECT` is a separate statement and can see the committed winner. If the first rolls back instead, the other insert can win and append the event. Putting the losing insert and its fallback read into one SQL statement would lose the fresh statement snapshot this example relies on.

If the outbox insert throws a Spring JDBC `DataAccessException`, it escapes the service as an unchecked exception and the transaction rolls back. If the database commits but the HTTP response is lost, there is nothing left to roll back. A connection failure during commit can also leave the caller unsure of the outcome. In both cases, resubmitting the original key lets the database decide whether to return an existing order or create one.

### See It Yourself

On a local Orders instance, apply the schema and configure the database and log levels in `application.yml`. The transaction-manager and interceptor logs show the transaction boundary; the `JdbcTemplate` logs show the statements in between.

```yaml
spring:
  datasource:
    url: ${ORDERS_JDBC_URL}
    username: ${ORDERS_DB_USER}
    password: ${ORDERS_DB_PASSWORD}
logging:
  level:
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
    org.springframework.transaction.interceptor: TRACE
```

With the relay stopped and the example key unused by `acct-42`, send two concurrent requests as that account with `Idempotency-Key: 11111111-1111-4111-8111-111111111111` and the same valid checkout. Compare their receipt IDs, then run this query. The expected result is one `PENDING` order with one placement event. Send the same key again with a different valid quantity: expect `409`, with the database result unchanged.

```sql
SELECT orders.order_id, orders.status, count(order_outbox.event_id) AS events
FROM orders
LEFT JOIN order_outbox
    ON order_outbox.order_id = orders.order_id
   AND order_outbox.event_type = 'OrderPlaced'
WHERE orders.account_id = 'acct-42'
  AND orders.request_key = '11111111-1111-4111-8111-111111111111'
GROUP BY orders.order_id, orders.status;
```

**Key points**
- The transaction proxy starts the transaction before the service runs and commits before the controller receives the receipt.
- Both writes share one connection because Spring binds it to the request thread for the configured data source.
- The insert that reports zero rows and the replay lookup must be separate statements in this `READ COMMITTED` design.

## Design for Failure and Load

The relay connects two systems with separate commits. A **broker acknowledgment** is Kafka's response that a producer send satisfied the configured acknowledgment policy. It is not evidence that a consumer processed the event. Marking an event published before that acknowledgment can lose the event. Sending and waiting inside the checkout transaction is not a fix either: Kafka can acknowledge a message and then PostgreSQL can roll back the order.

Instead, give the relay a **lease**, a time-limited claim to try publishing a row. The relay claims a small batch in a short transaction, commits the claims, and makes the network calls without holding database locks. After acknowledgment, it tries a separate update that marks the row published only if the row is still unpublished and the claim token still matches.

```mermaid
flowchart TD
    CLAIM["Claim rows and commit"] --> SEND["Send to Kafka"]
    SEND --> ACK{"Acknowledgment received?"}
    ACK -->|Yes| MARK["Try to mark published with claim token"]
    ACK -->|No or crash before marking| RECHECK["Check durable state on later claims"]
    MARK --> SAVED{"Marker update outcome"}
    SAVED -->|One row updated and committed| DONE["No further claims for this row"]
    SAVED -->|Zero rows updated| STOP["Stop this attempt"]
    SAVED -->|Failure or unknown commit outcome| RECHECK
    RECHECK -->|Still unpublished and lease expired| CLAIM
    RECHECK -->|Already published| DONE
```
1. **Claim rows and commit** assigns eligible unpublished rows to a relay attempt. Committing before **Send to Kafka** releases the claim transaction's locks before the network call.
2. A positive acknowledgment permits **Try to mark published with claim token**. If the relay sees no acknowledgment or crashes before marking, Kafka may still have the record.
3. If the marker update affects zero rows, **Stop this attempt**: the row is already published or the claim no longer matches. A committed marker prevents further claims, but it cannot stop a relay that already claimed the row from starting or finishing a Kafka send.
4. When the marker failed or its commit outcome is unknown, later claimers use the durable row state. They skip a published row and can reclaim an unpublished row after its current lease expires. This makes the row recoverable at the cost of possible duplicate delivery.

Do not run this update as part of claiming work:

```sql
UPDATE order_outbox
SET published_at = statement_timestamp()
WHERE event_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
-- Wrong before broker acknowledgment: later claims now skip the row.
```

Here are the two statements the relay needs. `FOR UPDATE SKIP LOCKED` lets claimers bypass rows another transaction is locking rather than wait for those rows. Supply a fresh claim token for each batch. The batch size and lease duration are example settings, not capacity targets.

```sql
PREPARE claim_order_events (uuid) AS
WITH candidates AS (
    SELECT event_id
    FROM order_outbox
    WHERE published_at IS NULL
      AND (claimed_until IS NULL OR claimed_until <= statement_timestamp())
    ORDER BY created_at, event_id
    LIMIT 20
    FOR UPDATE SKIP LOCKED
)
UPDATE order_outbox AS queued
SET claim_token = $1,
    claimed_until = statement_timestamp() + interval '30 seconds'
FROM candidates
WHERE queued.event_id = candidates.event_id
RETURNING queued.event_id, queued.order_id, queued.event_type,
          queued.schema_version, queued.payload;

PREPARE mark_order_event_published (uuid, uuid) AS
UPDATE order_outbox
SET published_at = statement_timestamp(),
    claim_token = NULL,
    claimed_until = NULL
WHERE event_id = $1
  AND claim_token = $2
  AND published_at IS NULL; -- A replaced claim cannot mark the row.
```

The relay sends the stored event ID, type, schema version, and payload. It uses the order ID as the Kafka record key. A **partition** is an ordered portion of a Kafka topic; keying by order groups related records under the same partitioning scheme. That does not make a set of competing relays publish business steps in their intended order. This slice publishes only one placement event per order, so the workflow does not need to infer an order of steps from event arrival.

A consumer can receive the same event again after a relay restart or after committing database work but before saving its Kafka position. An **offset** identifies a position in a partition. Save progress past a record only after the corresponding local work is durable, and do not advance past earlier records in that partition that have not been handled. For placement, there is one workflow per order. Enforce that in the database rather than checking for a duplicate in memory.

```sql
CREATE TABLE order_work (
    order_id uuid PRIMARY KEY REFERENCES orders (order_id),
    placement_event_id uuid NOT NULL,
    step text NOT NULL DEFAULT 'RESERVE_STOCK',
    updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

PREPARE enqueue_order_work (uuid, uuid) AS
INSERT INTO order_work (order_id, placement_event_id)
VALUES ($1, $2)
ON CONFLICT (order_id) DO NOTHING; -- A replay cannot reset an existing step.
```

The consumer only enqueues work. The workflow worker executes it using stable operation identifiers such as `reserve:<orderId>` and `authorize:<orderId>`. Reusing the reservation identifier must recover the same hold, not decrement available stock again. Payments must persist its operation identity and use whatever duplicate protection or lookup the provider contract supports. If the provider may have authorized funds and you cannot confirm the outcome, do not invent a decline or retry under a new identifier.

Watch where work waits. **Lag** is the gap between records available in Kafka and a consumer's saved position. Low lag can mean the consumer enqueued everything successfully while payment workers stopped making progress. Track the age of the oldest unpublished outbox row, consumer lag, and the age of the oldest pending order by workflow step. Together they tell you whether to investigate the relay, the consumer, or a downstream operation.

An outbox lets PostgreSQL absorb a broker outage; it does not give you an unlimited queue. During a long outage, new orders consume storage, and recovery traffic competes with live checkout for database connections. Bound relay concurrency and network waits. Give checkout its own connection capacity if background work can exhaust the pool. When you cannot safely accept more work, reject new attempts explicitly rather than return `202` for an order you have not committed.

**Key points**
- Claim briefly, publish without database locks, and mark only after acknowledgment.
- A crash between broker acknowledgment and the database mark can cause a duplicate.
- Make workflow creation and downstream operations safe to repeat, and measure waiting work at each boundary.

## What This Order Platform Is NOT

Use the boundaries to decide where to split the system, not to justify a predetermined number of services. A **modular monolith** is one deployable application with internal modules and explicit rules about which module owns and changes each record.

```mermaid
flowchart TD
    SPLIT["Proposed service split"] --> NEED{"Need independent operation?"}
    NEED -->|No| MODULE["One deployable with modules"]
    NEED -->|Yes| OWNER{"Clear data owner?"}
    OWNER -->|No| REDRAW["Redraw the boundary"]
    OWNER -->|Yes| SERVICE["Separate service"]
```
1. Start with a **Proposed service split** and ask **Need independent operation?** Look for a concrete need to deploy, scale, or contain failures independently.
2. If not, choose **One deployable with modules**. Preserve ownership without paying for a network boundary on each interaction.
3. If so, ask **Clear data owner?** If both sides still need to write the same records to do their jobs, **Redraw the boundary** before adding a remote call.
4. If ownership is clear and independent operation pays off, choose **Separate service**. Give it an explicit contract and plan for unavailable callers or dependencies.

### Not One Distributed Transaction

Three successful local commits do not become one all-or-nothing commit. Other clients can observe a stock hold while the order remains `PENDING`. This is a **saga**: a sequence of local operations coordinated to reach a result, with compensating actions where needed. If the business cannot tolerate those intermediate states for a particular invariant, keep the records that enforce it inside one transactional boundary.

### Not Event Sourcing

**Event sourcing** stores state changes as the authoritative record and reconstructs current state from those changes. Here, `orders.status` is authoritative for order status. `OrderPlaced` tells other code that placement occurred; it is not sufficient to rebuild the order's later history. Retaining broker records or outbox rows for troubleshooting does not change which record owns the truth.

### Not a Requirement to Run Every Spring Cloud Component

Service discovery, an edge gateway, and centralized configuration solve operational problems. None can make a database write and broker send share a commit. If the deployment platform already gives services stable names, adding a separate registry needs its own justification. If one team ships Orders, Inventory, and Payments together and does not need independent scaling or failure isolation, start with modules and keep the ownership rules.

**Key points**
- A saga permits visible intermediate states; it does not extend the checkout transaction.
- The order row owns current order status; the placement event announces one fact.
- Split when independent operation earns its cost and ownership is clear.

## Putting It All Together

For the first end-to-end slice, use one SKU, authorization without capture, and stock holds that are explicitly released or used by a confirmed order. Do not add automatic expiration until you define what happens if a payment is authorized after a hold has expired. For this first slice, keeping a hold while payment is uncertain favors correctness over stock availability. That makes stuck holds an operational issue you must surface.

```mermaid
flowchart TD
    PEND["PENDING"] --> STOCK{"Reservation outcome"}
    STOCK -->|Unavailable| REJECT["REJECTED"]
    STOCK -->|Unknown| CHECKSTOCK["Reconcile reservation"]
    CHECKSTOCK -->|Check same operation| STOCK
    STOCK -->|Reserved| PAY{"Authorization outcome"}
    PAY -->|Authorized| CONFIRM["CONFIRMED"]
    PAY -->|Declined| RELEASE["Release stock"]
    RELEASE -->|Release recorded| REJECT
    PAY -->|Unknown| CHECKPAY["Reconcile authorization"]
    CHECKPAY -->|Check same operation| PAY
```
1. A committed checkout starts at **PENDING**. The workflow checks **Reservation outcome** before starting payment, so unavailable stock does not lead to an authorization.
2. A definitive unavailable result goes directly to **REJECTED**. An unknown result goes to **Reconcile reservation**, which checks the same operation before returning to **Reservation outcome**. It does not create a second hold.
3. A recorded reservation leads to **Authorization outcome**. A known authorization leads to **CONFIRMED** while that hold is still valid. Confirmation does not mean the funds were captured or the order shipped.
4. A definitive decline goes to **Release stock**. Only when the release is recorded does the workflow go to **REJECTED**. If release has not succeeded, the order remains pending and that step must be retried or repaired.
5. An unknown payment result goes to **Reconcile authorization**. The workflow checks the original operation and returns to **Authorization outcome** when it learns more. Until then, the customer still sees **PENDING**.

Build the acceptance slice first and prove that the order and event either both exist or neither does. Then stop the relay after Kafka acknowledges a send but before the database mark, restart it, and verify that the duplicate does not create another workflow or reset its step. Finally, simulate a provider that records an authorization and drops its reply. The order should stay pending until the original operation can be reconciled, without a second authorization.

Those tests distinguish a design that works on the happy path from one that is recoverable. At each boundary, you should be able to answer three questions from stored evidence: what committed, what is still unknown, and which identifier makes the next attempt safe?

**Key points**
- Confirm only when a valid stock reservation and successful authorization are both known.
- Keep ambiguous outcomes pending and reconcile the original operation.
- Test the gap after a side effect succeeds but before its result is recorded.
