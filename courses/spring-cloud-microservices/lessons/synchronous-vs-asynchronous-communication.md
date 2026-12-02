# Synchronous vs Asynchronous Communication

A customer clicks **Check availability** for two units of `MUG-42`. The Order API asks Inventory whether two units are available. It needs the result before it can give a stock answer. If Inventory takes 800 milliseconds and Order is still waiting, the customer waits at least that long. If Order times out first, it can report that availability is unknown.

The team used the same approach for **Place order**. After saving the order, the API called the service that sends confirmation email and waited for it to reply. When that service slowed down, customers stared at a spinner even though their orders were already saved.

The team changed the order flow. The Order API still waits for the database to confirm the save, but it records the need to send a confirmation in the same database transaction. A transaction makes those two writes succeed or fail together. The API returns an order ID without waiting for email.

A separate process now reads that saved work and sends it through Apache Kafka, a service that stores messages for other processes to read. The email service can be down when the order is placed. When it comes back, it can read messages that are still stored. An order being accepted and its email being sent are now two distinct outcomes.

**Communication is synchronous when the caller needs the other side’s result before it can continue, and asynchronous when the caller can continue after handing off work without waiting for that work’s result.**

## Decide What Has to Wait

Start with the promise you make to the caller. `GET /availability/MUG-42?quantity=2` promises an answer about two mugs. In this design, Inventory owns that answer, so Order calls Inventory before it can finish the request. If Inventory cannot answer, the right result is “availability unknown,” not “out of stock.” A failed lookup gives you no evidence about the stock count.

`POST /orders` makes a different promise in this example: it creates an order in the `ACCEPTED` state and records that a confirmation is owed. It does not promise that the mugs are reserved or that an email has arrived. Because the order resource exists when the request finishes, `201 Created` with a `Location` header is appropriate. Use `202 Accepted` when the request has been accepted for processing but the operation it requests has not finished. Neither status code proves that work was saved; the implementation must earn that promise.

```mermaid
flowchart TD
    Start["What does the response promise?"]
    Stock["A current availability answer"]
    Ask["Ask Inventory and wait"]
    Order["An accepted order"]
    Save["Save the order and owed work"]
    Reply["Return the order ID"]
    Start --> Stock
    Start --> Order
    Stock --> Ask
    Order --> Save
    Save --> Reply
```
1. **What does the response promise?** Start with what the caller needs to know after this request, not with the transport you want to use.
2. **A current availability answer** requires a result from the service that owns the stock count.
3. **Ask Inventory and wait** makes the Inventory result part of the customer’s request. Even a successful check describes stock at the time of the check; it does not reserve it.
4. **An accepted order** requires a saved order and a saved obligation to send confirmation, not a successful email.
5. **Save the order and owed work** commits both records together so a restart cannot leave a successful order without its corresponding work record.
6. **Return the order ID** lets the customer proceed after that commit, without waiting for any downstream email processing.

The transport does not decide which design you have. An HTTP call can start asynchronous work if the endpoint returns after recording the request. A Kafka message can be part of a synchronous exchange if the caller sends it and waits for a reply message before responding. Ask what the response depends on. The operations that have to finish before the response form its *critical path*.

Asynchronous work also needs a contract. An *event* is a message about something that already happened, such as `OrderAccepted`. A *command* asks a recipient to do something, such as `SendConfirmation`. In this lesson, Order publishes the fact that it accepted an order. The notification service decides that this fact calls for an email. If Order instead needed a named service to perform a specific action and report its outcome, a command would express that intent more clearly.

**Key points**
- Put work on the critical path only when the response depends on its result.
- Treat “unknown” as a different outcome from “no.”
- State exactly what has finished when you return `201 Created` or `202 Accepted`.

## Build Both Paths in Spring

Both applications use Spring Boot’s `spring-boot-starter-jdbc` and `spring-boot-starter-kafka`, plus the PostgreSQL JDBC driver. Add `spring-boot-starter-webmvc` and `spring-boot-starter-restclient` to Order, which hosts the Inventory HTTP client and order endpoint. Run the notification listener in a separate application with its own data source. Jakarta types are not needed for this example.

These are the essential Order configuration values. `inventory.base-url` is an application-defined setting. The HTTP example uses an explicitly configured JDK client rather than relying on whichever HTTP client library happens to be on the classpath. The Kafka example assumes that `orders.accepted` has already been created. For a local single-broker setup, `acks: all` still means only one broker can acknowledge the write; it does not make a one-broker cluster redundant.

```yaml
inventory:
  base-url: http://localhost:8081
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: ${ORDERS_DB_USER}
    password: ${ORDERS_DB_PASSWORD}
  kafka:
    bootstrap-servers: localhost:9092
    producer:
      acks: all
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
```

### Ask Inventory for an Answer

This class expects Inventory to return JSON such as `{"available":true}`. Use a positive quantity and a valid SKU at the API boundary. For the normal `200` response, the client returns the decoded answer. An HTTP error, I/O failure, or missing response body is not equivalent to `available: false`.

```java
package com.example.orders;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Objects;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
public class InventoryClient {

    private final RestClient restClient;

    public InventoryClient(
            RestClient.Builder builder,
            @Value("${inventory.base-url}") String baseUrl) {
        HttpClient httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(150))
                .build();
        JdkClientHttpRequestFactory requestFactory =
                new JdkClientHttpRequestFactory(httpClient);
        requestFactory.setReadTimeout(Duration.ofMillis(400));
        this.restClient = builder.baseUrl(baseUrl)
                .requestFactory(requestFactory)
                .build();
    }

    public Availability check(String sku, int quantity) {
        return Objects.requireNonNull(restClient.get()
                .uri("/availability/{sku}?quantity={quantity}", sku, quantity)
                .retrieve()
                .onStatus(status -> status.value() != 200 && !status.isError(),
                        (request, response) -> {
                            throw new IllegalStateException(
                                    "Unexpected Inventory status: " + response.getStatusCode());
                        })
                .body(Availability.class));
    }

    public record Availability(boolean available) {}
}
```

The 150 and 400 millisecond settings are illustrative, not a measured recommendation or a complete end-to-end deadline. Decide how the caller should see a failed check: for example, translate a dependency timeout into a `504 Gateway Timeout` rather than manufacturing an availability answer. Keep the exception-to-HTTP mapping at the boundary that owns that public contract.

### Save the Order Before Promising Success

An *outbox* is a database table that durably records messages to publish and can retain rows after publication. Here the row stores the event ID and an order reference. The relay joins to `orders` to get the customer ID. If that value can change, store its event-time value in the outbox so retries publish the same event data. Run this schema as a database migration before serving traffic. The example’s `orders` table is deliberately small; it models acceptance, not pricing, payment, or fulfillment.

```sql
CREATE TABLE orders (
    order_id uuid PRIMARY KEY,
    customer_id uuid NOT NULL,
    status text NOT NULL
);

CREATE TABLE order_outbox (
    event_id uuid PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES orders (order_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz
);

CREATE INDEX order_outbox_pending_idx
    ON order_outbox (created_at, event_id)
    WHERE published_at IS NULL;
```

The wrong way is to save the order and start a best-effort publish without storing a record of that publish. This comparison class is not registered as a Spring bean. Assume `accept` runs without an enclosing transaction: if PostgreSQL commits the insert and the process exits before Kafka accepts the message, the order survives but the confirmation work can vanish.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.core.KafkaTemplate;

public class DirectPublishOrderAcceptance {

    private final JdbcClient jdbc;
    private final KafkaTemplate<String, String> kafka;

    public DirectPublishOrderAcceptance(
            JdbcClient jdbc, KafkaTemplate<String, String> kafka) {
        this.jdbc = jdbc;
        this.kafka = kafka;
    }

    public UUID accept(UUID customerId) {
        UUID orderId = UUID.randomUUID();
        jdbc.sql("""
                INSERT INTO orders (order_id, customer_id, status)
                VALUES (:orderId, :customerId, 'ACCEPTED')
                """)
                .param("orderId", orderId)
                .param("customerId", customerId)
                .update();

        // A process exit here can leave a saved order with no event.
        UUID eventId = UUID.randomUUID();
        kafka.send("orders.accepted", orderId.toString(),
                eventId + "," + orderId + "," + customerId);
        return orderId;
    }
}
```

The right way for this promise is to insert both rows in one transaction. The controller calls a separate Spring bean, so the call crosses the transaction proxy. A *proxy* is an object Spring puts in front of the service to begin and finish the transaction around the call.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderAcceptance {

    private final JdbcClient jdbc;

    public OrderAcceptance(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public UUID accept(UUID customerId) {
        UUID orderId = UUID.randomUUID();

        jdbc.sql("""
                INSERT INTO orders (order_id, customer_id, status)
                VALUES (:orderId, :customerId, 'ACCEPTED')
                """)
                .param("orderId", orderId)
                .param("customerId", customerId)
                .update();

        // Save the publication obligation in the same transaction.
        jdbc.sql("""
                INSERT INTO order_outbox (event_id, order_id)
                VALUES (:eventId, :orderId)
                """)
                .param("eventId", UUID.randomUUID())
                .param("orderId", orderId)
                .update();

        return orderId;
    }
}
```

```java
package com.example.orders;

import java.net.URI;
import java.util.UUID;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderAcceptance acceptance;

    public OrderController(OrderAcceptance acceptance) {
        this.acceptance = acceptance;
    }

    @PostMapping("/orders")
    public ResponseEntity<AcceptedOrder> place(@RequestBody PlaceOrder request) {
        UUID orderId = acceptance.accept(request.customerId());
        return ResponseEntity.created(URI.create("/orders/" + orderId))
                .body(new AcceptedOrder(orderId, "ACCEPTED"));
    }

    public record PlaceOrder(UUID customerId) {}

    public record AcceptedOrder(UUID orderId, String status) {}
}
```

A successful response includes the order ID and `ACCEPTED`. A constraint failure on either insert prevents both rows from committing. The example omits the order lookup endpoint, request validation, and authentication; in a real service, implement the resource named by `Location` and obtain or authorize the customer identity rather than trusting an arbitrary ID from the request.

```mermaid
flowchart TD
    Request["POST /orders"]
    Service["OrderAcceptance"]
    InsertOrder["Insert orders row"]
    InsertEvent["Insert order_outbox row"]
    Commit["Commit in PostgreSQL"]
    Created["201 Created"]
    Request --> Service
    Service --> InsertOrder
    InsertOrder --> InsertEvent
    InsertEvent --> Commit
    Commit --> Created
```
1. **POST /orders** enters the controller, which extracts the customer ID and calls **OrderAcceptance**.
2. **OrderAcceptance** runs inside the transaction started by Spring for that service call.
3. **Insert orders row** stores the new order and its `ACCEPTED` state.
4. **Insert order_outbox row** saves a stable event ID and links it to the order. Both writes still belong to the same transaction.
5. **Commit in PostgreSQL** makes the two rows visible to other transactions together. If the service fails before commit, the success path in the diagram stops.
6. **201 Created** is built by the controller after the service call returns through the proxy. No Kafka call is needed on this path.

**Key points**
- A synchronous availability check returns a result or exposes a failure; it never guesses.
- The order and outbox row must commit together before the endpoint reports success.
- Scheduling a send or ignoring its future does not create a recoverable handoff.

## Under the Hood

### From `body` to the Availability Result

At application startup, Spring creates `InventoryClient`. Its constructor builds a `RestClient` with a `JdkClientHttpRequestFactory`, which adapts the JDK’s `HttpClient` to Spring’s HTTP client API. The resulting client can be reused for many requests. Constructing it does not ask Inventory about a product.

At run time, `get()` and `uri(...)` describe the request. `retrieve()` gives the caller a response specification; `.body(Availability.class)` is the terminal operation that needs the actual response. The request factory creates a Spring `ClientHttpRequest` backed by the JDK client. It is the request execution, not constructing the URI, that starts network I/O.

```mermaid
sequenceDiagram
    participant Order as InventoryClient
    participant Rest as RestClient
    participant Req as ClientHttpRequest
    participant Jdk as HttpClient
    participant Inv as Inventory
    Order->>Rest: Read body as Availability
    Rest->>Req: Execute request
    Req->>Jdk: Send HTTP request
    Jdk->>Inv: GET availability
    Inv-->>Jdk: HTTP status and body
    Jdk-->>Req: Return HTTP response
    Req-->>Rest: Expose status and body
    Rest-->>Order: Return Availability
```
1. **InventoryClient** calls **RestClient** to read the body as `Availability`. On this path, the calling thread cannot return an answer until it gets a result or an error.
2. **RestClient** asks **ClientHttpRequest** to execute the request through Spring’s HTTP abstraction.
3. **ClientHttpRequest** uses **HttpClient** to send the configured HTTP request.
4. **HttpClient** sends the availability GET to **Inventory**, reusing a suitable connection when possible or establishing one as needed. Inventory performs its own request handling.
5. **Inventory** writes an HTTP status and body back to **HttpClient**. The status says whether the request succeeded; a successful body carries the availability answer.
6. **HttpClient** returns an HTTP response to **ClientHttpRequest**. The body can still need to be read from its stream.
7. **ClientHttpRequest** exposes the response status and body to **RestClient**. `retrieve()` uses status handling that treats HTTP error responses as exceptions by default.
8. **RestClient** uses an HTTP message converter to decode the successful JSON response and returns `Availability` to **InventoryClient**. Network failures, status errors, and decoding failures take exception paths instead.

A parked thread need not burn CPU while it waits. It can still represent an unfinished request, a connection, and memory retained until the request completes. Virtual threads make many waiting Java threads cheaper; they do not make Inventory answer sooner or remove limits on sockets, database connections, and downstream capacity.

### From the Committed Row to the Listener

For the asynchronous path, assume Boot configures a JDBC transaction manager for the Order data source. At startup, Spring builds a service proxy using transaction metadata from `@Transactional`. When the controller calls `accept`, Spring’s `TransactionInterceptor` starts a transaction through the manager. The manager makes the transaction’s JDBC connection available to the request thread. `JdbcClient` uses Spring’s JDBC infrastructure to execute both parameterized statements on that connection. On success, the transaction manager commits before the proxy returns the order ID to the controller. With Spring’s default rollback rules, an unchecked `DataAccessException` from a failed statement rolls the transaction back.

A *relay* is the process that reads committed outbox rows and publishes them. This minimal relay processes one row per scheduled run and runs as a single instance. Enable Spring scheduling with `@EnableScheduling` in the application that hosts it. It uses a bounded wait for the send future *on the relay thread*. That is deliberate: the relay can act as soon as the outbox row commits, whether or not the HTTP response has been sent. The relay needs a broker acknowledgment before it can mark the row published; the HTTP request does not.

```java
package com.example.orders;

import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class OrderOutboxRelay {

    private final JdbcClient jdbc;
    private final KafkaTemplate<String, String> kafka;

    public OrderOutboxRelay(JdbcClient jdbc, KafkaTemplate<String, String> kafka) {
        this.jdbc = jdbc;
        this.kafka = kafka;
    }

    @Scheduled(fixedDelay = 250)
    public void publishNext()
            throws InterruptedException, ExecutionException, TimeoutException {
        var pending = jdbc.sql("""
                SELECT outbox.event_id, outbox.order_id, orders.customer_id
                FROM order_outbox outbox
                JOIN orders ON orders.order_id = outbox.order_id
                WHERE outbox.published_at IS NULL
                ORDER BY outbox.created_at, outbox.event_id
                LIMIT 1
                """)
                .query((row, rowNumber) -> new PendingOrder(
                        row.getObject("event_id", UUID.class),
                        row.getObject("order_id", UUID.class),
                        row.getObject("customer_id", UUID.class)))
                .optional();

        if (pending.isEmpty()) {
            return;
        }

        PendingOrder event = pending.orElseThrow();
        String payload = event.eventId() + "," + event.orderId()
                + "," + event.customerId();

        // Mark published only after the broker acknowledges the send.
        kafka.send("orders.accepted", event.orderId().toString(), payload)
                .get(2, TimeUnit.SECONDS);

        jdbc.sql("""
                UPDATE order_outbox
                SET published_at = now()
                WHERE event_id = :eventId
                """)
                .param("eventId", event.eventId())
                .update();
    }

    private record PendingOrder(UUID eventId, UUID orderId, UUID customerId) {}
}
```

A Kafka *topic* is a named stream of records. A *partition* is one ordered log within a topic; an *offset* is a record’s position within that partition. With the default partitioning behavior and an unchanged partition count, using the order ID as the key routes records for that order to the same partition. This gives you an ordering scope, not an ordering guarantee across all orders or a fix for publishers that send events in the wrong order.

The notification application uses a *consumer group*, a set of consumers that share the work of reading a topic. Give it its own database. The following listener writes to a persistent `confirmation_jobs` table in that database. The table is a queue of work to perform, not proof that email was delivered.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    consumer:
      enable-auto-commit: false
      auto-offset-reset: earliest
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
    listener:
      ack-mode: record
```

```sql
CREATE TABLE confirmation_jobs (
    event_id uuid PRIMARY KEY,
    order_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    queued_at timestamptz NOT NULL DEFAULT now()
);
```

```java
package com.example.notifications;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
public class OrderAcceptedListener {

    private final JdbcClient jdbc;

    public OrderAcceptedListener(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @KafkaListener(topics = "orders.accepted", groupId = "notifications")
    public void receive(String payload) {
        String[] fields = payload.split(",", -1);
        if (fields.length != 3) {
            throw new IllegalArgumentException("Expected three order event fields");
        }

        jdbc.sql("""
                INSERT INTO confirmation_jobs (event_id, order_id, customer_id)
                VALUES (:eventId, :orderId, :customerId)
                ON CONFLICT (event_id) DO NOTHING
                """)
                .param("eventId", UUID.fromString(fields[0]))
                .param("orderId", UUID.fromString(fields[1]))
                .param("customerId", UUID.fromString(fields[2]))
                .update();
    }
}
```

The three comma-separated UUIDs keep the mechanics visible. A shared production contract should give fields names and define which changes old readers can tolerate. This listener assumes a normal auto-commit JDBC data source and no surrounding database transaction, so a successful insert is committed before it returns.

```mermaid
sequenceDiagram
    participant Db as Order DB
    participant Relay as Relay
    participant Kafka as Kafka
    participant Listener as Listener container and method
    participant Jobs as Notification DB
    par Relay publication
        Relay->>Db: Find pending row
        Db-->>Relay: Return event fields
        Relay->>Kafka: Send keyed record
        Kafka-->>Relay: Acknowledge write
        Relay->>Db: Mark row published
    and Independent consumption
        Listener->>Kafka: Fetch records through KafkaConsumer
        Note over Kafka,Listener: This event can be fetched once it is readable in Kafka.
        Kafka-->>Listener: Supply readable record
        Listener->>Jobs: Insert job if absent
        Jobs-->>Listener: Confirm committed insert or no-op
        Listener->>Kafka: Container commits next offset after method returns
    end
```
1. **Relay** queries **Order DB** for one pending row. The scheduled thread is independent of the servlet request thread.
2. **Order DB** returns the committed event fields, including the stable ID used on every publication attempt.
3. **Relay** passes a keyed record to **Kafka** through `KafkaTemplate`. The underlying `KafkaProducer` serializes the fields into bytes and can batch records for its background sender. The send call itself can also block while waiting for metadata or buffer space; the two-second future wait only starts after `send` returns.
4. **Kafka** appends the record to a partition log and acknowledges the write according to the producer’s acknowledgment setting. That completes the publish future successfully, not the notification job.
5. **Relay** marks the row published in **Order DB**. If it stops after the append but before the update, another attempt can send the same event ID again.
6. **Listener** represents the Spring Kafka listener container and the method it calls. The container’s consumer thread polls **Kafka** using `KafkaConsumer.poll(...)`. This can happen independently of the relay’s database update.
7. **Kafka** returns a record to **Listener**. Spring calls `receive` with its string value.
8. **Listener** asks **Notification DB** to insert a job, or do nothing if that event ID already exists. The primary key makes the check and insert one database operation.
9. **Notification DB** confirms SQL success to **Listener**. The method can now return; an eventual mail sender is outside this sample.
10. **Listener** commits the next offset to **Kafka** on the normal success path with record acknowledgment mode. If the job commit succeeds but the offset commit does not, the record can be read again without creating another job.

### See It Yourself

Set breakpoints in `JdkClientHttpRequestFactory.createRequest`, `TransactionInterceptor.invoke`, and the two application methods `OrderOutboxRelay.publishNext` and `OrderAcceptedListener.receive`. First, use a test or temporary Order endpoint to invoke `InventoryClient.check(...)` against a running Inventory service or stub. The sample does not include an Order availability endpoint. Then stop the relay before it sends and submit an order while using a debugger suspension policy that pauses only the relay thread. The order request can still return `201`.

```sql
SELECT event_id, order_id, created_at, published_at
FROM order_outbox
ORDER BY created_at DESC
LIMIT 5;
```

The new row has a null `published_at` while the relay is paused. After the relay marks it published, look up the same `event_id` in `confirmation_jobs` on the notification database. The two changes need not appear at the same time. To watch a repeat publication, stop the relay after the future returns but before the update, then restart it. The same event ID may appear again in Kafka; the job table still permits only one row for that ID.

**Key points**
- Constructing the HTTP client is startup work; executing the request and reading the response are run-time work.
- The transaction proxy commits before the controller reports that the order exists.
- Broker acknowledgment, job insertion, and offset commit are three distinct operations.

## What Asynchronous Communication Is NOT

### Not a Threading Annotation

Changing a Java method to run on an executor can let the caller proceed. An *executor* is a local facility for scheduling tasks on threads. Its in-memory queue is not a record of obligations that survives a process exit. Use local scheduling for work you can safely lose, or have it pick up work already saved somewhere persistent, as the relay does here.

The design does not require every operation to be nonblocking. The order request waits for PostgreSQL. The relay waits for Kafka. The listener waits for its own database. The benefit is that the *customer’s request* does not wait for those last two operations.

### Not Unlimited Capacity

A queue moves waiting from the customer request into stored work. A *backlog* is work that has arrived but has not yet been processed. If orders arrive faster than the relay publishes or faster than notifications can handle them, some customers will wait longer for confirmation. Increasing Kafka capacity does not fix a slow relay whose pending rows are still in PostgreSQL.

```mermaid
flowchart TD
    Intake["Accepted orders"]
    Pending["Pending outbox rows"]
    Broker["Kafka records"]
    Jobs["Confirmation jobs"]
    Delivery["Email delivery"]
    Intake --> Pending
    Pending --> Broker
    Broker --> Jobs
    Jobs --> Delivery
```
1. **Accepted orders** add new work whenever a customer’s order commits.
2. **Pending outbox rows** accumulate if the relay cannot publish at the arrival rate. Measure how long the oldest row has remained unmarked using its `created_at`, which this schema sets to the transaction start time. An unmarked row may already be in Kafka if the relay has not recorded publication.
3. **Kafka records** accumulate unread work when the notification group falls behind. *Consumer lag* is the distance, measured in offsets, between the group’s committed read position and the partition’s end.
4. **Confirmation jobs** accumulate if the system saves jobs faster than the mail sender handles them. Kafka lag can look healthy while these jobs pile up.
5. **Email delivery** depends on the sender and its provider. If the provider slows down or throttles requests, adding consumers upstream does not make delivery faster.

The one-row relay makes the cost concrete: every run waits for the previous run to finish, pauses 250 milliseconds, and then handles at most one more row. It is for learning, not high traffic. Do not deploy multiple copies of this relay unchanged: they can all select the same row. A production relay needs a way to assign work exclusively, bound the amount of work in progress, and retry or quarantine rows that keep failing. In this sample, a failing oldest row can delay every row behind it. Monitor the age of pending work instead of waiting for a support ticket.

### Not Exactly-Once Business Effects

A relay can time out waiting for an acknowledgment after Kafka has already stored the record. It cannot tell “nothing was written” from “the write succeeded but I did not get the reply.” Retrying preserves the chance of delivery, but can repeat the event. *Idempotency* means repeating an operation with the same identity does not create another business effect. Here, the unique `event_id` makes inserting a job idempotent; a new event ID on each retry would defeat it.

The guarantee stops at the table. A mail worker can send a message and crash before recording that it sent it. The unique job row alone cannot prevent a second email; use a stable provider idempotency key if the provider offers that guarantee, or design for possible duplicates. The same ambiguity exists on the synchronous side: if the order commits but the HTTP response is lost, resubmitting `POST /orders` creates a second order in this sample. To handle that case, store a client-supplied request identity with the order and return the existing outcome on a matching retry.

**Key points**
- Running work on another thread does not make the handoff durable.
- Watch the age and size of work at each stage, including stages outside Kafka.
- Deduplicate a specific business effect with a stable identity; do not promise exactly-once email.

## Putting It All Together

Use synchronous communication for the availability screen because its answer depends on Inventory. Set a time budget that leaves room for your own service to respond. If Inventory keeps missing that budget, avoid treating retries as free: each repeat adds traffic to a service already struggling. Decide how much concurrent downstream work you can afford, and return a clear failure rather than making every customer wait indefinitely.

Use asynchronous communication for confirmation because the order can be accepted before the email is sent. The Order database is the first durable handoff; Kafka may be unavailable while it happens. That does not mean Order should keep accepting traffic indefinitely during an outage. If pending work grows beyond what you can recover within your delivery commitments, you need an explicit intake policy rather than an ever-growing table.

```mermaid
flowchart TD
    Check["Check availability"]
    Inventory["Wait for Inventory"]
    Answer["Answer or report unknown"]
    Place["Place order"]
    Commit["Commit order and outbox"]
    Accepted["Return 201 Created"]
    Notify["Process confirmation separately"]
    Check --> Inventory
    Inventory --> Answer
    Place --> Commit
    Commit --> Accepted
    Commit --> Notify
```
1. **Check availability** is a request for information that the Order service does not own.
2. **Wait for Inventory** puts the remote answer on that request’s critical path, so the call needs a time budget.
3. **Answer or report unknown** distinguishes an actual stock result from a dependency that failed to answer.
4. **Place order** is a request to create an order, not a request to prove that email was delivered.
5. **Commit order and outbox** establishes both the order state and the obligation to notify. If the commit fails, neither successful branch follows.
6. **Return 201 Created** tells the caller which order now exists. It does not signal anything about the notification pipeline.
7. **Process confirmation separately** starts from the same committed state, not from delivery of the HTTP response. The relay may see the row before the customer receives `201`, or much later.

Verify the promises at the failure boundaries. Slow Inventory and confirm that the API does not return `available: false` for a timeout. Stop Kafka and confirm Order still saves a pending row with each accepted order as long as PostgreSQL can commit. Restore Kafka and check that pending rows drain. Deliver the same event twice and verify that the notification database contains one job for that event ID. These checks tell you more about the design than a successful end-to-end run alone.

Do not add Kafka simply to avoid a short function call or to make a design look distributed. If the operation needs a remote result immediately, a bounded synchronous call is often the clearest starting point. If only one application needs to process deferred work, a persistent database queue may be enough. A broker earns its place when independent services need to consume work at their own pace, and when your team is prepared to operate the storage, delivery, and recovery paths that come with it.

**Key points**
- Wait for results that the response must contain; durably hand off work it need not wait for.
- Document what each success response proves and what it leaves unfinished.
- Test slow dependencies, interrupted publication, and repeated delivery before relying on the design.
