# Building an Order Platform: Implementation

A customer orders two bags of coffee. The checkout service saves the order, then asks the inventory service to reserve the bags. Inventory commits the reservation, but the connection drops before checkout sees the reply. The customer gets an error. Checkout knows the request failed to return; it does not know whether the reservation failed.

Retrying the entire checkout is worse. It can create a second order, and a second reservation may succeed if enough coffee remains. Reversing the calls only changes which service can be left with work the other service knows nothing about.

In the implementation we want, checkout first saves the order as `PENDING`. It also saves a durable instruction to request a reservation. Both writes commit in one PostgreSQL transaction, an all-or-nothing unit of database work. Checkout can now return an order ID even if the message broker is down.

A background publisher sends the instruction to Kafka, a broker that retains records so consumers can read them independently. Inventory reserves the bags or rejects the request, then records an outcome for its own publisher to send back. Checkout applies that outcome. If any message arrives twice, the service recognizes it and does not repeat the business change.

**A transactional outbox is a database table of outgoing messages written in the same transaction as the business change that produces them.**

## Choose the Commit Boundaries

Let’s build one complete path: accept a single-SKU order, reserve stock, and move the order to `CONFIRMED` or `REJECTED`. A SKU identifies a product variant in inventory. Here, `CONFIRMED` means stock was reserved; it says nothing about payment or shipment. Keeping that meaning narrow makes it possible to test the entire state change without inventing the rest of checkout.

Order owns the purchase request and its status. Inventory owns available units. Each service has its own PostgreSQL database and credentials. Order cannot read the stock table or write a reservation. That constraint is useful: it makes every decision about stock go through the code that can update stock safely.

```mermaid
flowchart LR
    C["Customer"] -->|"Submit order"| O["Order"]
    O -->|"Save order and request"| OD["Order database"]
    O -->|"Publish request"| K["Kafka"]
    K -->|"Deliver request"| I["Inventory"]
    I -->|"Save decision and outcome"| ID["Inventory database"]
    I -->|"Publish outcome"| K
    K -->|"Deliver outcome"| O
    O -->|"Return 202 with status URL after commit"| C
    C -->|"Request current status separately"| O
    O -->|"Read current status"| OD
    O -->|"Return status"| C
```

1. **Customer** submits a SKU and quantity to **Order**, along with a key that identifies the checkout attempt.
2. **Order** saves a pending order and an outgoing reservation request in the **Order database**. They either both commit or both roll back. After commit, **Order** can return `202 Accepted` with the status URL without waiting for the publication or outcome below.
3. A publisher in **Order** reads the committed request and sends it to **Kafka**. Kafka need not be available for step 2.
4. **Kafka** delivers the request to **Inventory**. Delivery can happen more than once.
5. **Inventory** commits its decision and the corresponding outgoing outcome in the **Inventory database**. The outcome is durable before Inventory acknowledges processing.
6. A publisher in **Inventory** sends the outcome to **Kafka**.
7. **Kafka** delivers the outcome to **Order**. Order uses the order ID to update the pending order.
8. When asked for status, **Order** reads the current state from the **Order database**, not from Kafka or Inventory.
9. **Order** returns that state to **Customer**. `PENDING` is a valid answer while the outcome is still in flight.

An idempotency key is a caller-chosen identifier reused for retries of the same operation. We scope it to a customer. If the original HTTP response is lost, the customer can send the same key, SKU, and quantity and recover the same order ID. Reusing a key for different input returns `409 Conflict`; silently returning the old order would hide a client bug.

There is a separate identity for each outgoing message. The order ID identifies the purchase throughout the workflow. The message ID identifies a particular request or outcome, including every redelivery of that message. Those are different jobs: using the order ID as a universal deduplication key would make the first message for an order suppress other legitimate messages for it.

**Key points**
- In this API, Order returns `202 Accepted` only after the order is durable; it does not promise that stock is reserved.
- Each service changes its own database; messages carry decisions across the boundary.
- A checkout key identifies a client attempt, while a message ID identifies one outgoing message.

## Implement the Happy Path

Use two Spring Boot applications and a small shared Java module for the wire contract and database helper. A wire contract is the shape and meaning of the data sent between processes. Both applications need `spring-boot-starter-jdbc`, `spring-boot-starter-kafka` (it brings `spring-kafka` and Boot's Kafka auto-configuration), the PostgreSQL JDBC driver, and `spring-boot-starter-jackson`. Order also needs `spring-boot-starter-webmvc`. Use Boot’s dependency management. The shared module needs Jackson 3 databind, Spring JDBC, Spring Kafka, and the Spring Context and Spring Beans APIs on its compile classpath. Use Boot’s dependency management for the shared module too. Put each public type in its own file, and put each service’s main class in that service’s package so component scanning does not pick up the other application.

```mermaid
flowchart TD
    P["POST order"] --> W["Order transaction"]
    W -->|"New checkout key"| N["Insert order and outbox row"]
    W -->|"Existing checkout key"| R["Compare stored input"]
    N -->|"Transaction commits"| A["Return 202 with order URL in Location"]
    R -->|"Same input; transaction completes"| A
    R -->|"Changed input"| C["Return 409"]
```

1. **POST order** validates the request and calls **Order transaction** with the checkout key and input.
2. With a new key, **Order transaction** takes the **Insert order and outbox row** path. The database’s unique constraint decides which concurrent request wins.
3. After **Insert order and outbox row**, the service’s transaction commits both records. The controller can then **Return 202 with order URL in Location**.
4. With an existing key, **Order transaction** takes **Compare stored input** instead of creating another request.
5. If the input matches, the transaction completes and the controller can **Return 202 with order URL in Location** using the stored order ID.
6. If the input differs, **Compare stored input** leads to **Return 409**. No outgoing request is added.

### Give the Database the Invariants

An invariant is a rule that must remain true even when requests run concurrently. A unique constraint enforces one order per customer and checkout key. A check constraint prevents negative stock. Run the first SQL block in both databases, the second only in Order, and the third only in Inventory. Treat them as versioned migrations: ordered SQL changes applied once per database before the corresponding application starts.

```sql
CREATE TABLE outbox (
    message_id uuid PRIMARY KEY,
    order_id uuid NOT NULL,
    topic text NOT NULL,
    payload text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz
);

CREATE INDEX outbox_pending_idx ON outbox (created_at, message_id)
    WHERE published_at IS NULL;

CREATE TABLE processed_message (
    message_id uuid PRIMARY KEY,
    processed_at timestamptz NOT NULL DEFAULT now()
);
```

```sql
CREATE TABLE purchase_order (
    order_id uuid PRIMARY KEY,
    customer_id text NOT NULL,
    checkout_key text NOT NULL,
    sku text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    status text NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'REJECTED')),
    UNIQUE (customer_id, checkout_key)
);
```

```sql
CREATE TABLE stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

CREATE TABLE reservation (
    order_id uuid PRIMARY KEY,
    sku text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0)
);

INSERT INTO stock (sku, available) VALUES ('COFFEE-250G', 5);
```

Use two topics, named streams of Kafka records. Provision `reservation-request.v1` and `reservation-outcome.v1` before starting the applications. Each record uses the order ID as its Kafka key, which selects a partition, an ordered subdivision of a topic. With the default key-based partitioning and an unchanged partition count, records for the same order go to the same partition within a given topic. It does not establish an order across the two topics.

```java
package com.example.contract;

import java.util.UUID;

public final class ReservationMessages {

    public static final String REQUEST_TOPIC = "reservation-request.v1";
    public static final String OUTCOME_TOPIC = "reservation-outcome.v1";

    private ReservationMessages() {
    }

    public record Request(UUID messageId, UUID orderId, String sku, int quantity) {
    }

    public record Outcome(UUID messageId, UUID orderId, Boolean reserved) {
    }
}
```

```java
package com.example.contract;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import tools.jackson.databind.ObjectMapper;

public final class MessageRecords {

    private MessageRecords() {
    }

    public static void enqueue(JdbcClient jdbc, ObjectMapper json, UUID messageId,
                               UUID orderId, String topic, Object message) {
        jdbc.sql("""
                INSERT INTO outbox (message_id, order_id, topic, payload)
                VALUES (:messageId, :orderId, :topic, :payload)
                """)
            .param("messageId", messageId)
            .param("orderId", orderId)
            .param("topic", topic)
            .param("payload", json.writeValueAsString(message))
            .update();
    }

    public static boolean recordFirstDelivery(JdbcClient jdbc, UUID messageId) {
        return jdbc.sql("""
                INSERT INTO processed_message (message_id) VALUES (:messageId)
                ON CONFLICT (message_id) DO NOTHING
                """)
            .param("messageId", messageId)
            .update() == 1;
    }
}
```

### Accept the Order

Use `JdbcClient` so the database operations are visible: the unique-key decision is an `INSERT`, not a Java read followed by a write. Under PostgreSQL’s default `READ COMMITTED` isolation, each statement sees a fresh snapshot of committed rows. If a concurrent insert wins the key, our insert waits for its decision; the following `SELECT` can then see the winner. Keep checkout input immutable so the comparison remains meaningful.

```java
package com.example.order;

import com.example.contract.MessageRecords;
import com.example.contract.ReservationMessages;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.ObjectMapper;

@Service
public class OrderService {

    private final JdbcClient jdbc;
    private final ObjectMapper json;

    public OrderService(JdbcClient jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @Transactional
    public UUID place(String customer, String checkoutKey, String sku, int quantity) {
        var orderId = UUID.randomUUID();
        var inserted = jdbc.sql("""
                INSERT INTO purchase_order
                    (order_id, customer_id, checkout_key, sku, quantity, status)
                VALUES (:id, :customer, :key, :sku, :quantity, 'PENDING')
                ON CONFLICT (customer_id, checkout_key) DO NOTHING
                """)
            .param("id", orderId)
            .param("customer", customer)
            .param("key", checkoutKey)
            .param("sku", sku)
            .param("quantity", quantity)
            .update();

        if (inserted == 0) {
            var existing = jdbc.sql("""
                    SELECT order_id, sku, quantity FROM purchase_order
                    WHERE customer_id = :customer AND checkout_key = :key
                    """)
                .param("customer", customer)
                .param("key", checkoutKey)
                .query((row, index) -> new PreviousOrder(
                    row.getObject("order_id", UUID.class),
                    row.getString("sku"), row.getInt("quantity")))
                .single();
            if (!existing.sku().equals(sku) || existing.quantity() != quantity) {
                throw new ResponseStatusException(HttpStatus.CONFLICT,
                    "Checkout key already used for different input");
            }
            return existing.id();
        }

        var request = new ReservationMessages.Request(UUID.randomUUID(), orderId, sku, quantity);
        // This insert participates in the same transaction as the order.
        MessageRecords.enqueue(jdbc, json, request.messageId(), orderId,
            ReservationMessages.REQUEST_TOPIC, request);
        return orderId;
    }

    public String status(String customer, UUID orderId) {
        return jdbc.sql("""
                SELECT status FROM purchase_order WHERE customer_id = :customer AND order_id = :id
                """)
            .param("customer", customer)
            .param("id", orderId)
            .query(String.class)
            .optional()
            .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    private record PreviousOrder(UUID id, String sku, int quantity) {
    }
}
```

The controller below uses a fixed customer so you can run the example locally without bringing up an identity provider. Do not expose this controller as a multi-customer API. In the deployed version, derive the customer ID from the authenticated identity, never from a caller-chosen header.

```java
package com.example.order;

import java.net.URI;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class OrderController {

    private static final String CUSTOMER = "demo-customer";
    private final OrderService orders;

    public OrderController(OrderService orders) {
        this.orders = orders;
    }

    @PostMapping("/orders")
    public ResponseEntity<Void> place(@RequestHeader("Idempotency-Key") String key,
                                      @RequestBody Checkout input) {
        if (key.isBlank() || key.length() > 128 || input.sku() == null
                || input.sku().isBlank() || input.sku().length() > 64
                || input.quantity() < 1 || input.quantity() > 100) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid checkout input");
        }
        var id = orders.place(CUSTOMER, key, input.sku(), input.quantity());
        return ResponseEntity.accepted().location(URI.create("/orders/" + id)).build();
    }

    @GetMapping("/orders/{id}")
    public OrderStatus status(@PathVariable("id") UUID id) {
        return new OrderStatus(id, orders.status(CUSTOMER, id));
    }

    public record Checkout(String sku, int quantity) {
    }

    public record OrderStatus(UUID id, String status) {
    }
}
```

### Decide in Inventory, Then Apply the Outcome

The consumer group is the named set of Kafka consumers that share the work of reading a topic. The Inventory listener runs in the `inventory` group. It records the message ID, makes the stock decision, and writes the outcome in one database transaction. The conditional `UPDATE` is the stock decision: when two orders compete for the last units, PostgreSQL serializes their writes to that row and rechecks the condition for the waiting update. An unknown SKU also updates zero rows and is rejected in this example.

```java
package com.example.inventory;

import com.example.contract.MessageRecords;
import com.example.contract.ReservationMessages;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.ObjectMapper;

@Component
public class ReserveStockListener {

    private final JdbcClient jdbc;
    private final ObjectMapper json;

    public ReserveStockListener(JdbcClient jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @KafkaListener(topics = ReservationMessages.REQUEST_TOPIC, groupId = "inventory")
    @Transactional
    public void reserve(String payload) {
        var request = json.readValue(payload, ReservationMessages.Request.class);
        if (request.messageId() == null || request.orderId() == null
                || request.sku() == null || request.sku().isBlank() || request.quantity() < 1) {
            throw new IllegalArgumentException("Invalid reservation request");
        }
        if (!MessageRecords.recordFirstDelivery(jdbc, request.messageId())) {
            return;
        }

        var reserved = jdbc.sql("""
                UPDATE stock SET available = available - :quantity
                WHERE sku = :sku AND available >= :quantity
                """)
            .param("sku", request.sku())
            .param("quantity", request.quantity())
            .update() == 1; // Check and subtract in one statement.

        if (reserved) {
            jdbc.sql("""
                    INSERT INTO reservation (order_id, sku, quantity)
                    VALUES (:orderId, :sku, :quantity)
                    """)
                .param("orderId", request.orderId())
                .param("sku", request.sku())
                .param("quantity", request.quantity())
                .update();
        }

        var outcome = new ReservationMessages.Outcome(
            UUID.randomUUID(), request.orderId(), reserved);
        MessageRecords.enqueue(jdbc, json, outcome.messageId(), outcome.orderId(),
            ReservationMessages.OUTCOME_TOPIC, outcome);
    }
}
```

Order accepts an outcome only while the order is `PENDING`. A repeated message ID is normal; a new message ID that tries to settle an already settled or missing order is not. Throwing on that second case rolls back the deduplication record too, so the consumer does not register the anomaly as successfully applied.

```java
package com.example.order;

import com.example.contract.MessageRecords;
import com.example.contract.ReservationMessages;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.ObjectMapper;

@Component
public class ReservationOutcomeListener {

    private final JdbcClient jdbc;
    private final ObjectMapper json;

    public ReservationOutcomeListener(JdbcClient jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @KafkaListener(topics = ReservationMessages.OUTCOME_TOPIC, groupId = "order")
    @Transactional
    public void settle(String payload) {
        var outcome = json.readValue(payload, ReservationMessages.Outcome.class);
        if (outcome.messageId() == null || outcome.orderId() == null
                || outcome.reserved() == null) {
            throw new IllegalArgumentException("Invalid reservation outcome");
        }
        if (!MessageRecords.recordFirstDelivery(jdbc, outcome.messageId())) {
            return;
        }
        var updated = jdbc.sql("""
                UPDATE purchase_order SET status = :status
                WHERE order_id = :id AND status = 'PENDING'
                """)
            .param("id", outcome.orderId())
            .param("status", outcome.reserved() ? "CONFIRMED" : "REJECTED")
            .update();
        if (updated != 1) {
            throw new IllegalStateException("Unexpected outcome for order " + outcome.orderId());
        }
    }
}
```

### Publish Committed Rows

The relay is the scheduled job that reads committed outbox rows and publishes them. For this demo, run one relay per database. The relay does not wrap the poll, broker wait, and update in one JDBC transaction. It waits for Kafka’s acknowledgment before marking the row sent. A crash between those two steps yields a duplicate with the same message ID, which the listeners are already equipped to handle.

```java
package com.example.contract;

import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.Scheduled;

public class OutboxRelay {

    private final JdbcClient jdbc;
    private final KafkaTemplate<String, String> kafka;

    public OutboxRelay(JdbcClient jdbc, KafkaTemplate<String, String> kafka) {
        this.jdbc = jdbc;
        this.kafka = kafka;
    }

    @Scheduled(fixedDelay = 500)
    public void publish() {
        var pending = jdbc.sql("""
                SELECT message_id, order_id, topic, payload
                FROM outbox WHERE published_at IS NULL
                ORDER BY created_at, message_id LIMIT 20
                """)
            .query((row, index) -> new PendingMessage(
                row.getObject("message_id", UUID.class),
                row.getObject("order_id", UUID.class),
                row.getString("topic"), row.getString("payload")))
            .list();

        for (var message : pending) {
            try {
                // Do not mark the row published until the broker acknowledges.
                kafka.send(message.topic(), message.orderId().toString(), message.payload())
                    .get(5, TimeUnit.SECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return;
            } catch (ExecutionException | TimeoutException failure) {
                throw new IllegalStateException("Unconfirmed send for " + message.id(), failure);
            }

            jdbc.sql("UPDATE outbox SET published_at = now() WHERE message_id = :id")
                .param("id", message.id())
                .update();
        }
    }

    private record PendingMessage(UUID id, UUID orderId, String topic, String payload) {
    }
}
```

Import the same relay configuration into both applications. Each application gets its own `JdbcClient` and Kafka producer configuration. The JDBC starter and configured data source let Boot supply database transaction infrastructure; there is no Kafka transaction manager in this example.

```java
package com.example.contract;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.EnableScheduling;

@Configuration(proxyBeanMethods = false)
@EnableScheduling
public class RelayConfiguration {

    @Bean
    OutboxRelay outboxRelay(JdbcClient jdbc, KafkaTemplate<String, String> kafka) {
        return new OutboxRelay(jdbc, kafka);
    }
}
```

```java
package com.example.order;

import com.example.contract.RelayConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Import;

@SpringBootApplication
@Import(RelayConfiguration.class)
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }
}
```

```java
package com.example.inventory;

import com.example.contract.RelayConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Import;

@SpringBootApplication
@Import(RelayConfiguration.class)
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

Use this `application.yml` in both apps. Supply service-specific `DB_URL`, `DB_USER`, and `DB_PASSWORD`; use a reachable Kafka address in `KAFKA_BOOTSTRAP_SERVERS`. For example, `DB_URL` can be `jdbc:postgresql://localhost:5432/orders` for Order and `jdbc:postgresql://localhost:5432/inventory` for Inventory. If both apps have a web server on the same machine, give them different `PORT` values. An offset is a position in a Kafka partition. `record` acknowledgment tells the listener container to commit the offset after a successfully processed record, rather than letting Kafka’s consumer auto-commit track polling.

```yaml
server:
  port: ${PORT:8080}
spring:
  datasource:
    url: ${DB_URL}
    username: ${DB_USER}
    password: ${DB_PASSWORD}
  kafka:
    bootstrap-servers: ${KAFKA_BOOTSTRAP_SERVERS:localhost:9092}
    producer:
      acks: all
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
    consumer:
      enable-auto-commit: false
      auto-offset-reset: earliest
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
    listener:
      ack-mode: record
```

**Key points**
- Let unique constraints arbitrate concurrent checkout retries.
- Commit the message ID, inventory decision, and outgoing outcome together.
- Make the status update conditional on the current state.
- Mark an outbox row only after the broker acknowledges the send.

## Under the Hood

The annotations mark three different mechanisms. A transaction proxy wraps a bean and intercepts calls to its transactional methods. A listener container manages Kafka polling and calls the listener. A scheduler invokes the relay without an HTTP request. None of the three moves a database transaction to another thread or into another service.

```mermaid
sequenceDiagram
    participant Web as MVC
    participant C as OrderController
    participant Tx as OrderService proxy
    participant S as OrderService target
    participant TM as JDBC transaction manager
    participant DB as Order database
    participant Relay as Relay
    participant K as Kafka
    Web->>C: Invoke controller with bound arguments
    C->>Tx: Call place
    Tx->>TM: Begin transaction and bind connection
    Tx->>S: Invoke place
    S->>DB: Run both inserts through Spring JDBC
    S-->>Tx: Return order ID
    Tx->>TM: Request commit
    TM->>DB: Commit JDBC connection
    DB-->>TM: Commit succeeds
    TM-->>Tx: Commit completes
    par HTTP response
        Tx-->>C: Return order ID
        C-->>Web: Return 202 with Location
    and Independent relay poll that sees the committed row
        Relay->>DB: Read committed outbox
        DB-->>Relay: Return pending rows
        Relay->>K: Send keyed record
        K-->>Relay: Acknowledge write
        Relay->>DB: Mark row published
    end
```

1. On the servlet request thread, **MVC** invokes **OrderController**, which calls `place` through the **OrderService proxy**.
2. The proxy’s transaction advice delegates to the **JDBC transaction manager** to begin the transaction. The **OrderService target** issues both inserts through Spring JDBC on the same connection.
3. After the target returns its ID, the advice asks the transaction manager to commit the JDBC connection.
4. The **Order database** confirms the commit. A subsequent `READ COMMITTED` query can see both rows.
5. The proxy returns the ID to **OrderController**, which returns `202` with a `Location` header through MVC. A relay poll can see the rows even before the controller returns.
6. On its scheduled thread, **Relay** queries the **Order database** for committed rows with no publication timestamp.
7. The **Order database** returns the pending rows. The read does not make them unavailable to another relay.
8. **Relay** calls `KafkaTemplate.send` with the order ID as key. The Kafka producer sends the record to **Kafka**.
9. **Kafka** acknowledges the write under the configured acknowledgment policy. The send future completes; this does not mean Inventory has run.
10. **Relay** marks the row published in the **Order database** with a separate statement. That final write closes the retry window for this row.

### What Startup Builds

Spring registers the application components and evaluates their annotations when it builds the application context, its registry of managed objects. With transaction management active, eligible beans such as `OrderService` get proxied. The controller receives the proxy, not an independently constructed `OrderService`. This is why a call from the controller crosses transaction advice and a call from one method to another on the same target object does not.

`KafkaListenerAnnotationBeanPostProcessor` detects the listener methods and registers endpoints that describe what topic to read and what method to call. The listener container factory creates containers for those endpoints. A `ConcurrentMessageListenerContainer` manages one or more `KafkaMessageListenerContainer` instances; each child runs a consumer loop. The `ScheduledAnnotationBeanPostProcessor` registers the relay’s fixed-delay task separately. Registration itself does not open a checkout transaction or reserve inventory. Lifecycle startup starts auto-start listener containers during context refresh, so they can process existing records and open inventory transactions before application startup completes. A checkout transaction starts when a request actually invokes the service through its proxy.

### What a Checkout Thread Actually Does

`DispatcherServlet`, Spring MVC’s front controller, dispatches the request to `OrderController`. By the time `place` is called on the service, MVC has bound the idempotency header and deserialized the JSON body. `TransactionInterceptor` wraps the service call. For the JDBC setup shown, `JdbcTransactionManager` obtains a connection and binds its holder to the running thread through Spring’s transaction infrastructure.

`JdbcClient` delegates its named-parameter statements through Spring JDBC. `DataSourceUtils` obtains the connection already bound to the thread, so the order insert and outbox insert use one database transaction. If JSON serialization or the outbox insert throws an unchecked exception, the interceptor rolls back instead of committing the order alone. Returning from the target method is not the commit; the proxy commits before returning to the controller.

### What the Publisher and Consumer Threads Do

On the relay thread, `KafkaTemplate` hands the record to a `KafkaProducer`. The producer buffers records for sending, and its background network thread sends batches to the broker. The relay waits on the future. Canceling the wait or reaching its timeout does not establish whether Kafka wrote the record. That uncertainty is why the retry uses the original payload and message ID.

On the Inventory consumer thread, the container uses `KafkaConsumer.poll` to obtain records and dispatches each one to the listener method. `TransactionInterceptor` opens a new local database transaction on that thread. `processed_message` is a table, not an in-memory cache: two attempts at inserting the same message ID meet at its unique index. Once one transaction commits, the other insert does nothing. If the first rolls back, its insert does not prevent another attempt.

For a successful listener invocation, the JDBC commit completes before control returns to the container and the record is eligible for offset commit. A process can die in that gap. If the group resumes from an offset that has not passed the record and the record is still retained, the consumer can read it again. The committed message ID prevents another business change. If the JDBC transaction rolls back, no deduplication record survives. The container’s error handling decides what happens next; an exception does not guarantee infinite redelivery.

### See It Yourself

Set a breakpoint on `JdbcTransactionManager`’s inherited `DataSourceTransactionManager.doCommit` method and another on the relay’s `kafka.send` line. Use thread-only suspension in the debugger. Stop the Order request at the commit breakpoint and query its database from a separate session. The new order and outbox row are not yet visible. Resume and stop the relay before the send. Both rows are visible, with `published_at` still null.

```sql
SELECT order_id, status FROM purchase_order;
SELECT message_id, order_id, topic, published_at FROM outbox ORDER BY created_at;
SELECT message_id, processed_at FROM processed_message ORDER BY processed_at;
```

Stop Inventory after its listener returns but before the container commits the offset, then restart it. Inspect `stock`, `reservation`, and `processed_message` in the Inventory database. A redelivery should leave one reservation and one stock decrement. Run this with a fresh consumer group state or disposable topics so older records do not obscure which delivery you are observing.

**Key points**
- The checkout connection belongs to the request thread; each listener gets its own local transaction.
- The relay reads committed state on a separate thread and does not hold a database transaction open while waiting for Kafka.
- The gap between a database commit and an offset commit is a normal source of duplicate delivery.

## Design for the Failure Windows

Start with the two directions in which work can get stuck. If Kafka is unavailable, accepted orders and unpublished rows accumulate. If Inventory cannot finish processing, Kafka records accumulate before the consumer’s committed offset. Consumer lag is the distance between that offset and the latest position in a partition. Low lag does not prove checkout is healthy: Kafka cannot count requests that are still in PostgreSQL.

```mermaid
flowchart TD
    P["Order is pending"] --> Q{"Request row has null published_at?"}
    Q -->|"Yes"| R["Inspect relay and producer"]
    Q -->|"No"| L{"Inventory recorded message"}
    L -->|"No"| I["Inspect consumer lag and errors"]
    L -->|"Yes"| O["Inspect inventory outcome outbox"]
    O -->|"Outcome published"| S["Inspect order listener"]
```

1. Start at **Order is pending** with the order ID. Find the corresponding request row and check **Request row has null published_at?**
2. If the row is still unpublished, **Inspect relay and producer**. A null timestamp may mean no send happened or that a send completed without a recorded acknowledgment.
3. If the row is marked published, check **Inventory recorded message** using the request’s message ID in Inventory’s database.
4. If no processing record exists, **Inspect consumer lag and errors**. Inventory may be behind, repeatedly failing, or may already have skipped a failed record under its error policy.
5. If Inventory recorded the message, **Inspect inventory outcome outbox** using the order ID. The decision and outgoing outcome should have committed together.
6. If that outcome was published, **Inspect order listener** for lag, failed processing, or an unexpected state transition.

### Don’t Turn Acknowledgment into a Guess

The wrong relay order is to mark a row published before the send is confirmed. In this SQL, the literal ID stands in for the selected row. If the process dies after this write, the polling query will never pick up that row again.

```sql
UPDATE outbox SET published_at = now()
WHERE message_id = '11111111-1111-1111-1111-111111111111';
-- Wrong: committing this before an acknowledged send can lose the message.
```

The right order is the one in `OutboxRelay`: send, wait, then update the row. That prefers a detectable duplicate to a lost message. The five-second `get` bounds only how long the relay waits on the returned future. It does not bound time spent inside `send` before the future is returned, nor does it cancel broker delivery. Budget the producer’s blocking and delivery time separately when configuring the deployed relay.

### Protect the Queue and the Hot Row

A first-row publishing failure stops the rest of that poll. This is easy to reason about and acceptable for a single demo relay. Under load, a persistent failure on one row can hold up unrelated orders. Before running multiple relays, give workers a way to claim bounded batches, such as short database transactions that assign rows to workers until a lease expires. A lease is a time-limited claim that another worker can take over after a crash. Commit the claim before making network calls. Expired claims can cause duplicates, so keep deduplication even after adding claims.

A popular SKU is another limit. All reservations for it update the same stock row. Adding listener threads can improve throughput across different SKUs but cannot make writes to one row simultaneous. Watch for connection pools filling with transactions waiting on that row. Keep the stock transaction small, and bound consumer concurrency so a burst does not occupy every database connection.

Measure pending outbox count, oldest unpublished age, consumer lag, and age of pending orders. Age answers the customer’s question better than count alone: a queue of recent orders and a queue with one order stuck for an hour need different responses. This query can run against either database:

```sql
SELECT count(*) AS unpublished,
       now() - min(created_at) AS oldest_unpublished_age
FROM outbox
WHERE published_at IS NULL;
```

A record that fails on every attempt, such as invalid JSON, needs a policy other than retrying until the partition stops making progress. Before deploying, distinguish transient failures from invalid input, cap retries, and configure failed-record routing to a dead-letter topic, a topic for records that require investigation. Verify what happens if that routing itself fails. Keep the original message ID during replay so the operation still deduplicates. Choose a retention period for `processed_message` that covers the longest supported replay window; deleting markers while old records can still be replayed removes that protection.

**Key points**
- Monitor unpublished age and pending-order age as well as Kafka lag.
- Keep broker waits outside database transactions.
- Scaling consumers does not remove contention on one stock row.
- Define failure routing and replay retention before relying on automatic offset handling.

## What This Implementation Is NOT

```mermaid
flowchart LR
    F["Failure or feature request"] --> A{"What changed"}
    A -->|"HTTP reply lost"| H["Retry with same checkout key"]
    A -->|"Kafka record redelivered"| K["Deduplicate by message ID"]
    A -->|"Customer cancels"| C["Add a release workflow"]
```

1. Start with **Failure or feature request** and ask **What changed**. A failed response, a redelivered record, and a new customer decision have different meanings.
2. If the **HTTP reply is lost**, **Retry with same checkout key** so Order can return the original order instead of creating another one.
3. If a **Kafka record is redelivered**, **Deduplicate by message ID** in the same database transaction that owns the business effect.
4. If the **Customer cancels**, **Add a release workflow**. A cancellation is a new decision, not a retry or a duplicate of the reservation request.

### Not Exactly-Once Delivery

The broker may deliver again after a consumer crash, and the relay may send again after an ambiguous acknowledgment. What we protect is the committed business effect of one message ID, within the deduplication retention window. Producer settings cannot replace the `processed_message` insert: even a single stored Kafka record can be processed again when the consumer’s offset trails its database commit.

### Not a Distributed Rollback

A reservation that committed in Inventory is not undone by an exception in Order. Cancellation needs compensation, a new business action that reverses a prior action where the business permits it. For this platform, that means releasing a recorded reservation at most once and defining what happens when a release request and reservation outcome cross. Do not add cancellation by letting Order write `CANCELED` and ignoring a later successful outcome; that leaves stock reserved.

### Not a Requirement for Every Checkout

If one application owns orders and stock in one database, a local transaction can save the order and subtract stock together. That design costs less to run and is easier to reason about. Use this split when Inventory must own stock independently and the customer can tolerate a pending state. If checkout requires an immediate answer, this implementation changes the product contract; it is not a drop-in performance improvement.

**Key points**
- A repeated delivery can be harmless without being impossible.
- Releasing stock requires a new decision in Inventory.
- Prefer a single local transaction when ownership and product requirements permit it.

## Putting It All Together

Start both services with fresh databases, the migrations applied, and the two Kafka topics present. Submit a request for two bags. Repeat it with the same key, then change the quantity under that key. Finally, submit a different checkout for four bags. With five units initially available, the first order should eventually confirm and the four-bag order should reject once the first reservation has committed.

```mermaid
flowchart TD
    S["Seed five bags"] --> A["Submit two bags"]
    A --> B["Wait for confirmed"]
    B --> C["Repeat same checkout key"]
    C --> D["Verify same order ID"]
    D --> G["Submit four with the original key"]
    G --> H["Verify 409 Conflict"]
    H --> E["Submit four with new key"]
    E --> F["Verify rejected and three bags remain"]
```

1. **Seed five bags** in the Inventory database so the initial quantity is known.
2. **Submit two bags** under a new key and capture the order location from the accepted response.
3. **Wait for confirmed** by reading the order location. This proves the request and the outcome both completed their path.
4. **Repeat same checkout key** with the original SKU and quantity.
5. **Verify same order ID** in the returned location. Inventory should still show just one reservation for that order.
6. **Submit four with the original key** and **Verify 409 Conflict**. This retry must not queue another reservation request.
7. **Submit four with new key** so Order creates another order rather than treating it as a changed retry.
8. Poll the second order’s status URL until it is `REJECTED`, then **Verify rejected and three bags remain**. Inventory did not make a partial reservation when it could not fill the order.

```bash
base=http://localhost:8080

curl -i -X POST "$base/orders" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: coffee-checkout-101' \
  -d '{"sku":"COFFEE-250G","quantity":2}'

# Paste the Location path returned by the first response.
read -r order_path
curl -i "$base$order_path"

# After the order is CONFIRMED, repeat the original submission.
curl -i -X POST "$base/orders" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: coffee-checkout-101' \
  -d '{"sku":"COFFEE-250G","quantity":2}'

# Same key, different input: expect 409.
curl -i -X POST "$base/orders" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: coffee-checkout-101' \
  -d '{"sku":"COFFEE-250G","quantity":4}'

curl -i -X POST "$base/orders" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: coffee-checkout-102' \
  -d '{"sku":"COFFEE-250G","quantity":4}'
```

```sql
SELECT sku, available FROM stock WHERE sku = 'COFFEE-250G';
SELECT order_id, sku, quantity FROM reservation WHERE sku = 'COFFEE-250G';
```

Finish by interrupting the system at its commit boundaries. Take Kafka offline before submitting a new order: the HTTP endpoint should still accept it, and the outbox row should remain unpublished. Restore Kafka and verify the order settles. Then stop a relay after an acknowledged send but before it marks the row; restart it and verify the published message can arrive again without subtracting stock twice. These checks exercise the design’s promise: work survives interruptions, and repeating delivery does not repeat the reservation.

**Key points**
- Verify the HTTP retry contract separately from Kafka redelivery.
- Exercise successful reservation, insufficient stock, and conflicting key reuse.
- Test process failure between commits, not just exceptions before them.
