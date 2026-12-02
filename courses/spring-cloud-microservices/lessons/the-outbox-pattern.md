# The Outbox Pattern

A warehouse operator reports that order `8a1b` never reached the packing queue. The Orders service returned success, and the order is in PostgreSQL. Fulfillment, which reads order events from Kafka, has nothing to act on.

The Orders service used to save the order and then send an `OrderPlaced` event: a message saying that an order was accepted. A deployment stopped the process between those two steps. PostgreSQL kept the order, but Kafka never received the message. Retrying the request found the existing order and skipped the send.

After the fix, the Orders service saves the order and a row containing the event in the same database transaction. A transaction makes those writes succeed or fail together. The extra row is the durable record that an event still needs to go out.

A separate worker reads those rows, sends their events to Kafka, and records which sends Kafka acknowledged. If the worker stops, another run can pick up the unfinished work. It may send an event twice, but it no longer has to guess which orders needed an event.

**The transactional outbox pattern records a business change and its outgoing event in one local database transaction, then publishes the event separately from the committed record.**

## The Dual-Write Problem

The question is not, “Should I call PostgreSQL or Kafka first?” It is, “What durable evidence of unfinished work exists if the process stops between the calls?” A *dual write* is a change to two systems that can succeed or fail independently. Each system can be working correctly while the pair ends up inconsistent.

```mermaid
flowchart LR
    A["Order request"] --> B["Order commits"]
    B --> C["Process stops"]
    C --> D["Kafka has no event"]
```

1. **Order request** asks the Orders service to accept an order. The service writes the order to PostgreSQL first.
2. **Order commits** means PostgreSQL makes the order visible to other transactions. That commit contains no instruction to contact Kafka.
3. **Process stops** is the gap between the database commit and the Kafka send. There is no durable record of the next instruction.
4. **Kafka has no event** means Fulfillment cannot distinguish this order from one that was never accepted.

Here is the wrong implementation. It uses `JdbcTemplate` to execute SQL and `KafkaTemplate` to send a record. The destination, `orders.placed`, is a Kafka *topic*: a named stream of records. Without a surrounding transaction, this example's successful SQL statement commits before `send` runs.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.core.KafkaTemplate;
import tools.jackson.databind.json.JsonMapper;

public class UnsafeOrderService {

    private final JdbcTemplate jdbc;
    private final KafkaTemplate<String, String> kafka;
    private final JsonMapper json;

    public UnsafeOrderService(
            JdbcTemplate jdbc, KafkaTemplate<String, String> kafka, JsonMapper json) {
        this.jdbc = jdbc;
        this.kafka = kafka;
        this.json = json;
    }

    public void place(UUID orderId) {
        int inserted = jdbc.update("""
                INSERT INTO orders (id, status) VALUES (?, 'PLACED')
                ON CONFLICT (id) DO NOTHING
                """, orderId);
        if (inserted == 0) {
            return;
        }

        OrderPlaced event = OrderPlaced.forOrder(orderId);
        kafka.send(OrderPlaced.TOPIC, orderId.toString(),
                json.writeValueAsString(event)).join(); // Too late to protect the commit.
    }
}
```

Waiting for Kafka's acknowledgment does not close the gap. Nor does adding `@Transactional` around this method: with a database transaction, the send can succeed *before* PostgreSQL commits. If that commit fails, Fulfillment sees an event for an order that does not exist. Sending before or after the commit changes which inconsistency you get; it does not remove the inconsistency.

The outbox changes what you commit. You do not ask PostgreSQL to publish a message. You ask it to save enough information for a worker to publish the exact message later. That information is now subject to the same commit as the order.

**Key points**
- The failure is the missing durable handoff, not the order of two method calls.
- Waiting for Kafka does not make a PostgreSQL write and a Kafka send atomic.
- Commit the business state and the intent to publish together.

## Write the Order and Relay Its Event

Use two tables in the Orders database. `orders` holds business state. `order_outbox` holds the outgoing messages. Each outbox row has a stable `event_id`, an `order_id` for routing, and the serialized `payload`, which is the message body. Store that body at acceptance time; rebuilding it from the order later could accidentally describe a newer state.

```mermaid
flowchart TD
    A["Order request"] --> B["Order transaction"]
    B --> C["Attempt order insert"]
    C -->|One row inserted| D["Insert outbox row"]
    C -->|Zero rows inserted| G["Commit without a new event"]
    C -->|Error| F["Roll back"]
    D -->|Insert succeeds| E["Commit both"]
    D -->|Error| F
```

1. **Order request** enters **Order transaction**, which covers both writes.
2. **Attempt order insert** writes the business row if the ID is new. If the insert affects zero rows, the service returns without inserting an event, and the transaction commits without new writes. An insert error causes a rollback.
3. **Insert outbox row** records the event for a newly inserted order. A successful commit makes both rows visible together. An outbox insert error rolls back the order insert too.

In `src/main/resources/schema.sql`, create the tables and a *partial index*: an index that contains only rows meeting its `WHERE` condition. The worker needs to find unfinished work, not scan the history of successful sends.

```sql
CREATE TABLE IF NOT EXISTS orders (
    id uuid PRIMARY KEY,
    status text NOT NULL
);

CREATE TABLE IF NOT EXISTS order_outbox (
    event_id uuid PRIMARY KEY,
    order_id uuid NOT NULL,
    payload text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    next_attempt_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    failed_attempts integer NOT NULL DEFAULT 0,
    published_at timestamptz
);

CREATE INDEX IF NOT EXISTS order_outbox_pending_idx
    ON order_outbox (next_attempt_at, event_id)
    WHERE published_at IS NULL;
```

For the application, use the Spring Boot `4.2.0` Maven parent, set `java.version` to `25`, and add the `spring-boot-maven-plugin`. Add `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, and `spring-boot-starter-kafka` from `org.springframework.boot`, plus `org.postgresql:postgresql` at runtime. Put each public Java type in its own file under `src/main/java/com/example/orders`.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@SpringBootApplication
@EnableScheduling
@EnableTransactionManagement
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

The event includes its identity so that Fulfillment can recognize a repeated delivery without access to the Orders database. `schemaVersion` identifies the format of the message body, not a revision of the order. That distinction matters when you change the format while old events may still be pending.

```java
package com.example.orders;

import java.util.UUID;

public record OrderPlaced(UUID eventId, UUID orderId, String eventType, int schemaVersion) {

    public static final String TOPIC = "orders.placed";

    public static OrderPlaced forOrder(UUID orderId) {
        return new OrderPlaced(UUID.randomUUID(), orderId, "OrderPlaced", 1);
    }
}
```

The caller supplies the order ID in a `PUT` request. Repeating the same request has the same business effect: if the order exists, the service inserts neither a new order nor a new event. This is *idempotency*. Here it works because the ID is the entire input. If you add a request body, decide what to do when a caller reuses an ID with different contents instead of silently accepting the mismatch.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.jdbc.core.JdbcTemplate;
import tools.jackson.databind.json.JsonMapper;

@Service
public class OrderService {

    private final JdbcTemplate jdbc;
    private final JsonMapper json;

    public OrderService(JdbcTemplate jdbc, JsonMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @Transactional
    public void place(UUID orderId) {
        int inserted = jdbc.update("""
                INSERT INTO orders (id, status) VALUES (?, 'PLACED')
                ON CONFLICT (id) DO NOTHING
                """, orderId);
        if (inserted == 0) {
            return;
        }

        OrderPlaced event = OrderPlaced.forOrder(orderId);
        jdbc.update("""
                INSERT INTO order_outbox (event_id, order_id, payload)
                VALUES (?, ?, ?)
                """, event.eventId(), event.orderId(),
                json.writeValueAsString(event)); // Commits with the order, not with Kafka.
    }
}
```

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderService orders;

    public OrderController(OrderService orders) {
        this.orders = orders;
    }

    @PutMapping("/orders/{orderId}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void place(@PathVariable("orderId") UUID orderId) {
        orders.place(orderId);
    }
}
```

The publishing worker is called a *relay*. This one polls, meaning it queries periodically for work. It selects one eligible row and locks it for the duration of its transaction. `SKIP LOCKED` lets another relay take a different row instead of waiting on that lock. Each scheduled run handles at most 16 rows, with a separate transaction for each row.

```java
package com.example.orders;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@Component
public class OrderOutboxRelay {

    private static final Logger LOGGER = LoggerFactory.getLogger(OrderOutboxRelay.class);

    private final JdbcTemplate jdbc;
    private final KafkaTemplate<String, String> kafka;
    private final TransactionTemplate transaction;

    public OrderOutboxRelay(JdbcTemplate jdbc, KafkaTemplate<String, String> kafka,
            PlatformTransactionManager transactionManager) {
        this.jdbc = jdbc;
        this.kafka = kafka;
        this.transaction = new TransactionTemplate(transactionManager);
    }

    @Scheduled(fixedDelay = 250)
    public void poll() {
        for (int processed = 0; processed < 16; processed++) {
            if (!Boolean.TRUE.equals(transaction.execute(status -> publishOne()))) {
                return;
            }
        }
    }

    private boolean publishOne() {
        List<PendingEvent> rows = jdbc.query("""
                SELECT event_id, order_id, payload
                FROM order_outbox
                WHERE published_at IS NULL AND next_attempt_at <= CURRENT_TIMESTAMP
                ORDER BY next_attempt_at, event_id
                LIMIT 1
                FOR UPDATE SKIP LOCKED
                """, (row, rowNumber) -> new PendingEvent(
                row.getObject("event_id", UUID.class),
                row.getObject("order_id", UUID.class),
                row.getString("payload")));

        if (rows.isEmpty()) {
            return false;
        }

        PendingEvent event = rows.getFirst();
        if (send(event)) {
            jdbc.update("""
                    UPDATE order_outbox SET published_at = clock_timestamp()
                    WHERE event_id = ?
                    """, event.eventId()); // Mark only after Kafka acknowledges.
        } else {
            jdbc.update("""
                    UPDATE order_outbox
                    SET failed_attempts = failed_attempts + 1,
                        next_attempt_at = clock_timestamp() + interval '10 seconds'
                    WHERE event_id = ?
                    """, event.eventId());
        }
        return true;
    }

    private boolean send(PendingEvent event) {
        try {
            kafka.send(OrderPlaced.TOPIC, event.orderId().toString(), event.payload())
                    .get(7, TimeUnit.SECONDS);
            return true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Outbox relay interrupted", interrupted);
        } catch (ExecutionException | TimeoutException | RuntimeException failure) {
            LOGGER.warn("No confirmed Kafka send for outbox event {}", event.eventId(), failure);
            return false;
        }
    }

    private record PendingEvent(UUID eventId, UUID orderId, String payload) {
    }
}
```

In `src/main/resources/application.yml`, configure a local database and Kafka broker. A *broker* is a Kafka server that stores and serves records. The producer is the client that writes them. The settings below bound the producer's waits for metadata or buffer space and set a separate delivery budget after a record is queued. The Java `get` bounds how long the relay waits on the returned result; it does not undo a send.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: orders
    password: orders
  sql:
    init:
      mode: always
  kafka:
    bootstrap-servers: localhost:9092
    producer:
      acks: "all"
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
      properties:
        "[enable.idempotence]": "true"
        "[max.block.ms]": "1000"
        "[request.timeout.ms]": "3000"
        "[delivery.timeout.ms]": "6000"
```

The database credentials and automatic schema initialization are for the lab. In a deployed service, use managed credentials and apply versioned database migrations separately from starting application instances.

**Key points**
- Save the event ID and serialized body before committing the order.
- Use the order ID for routing and the event ID for duplicate detection.
- Mark a row published only after Kafka acknowledges the send.
- Give a failed row a future retry time so it does not monopolize the relay.

## Under the Hood

The diagram shows a successful new-order request and one successful relay attempt. The HTTP thread runs the order transaction, and the scheduler thread runs a separate transaction for each relay attempt. The committed outbox row is the handoff.

```mermaid
sequenceDiagram
    participant H as Controller on HTTP thread
    participant T as Transaction advice and JDBC manager
    participant S as OrderService target
    participant D as PostgreSQL
    participant R as Relay
    participant P as KafkaTemplate and producer
    participant K as Kafka partition leader
    par Order request
        Note over H: Spring MVC resolves the path variable to a UUID first
        H->>T: Call place through the proxy
        T->>T: Start JDBC transaction and bind connection
        T->>S: Invoke place
        S->>D: Insert order
        S->>D: Insert outbox row
        S-->>T: Return normally
        T->>D: Commit order transaction
        T-->>H: Return from proxy
    and Relay attempt
        R->>R: Start JDBC transaction through TransactionTemplate
        R->>D: Select and lock an eligible row
        Note over R,D: The poll must see the committed outbox insert
        D-->>R: Return event data
        R->>P: Submit keyed record
        P->>K: Sender transmits batch
        K-->>P: Acknowledge produce request
        P->>P: Callback completes send future
        R->>R: Obtain successful future result with get
        R->>D: Update publication marker
        R->>D: Commit relay transaction through TransactionTemplate
    end
```

1. Spring MVC resolves the path variable to a `UUID` before invoking the controller. The controller calls `place` through the Spring proxy.
2. Transaction advice asks the JDBC transaction manager to start the transaction before invoking the `OrderService` target. The target inserts the order and outbox row using the same connection.
3. The target returns to the advice. The manager commits before the proxy returns to the controller. The request does not wait for Kafka.
4. The relay starts its own transaction and locks one eligible row. To select this event, the poll must see the committed insert; it need not wait for the proxy to return.
5. The relay submits the keyed record and obtains the successful future result. The producer handles the exchange with the broker under the configured acknowledgment policy.
6. The relay updates the publication marker. `TransactionTemplate` commits after the callback returns normally, making the marker visible and releasing the row lock.

### What Spring Builds at Startup

Spring detects `@Transactional` and creates a proxy for `OrderService`. The controller receives that proxy, not a direct reference to the target object. The proxy holds the rule for `place`: use a transaction around the call. No order transaction is opened at startup.

`ScheduledAnnotationBeanPostProcessor` detects `@Scheduled` on `poll` and arranges for a task scheduler to invoke it. The fixed delay is measured from the end of one invocation to the start of the next. The relay creates its `TransactionTemplate` once; the template opens a transaction when `execute` runs. This is why each loop iteration gets its own transaction even though `publishOne` is a private method on the same object.

### What the Order Transaction Does

When the controller calls `place`, `TransactionInterceptor.invoke` delegates to Spring's transaction handling in `TransactionAspectSupport`. In this application there is no existing request transaction to join. The JDBC transaction manager takes a connection from the pool and configures it for transactional work. `DataSourceTransactionManager` binds the connection to the current thread through `TransactionSynchronizationManager`.

Each `JdbcTemplate` call uses `DataSourceUtils` to obtain that same connection. PostgreSQL therefore sees both inserts in one transaction rather than two unrelated statements. If JSON serialization or the second insert throws an unchecked exception, Spring rolls back the first insert. On the normal path, the manager commits and returns the connection to the pool before the proxy returns.

PostgreSQL uses *multiversion concurrency control*: transactions read row versions that are visible to their snapshots. With the default `READ COMMITTED` isolation, the relay's poll cannot see an uncommitted outbox insert. No Java lock, notification, or sleep is needed to keep the relay from publishing an order that rolls back.

### What the Relay Transaction Does

`TransactionTemplate.execute` starts the JDBC transaction on the scheduler thread. PostgreSQL can use the partial index to find eligible rows in `next_attempt_at, event_id` order. `FOR UPDATE` locks a selected row; `SKIP LOCKED` tells another worker not to wait if it encounters that lock. If the process dies, PostgreSQL rolls back the relay transaction and releases its locks once the session ends. The original outbox insert belongs to an earlier commit and survives.

`KafkaTemplate.send` calls the Kafka producer and returns a `CompletableFuture`, an object that receives the eventual send result. The producer obtains topic metadata, serializes the strings to bytes, and chooses a *partition*, one of the logs that make up the topic. With the configured producer and its default partition selection, the order ID key routes records with the same key to the same partition while the partition count remains unchanged.

The producer puts the record into its `RecordAccumulator`, which groups records into batches. Its background `Sender` performs network I/O and sends the batch to the broker leading the partition. With `acks=all`, the leader waits for acknowledgment from the in-sync replicas, subject to the topic's minimum in-sync replica setting. A replica is another copy of the partition log. The single-broker lab provides no replica redundancy, and even a successful replicated write does not mean Fulfillment has read the record.

The producer's completion callback lets `KafkaTemplate` complete the future. The relay runs the marker update after `get` returns successfully, whether `get` had to wait or the future was already complete. PostgreSQL commits that update separately from the Kafka write. That last separation is the reason a repeat send is possible, even though the original order and its outbox row were written atomically.

### See It Yourself

Set a conditional breakpoint in `TransactionInterceptor.invoke` for `OrderService.place` to observe the HTTP request entering the transaction boundary. Then set a breakpoint on the `jdbc.update` inside `if (send(event))`. At the second breakpoint, suspend only the relay thread. In another session, read the outbox row: `published_at` is still null. In a Kafka console consumer, the record can already be visible. Resume the relay and query again to see the committed marker.

**Key points**
- The request and relay use separate threads, connections, and transactions.
- PostgreSQL visibility rules keep the relay from reading uncommitted intent.
- Kafka network I/O runs on the producer's background thread, while the relay waits.
- Kafka acknowledgment and the database marker are separate effects.

## Production Concerns and Pitfalls

The most important failure occurs after Kafka accepts a record but before the relay commits its marker. Reversing those steps is worse: if you mark the row first and then crash before sending, the relay never tries it again. The correct order deliberately chooses a possible duplicate over a silently missing event.

```mermaid
flowchart TD
    A["Eligible pending row"] --> B["Send to Kafka"]
    B -->|Handled send failure or wait timeout| C["Update next attempt time"]
    C -->|Retry update commits| G["Pending with saved retry time"]
    G -->|Retry is due| A
    C -->|Retry update does not commit| A
    B -->|Wait interrupted and transaction rolls back| A
    B -->|Ack received| D["Mark published"]
    D -->|Marker commits| E["Published row"]
    D -->|Marker does not commit| A
```

1. The relay selects an **Eligible pending row** and sends its event to Kafka.
2. A handled send failure or wait timeout leads to an update of `next_attempt_at`. If the update commits, the row remains pending and is eligible at the saved retry time. If the update does not commit, or an interrupted wait rolls back the attempt, the previous retry time remains in effect.
3. A confirmed acknowledgment leads to a publication-marker update in the relay transaction.
4. If the marker commits, the poll query excludes the row. If it does not, the row remains eligible even though Kafka may already contain the record.

A timeout from the relay's `get` does not establish whether Kafka received the record. The broker may already have appended it, or the producer may still be working on the send. By contrast, a metadata timeout that prevents `send` from queuing the record means this attempt did not publish it. A full application resend can create another Kafka record. The producer's idempotence setting handles certain producer retries; it does not identify two separate application calls as the same business event.

Watch the *backlog*: rows that have not been marked published. Count them, but also measure the age of the oldest row. A backlog of one can still be a serious failure if the same order has been waiting for hours. This diagnostic query includes rows whose retry time is still in the future:

```sql
SELECT count(*) AS pending_count,
       clock_timestamp() - min(created_at) AS oldest_pending_age,
       count(*) FILTER (WHERE failed_attempts > 0) AS retried_count
FROM order_outbox
WHERE published_at IS NULL;
```

On a busy database, do not run an exact count of a large backlog at high frequency. Track relay successes and failures separately and sample the database often enough to detect stalled work. Alert on age relative to the business deadline: a warehouse waiting to pack an order cares about how long that order has been stuck, not just how many rows the relay sent in the last minute.

This relay holds a database connection and a row lock while waiting for Kafka. When Kafka slows down, more relay instances can mean more blocked database connections, not more completed work. Cap worker concurrency against the connection budget available to order requests. The producer timeouts in the example do not bound time spent waiting for a database connection or committing SQL.

The fixed ten-second retry is useful for observing the lab. In production, increase the delay after repeated failures and add *jitter*, a random variation that spreads retries across time. Alert on rows that repeatedly fail and retain them for diagnosis or repair. A payload that Kafka will never accept should not be retried at full speed, and it should not be marked successful just to clear an alert.

Keep published rows only as long as your investigation and recovery needs justify. Purge them in bounded batches; never purge pending rows based solely on age. PostgreSQL updates and deletes leave obsolete row versions that its vacuum process must reclaim. An outbox can consume significant storage and cleanup work even when almost every send succeeds.

If polling traffic or time spent holding connections dominates the design, consider a relay that reads committed changes from the database transaction log instead. That removes this polling and lock strategy, but adds a separate component whose progress and recovery you must operate. If a message is genuinely disposable, such as optional telemetry, an outbox may cost more than the loss it prevents.

**Key points**
- Treat an unconfirmed send as an unknown outcome, not proof of non-delivery.
- Alert on the age of pending work, not only its count.
- Bound relay concurrency so broker trouble does not starve order requests.
- Retain failed work for repair and clean up only published history.

## What the Outbox Pattern Is NOT

### Not Exactly-Once Delivery

The same `event_id` may arrive in two Kafka records. Fulfillment can *deduplicate* those deliveries by recording the event ID in its own database in the same transaction as the packing job. It must not commit the event ID first and write the job second; a crash between them would make a retry skip a job that never existed.

```mermaid
flowchart TD
    A["Kafka delivery"] --> B["Insert event ID"]
    B -->|New ID| C["Insert packing job"]
    C --> D["Commit then acknowledge"]
    B -->|Existing ID| D
```

1. **Kafka delivery** gives Fulfillment an event with the original producer-assigned ID. Fulfillment starts a database transaction for processing it.
2. **Insert event ID** attempts to record that ID under a unique constraint. A **New ID** leads to **Insert packing job**. An **Existing ID** means the packing job was already committed with that ID, so there is no second job to insert.
3. **Insert packing job** writes the business effect in the same transaction as the event ID. Both successful paths reach **Commit then acknowledge**: commit the database work before recording consumer progress in Kafka. If the database work fails, roll back and do not acknowledge it.

The following SQL belongs in the Fulfillment database. The prepared statement takes an event ID and an order ID. `RETURNING` produces a row only if the event ID was newly inserted, so the packing job insert has nothing to do on a duplicate.

```sql
CREATE TABLE processed_event (
    event_id uuid PRIMARY KEY
);

CREATE TABLE packing_job (
    order_id uuid PRIMARY KEY
);

PREPARE apply_order_placed(uuid, uuid) AS
WITH first_delivery AS (
    INSERT INTO processed_event (event_id)
    VALUES ($1)
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
)
INSERT INTO packing_job (order_id)
SELECT $2 FROM first_delivery;
```

The uniqueness constraint also covers concurrent deliveries: two transactions cannot both commit the same event ID. This protects the database change shown here, not an unrelated call to a carrier. An external effect needs its own protection, such as a carrier API that accepts an idempotency key. Keep deduplication records for as long as you intend to accept replays of those events.

### Not a Distributed Transaction

A distributed transaction would coordinate a commit across more than one system. Here, the Orders transaction ends at PostgreSQL. For an order first accepted through the outbox path, `204 No Content` confirms that the order and intent to publish committed. It does not confirm Kafka publication or a packing job. A retry for a legacy order created without an outbox event can also return `204`; the duplicate branch does not repair that missing event. A Kafka transaction can coordinate Kafka operations, but it does not automatically enroll the Orders database in that commit.

Expose the distinction in the business interface. `PLACED` is a fact the Orders service can report immediately. `PACKING` is a later fact that requires evidence from Fulfillment. Labeling the order `PACKING` at request time hides the very delay the outbox makes possible.

### Not an Ordering Guarantee

Kafka preserves append order within a partition, not the order in which changes happened in PostgreSQL. If you add `OrderCancelled`, two relay instances could publish it before `OrderPlaced` for the same order: one worker holds the placement row, while another skips it and sends the cancellation. Using the same key puts both records in the same partition, but cannot undo the order in which they arrived.

If consumers need to apply business events in order, assign sequence numbers serially per order within the business transaction. Prevent the relay from sending a later event until the earlier ones are marked published. This orders the first publication of each distinct event, not every Kafka record: a delayed duplicate of an earlier event can still arrive later. Consumers must recognize already-applied events. A failed earlier event can hold up later events for that order. The example creates only one logical event per order.

**Key points**
- Protect a consumer's database effect by committing it with the event ID.
- A successful order request does not imply successful fulfillment.
- A Kafka key controls routing, not the order in which relay workers send.

## Putting It All Together

Run the example against a local PostgreSQL database named `orders` with the login from `application.yml`, and a local Kafka broker in KRaft mode reachable at `localhost:9092`. Create the topic, then start the application from the Maven project:

```bash
kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic orders.placed --partitions 3 --replication-factor 1

mvn spring-boot:run
```

In separate terminals, start a console consumer and submit an order. Use an unused UUID if you have already run the lab.

```bash
kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic orders.placed --from-beginning
```

```bash
curl -i -X PUT \
  http://localhost:8080/orders/8a1b0000-0000-4000-8000-000000000001
```

On the successful path, the request returns `204 No Content`, the topic receives the JSON event, and the database eventually shows a non-null `published_at`. Repeating the `PUT` with the same ID does not create a second outbox row. Now test the failure that a normal run cannot show.

```mermaid
flowchart LR
    A["Arm marker-update breakpoint"] --> B["Place order with fresh ID"]
    B --> C["Pause after Kafka ack and record event ID"]
    C --> D["Terminate application and verify pending row"]
    D --> E["Restart application"]
    E --> F["Observe same event ID in another record"]
```

1. Arm the breakpoint immediately before the marker update, configured to suspend only the relay thread. Then submit a request with a fresh order ID.
2. When the relay pauses, record the event ID from the running console consumer and terminate the application without resuming the relay.
3. Query the fresh order after the process exits. The order and original outbox row survive, and `published_at` is null.
4. Restart the application. The row is still eligible because the previous attempt did not commit a publication marker.
5. Observe the same event ID in another topic record, then verify that the marker commits. A deduplicating Fulfillment service creates only one packing job.

In `psql`, set `order_id` with `\set order_id` followed by the fresh UUID used for the crash test, then run:

```sql
SELECT event_id, order_id, failed_attempts, published_at
FROM order_outbox
WHERE order_id = :'order_id'::uuid;
```

Also check the opposite boundary: in the lab, temporarily throw an unchecked exception after the outbox insert in `OrderService.place`. Submit a fresh order ID and confirm there is neither an order nor an outbox row. Together, the two checks show what the design buys you: a rolled-back order cannot produce an event, and a committed order does not lose its intent to publish when the process stops. Delivery still depends on the relay, database, and broker recovering, and the consumer must tolerate repeats.

**Key points**
- Verify rollback before publication and recovery after Kafka acknowledgment.
- Use the persisted event ID to distinguish a resend from a new event.
- The outbox makes intent durable; the relay delivers it and the consumer handles repeats.
