# Spring Cloud Stream

Checkout used to call the warehouse before confirming an order. During a warehouse deployment, shoppers waited for that call even though checkout had already accepted their payment.

The team changed what the confirmation meant: checkout had accepted the order, but stock was still pending. Checkout now publishes an *event*, a record of something that happened. Kafka, the message broker in this lesson, stores the event so the warehouse can read it when it is ready.

That change replaced one problem with two questions. How does checkout know Kafka received the event? And if a warehouse instance stops halfway through processing, where does its replacement start?

Both services need code that connects to Kafka and translates between Java objects and stored records. They also need decisions that no library can make for them: whether to wait for a publish result, whether to repeat a stock update, and what to do with an event that keeps failing.

**Spring Cloud Stream connects Spring application code to a message broker through named, configurable connections called bindings, while the broker and its adapter determine how records are delivered.**

## Separate the Handler From the Broker

A *binding* is the application-side name for a connection. A *destination* is the broker-side address. A *binder* is the adapter that connects the two. The Kafka binder connects a binding to a Kafka *topic*, a named log of records. Checkout is a *producer* because it writes records; the warehouse is a *consumer* because it reads them.

Kafka divides a topic into *partitions*, separate ordered logs. An *offset* identifies a record's position within one partition. A *consumer group* is a set of readers that share the work: Kafka assigns a partition to at most one active member of a group at a time. A *committed offset* records where that group should resume reading a partition. Another group has its own positions and reads independently.

```mermaid
flowchart LR
    Checkout["Checkout"]
    Topic["orders.accepted.v1"]
    subgraph Warehouse["warehouse-v1 group"]
        ReplicaA["Warehouse replica A"]
        ReplicaB["Warehouse replica B"]
    end
    subgraph Audit["audit-v1 group"]
        AuditReader["Audit reader"]
    end
    Checkout --> Topic
    Topic -->|Assigned partitions, if any| ReplicaA
    Topic -->|Assigned partitions, if any| ReplicaB
    Topic -->|Independently assigned partitions| AuditReader
```

1. **Checkout** writes an accepted-order event to **orders.accepted.v1**, without addressing a particular warehouse instance.
2. The **warehouse-v1 group** reads **orders.accepted.v1** using its own positions.
3. **Warehouse replica A** and **Warehouse replica B** read the partitions assigned to them as members of **warehouse-v1 group**. With one partition, one replica has no work from this topic.
4. The **audit-v1 group** reads **orders.accepted.v1** independently. An audit reader does not take partitions away from the warehouse group.

The warehouse implements a `Consumer<OrderAccepted>`, a Java function that takes an event and returns no value. For the function named `reserveStock`, Stream derives `reserveStock-in-0`: the function name, the direction, and the zero-based input index. Checkout has no incoming event to transform. It calls `StreamBridge`, the API for publishing from ordinary application code.

**Key points**
- A binding names an application connection; a destination names the broker address.
- Members of one group share partitions; different groups read independently.
- The handler declares its input type, not its Kafka topic.

## Wire an Accepted-Order Event

Use Java 25 and a Spring Boot application for each service. The course targets Boot `4.2.0` and Spring Cloud `2026.0.0`. Use those pins only if both are published in your Maven repository and the Cloud release train lists that Boot line as compatible. Otherwise, choose a published, compatible pair and change the two versions together. Run `mvn dependency:resolve` to check artifact availability before diagnosing a Kafka problem.

In each Boot-parent project, set `java.version` to `25` and `spring-cloud.version` to the selected Cloud release. Import the Spring Cloud bill of materials, which supplies dependency versions, and add the Kafka binder. Keep the Boot application class in `com.example.orders` or a parent package so it finds the example components.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-dependencies</artifactId>
            <version>${spring-cloud.version}</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>

<dependencies>
    <dependency>
        <groupId>org.springframework.cloud</groupId>
        <artifactId>spring-cloud-stream-binder-kafka</artifactId>
    </dependency>
</dependencies>
```

Put `OrderAccepted` in a contract module both applications use. `orderId` identifies the order; `eventId` identifies this occurrence. A retry of the same publication keeps the original event ID. An independent consumer needs the JSON contract, not this Java class.

```java
package com.example.orders;

import java.util.UUID;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

@JsonIgnoreProperties(ignoreUnknown = true)
public record OrderAccepted(UUID eventId, UUID orderId, String sku, int quantity) {
    public OrderAccepted {
        if (eventId == null || orderId == null || sku == null || sku.isBlank()
                || quantity < 1) {
            throw new IllegalArgumentException("Invalid accepted-order event");
        }
    }
}
```

Put the publisher in checkout. The Kafka *record key* is separate from the body. With default key-based partitioning, no explicit partition, and an unchanged partition count, events keyed by the same order ID go to the same partition. This gives them a shared log order, not a global order across orders.

```java
package com.example.orders;

import org.springframework.cloud.stream.function.StreamBridge;
import org.springframework.kafka.support.KafkaHeaders;
import org.springframework.messaging.support.MessageBuilder;
import org.springframework.stereotype.Component;

@Component
public final class OrderAcceptedPublisher {

    private final StreamBridge streamBridge;

    public OrderAcceptedPublisher(StreamBridge streamBridge) {
        this.streamBridge = streamBridge;
    }

    public void publish(OrderAccepted event) {
        var message = MessageBuilder.withPayload(event)
                .setHeader(KafkaHeaders.KEY, event.orderId().toString())
                .build();

        // With async sends, true is local acceptance, not a broker acknowledgement.
        if (!streamBridge.send("orderAccepted-out-0", message)) {
            throw new IllegalStateException("Output channel rejected the event");
        }
    }
}
```

In checkout's `application.yml`, `output-bindings` uses the literal binding name. It creates `orderAccepted-out-0` at startup, matching both the binding configuration and the bridge call. A *serializer* turns a value into bytes; here Kafka serializes the string key, while Stream converts the body to JSON. An *acknowledgement* is the broker's response to the write. This configuration requests confirmation from Kafka without making the bridge caller wait for it.

```yaml
spring:
  cloud:
    stream:
      output-bindings: orderAccepted-out-0
      bindings:
        orderAccepted-out-0:
          destination: orders.accepted.v1
          content-type: application/json
          producer:
            error-channel-enabled: true
      kafka:
        binder:
          brokers: "${KAFKA_BROKERS:localhost:9092}"
          auto-create-topics: false
        bindings:
          orderAccepted-out-0:
            producer:
              sync: false
              configuration:
                key.serializer: org.apache.kafka.common.serialization.StringSerializer
                acks: "all"
                enable.idempotence: true
                delivery.timeout.ms: 60000
```

Start with a warehouse handler that logs what it receives. It proves delivery to the function, not stock reservation.

```java
package com.example.orders;

import java.util.function.Consumer;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class WarehouseFunctions {

    private static final Logger LOG = LoggerFactory.getLogger(WarehouseFunctions.class);

    @Bean
    Consumer<OrderAccepted> reserveStock() {
        return event -> LOG.info("Reservation requested: event={}, sku={}, quantity={}",
                event.eventId(), event.sku(), event.quantity());
    }
}
```

In the warehouse's `application.yml`, select the function and name the group. The consumer settings make the starting position, commit behavior, and work limits explicit. The dead-letter topic is a separate destination for records the warehouse cannot process after its configured attempts. Create both topics before starting the services.

```yaml
spring:
  cloud:
    function:
      definition: reserveStock
    stream:
      bindings:
        reserveStock-in-0:
          destination: orders.accepted.v1
          group: warehouse-v1
          content-type: application/json
          consumer:
            concurrency: 1
            max-attempts: 3
      kafka:
        binder:
          brokers: "${KAFKA_BROKERS:localhost:9092}"
          auto-create-topics: false
        bindings:
          reserveStock-in-0:
            consumer:
              start-offset: earliest
              ack-mode: BATCH
              enable-dlq: true
              dlq-name: orders.accepted.v1.warehouse.dlt
              configuration:
                max.poll.records: 50
```

```mermaid
flowchart LR
    Publisher["OrderAcceptedPublisher"]
    Out["orderAccepted-out-0"]
    Topic["orders.accepted.v1"]
    Listener["Kafka listener in warehouse-v1"]
    In["reserveStock-in-0"]
    Invoke["Function invocation and JSON conversion"]
    Handler["reserveStock"]
    Publisher -->|StreamBridge sends JSON payload and key header| Out
    Out -->|Kafka producer endpoint| Topic
    Topic -->|Records from assigned partitions| Listener
    Listener -->|Spring message with JSON payload| In
    In --> Invoke
    Invoke -->|OrderAccepted| Handler
```

1. **OrderAcceptedPublisher** passes the event and its key to `StreamBridge`, which sends the converted message to **orderAccepted-out-0**.
2. The Kafka binder writes the JSON value and string key to **orders.accepted.v1**.
3. The **Kafka listener** consumes records from partitions assigned to its consumer in `warehouse-v1` and delivers Spring messages to **reserveStock-in-0**.
4. The **function invocation path** converts the JSON payload to `OrderAccepted` and invokes **reserveStock**.

### Evolve the Event Without Breaking Readers

An event *schema* describes the fields, types, and required values readers can expect. Suppose checkout adds `"salesChannel": "WEB"`. An older reader must tolerate the unknown field, as this Java record does. A newer reader must accept records without it and treat absence explicitly, for example as `UNKNOWN`. New readers reading old records is *backward compatibility*; old readers reading new records is *forward compatibility*.

Use contract tests that deserialize both the original JSON fixture and a fixture with `salesChannel`, against the released and proposed readers. Assert meaning as well as parsing: renaming `quantity` or changing it from individual units to cases breaks the contract, even if some readers still parse the payload. A schema registry, a service that stores versioned schemas, can enforce compatibility rules for formats such as Avro. It cannot detect a change in what a number means. For a breaking change, migrate to a new versioned contract rather than quietly changing what `orders.accepted.v1` promises.

**Key points**
- Explicit output bindings use the configured name as-is.
- Use a record key for partitioning and an event ID for recognizing repeat delivery.
- Test old and new readers against both event shapes before changing a shared contract.

## Under the Hood

### Startup Connects the Channels

Spring registers the `reserveStock` bean. Stream uses `spring.cloud.function.definition` to find it through `FunctionCatalog`, Spring Cloud Function's registry of callable functions. The declared input type tells the invocation path to convert a JSON payload to `OrderAccepted`, rather than pass bytes to the handler.

A Spring Messaging `MessageChannel` connects components within one process; it does not store events durably. Stream creates the warehouse's input channel and connects it to the function. The `Binder` interface exposes `bindConsumer` and `bindProducer`. The Kafka binder uses those connections to set up a listener container for the input and a producer endpoint for the explicit checkout output. When the warehouse listener starts polling, Kafka assigns it partitions for its group.

### Runtime Moves One Record

`StreamBridge.send` runs on the thread that calls `publish`. It resolves the output channel, converts the event payload to JSON, and sends the resulting Spring `Message` with its headers to that channel. The Kafka outbound endpoint uses `KafkaTemplate` to send the record. The underlying `KafkaProducer` serializes the key and buffers records by partition so its network thread can send batches. Even an asynchronous send can hold up the caller if the producer needs metadata or buffer space.

```mermaid
sequenceDiagram
    participant C as Checkout
    participant O as Outbound
    participant K as Kafka
    participant I as Listener
    participant W as Warehouse
    C->>O: Pass event and key to StreamBridge
    Note over O: StreamBridge converts the payload to JSON before sending to the output channel
    O->>K: Produce keyed record
    Note over K: Partition leader appends record
    par Publish result
        K-->>O: Acknowledge write
    and Consumer progress
        I->>K: Fetch assigned partitions
        K-->>I: Return readable records
        loop For each record returned by the poll
            I->>W: Convert payload and invoke typed handler
            W-->>I: Return after work
        end
        I->>K: Commit next offsets after the poll batch is processed
    end
```

1. **Checkout** passes the event and key to **Outbound**, the bridge, output channel, and producer endpoint.
2. **Outbound** sends the keyed record to **Kafka**. The leader for the chosen partition appends it to that partition's log.
3. **Kafka** acknowledges the write to **Outbound** when the configured acknowledgement condition is met. The consumer path does not wait for checkout to observe the response.
4. **Listener** reads its assigned partitions through `KafkaConsumer.poll`. **Kafka** returns records that are available to read.
5. **Listener** turns each Kafka record into a Spring message. The function invocation path converts the body to `OrderAccepted` and invokes **Warehouse** on the listener thread.
6. **Warehouse** returns after its work. In the first version, that is only a log call; in the database version, it includes the database commit.
7. **Listener** commits the next position for each processed partition to **Kafka**. On the successful path, `BATCH`, the default acknowledgement mode for this record listener, commits after processing the records returned by a poll. The function still sees one event at a time.

`KafkaMessageListenerContainer` drives the consumer loop. Committing by poll batch reduces commit traffic but can leave several successful handler calls uncommitted at the time of a crash. `RECORD` commits after each successfully handled record on the normal path, narrowing that window at the cost of more commits. Neither mode combines an offset commit with a database commit.

### See It Yourself

On a development Kafka cluster, create both topics and watch the source records. Replication factor one is for this local demo only.

```bash
for topic in orders.accepted.v1 orders.accepted.v1.warehouse.dlt; do
  bin/kafka-topics.sh --bootstrap-server localhost:9092 \
    --create --topic "$topic" --partitions 3 --replication-factor 1
done

bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic orders.accepted.v1 --from-beginning \
  --property print.key=true --property print.partition=true \
  --property print.offset=true
```

Start the warehouse, then call `publish` from checkout. At breakpoints in `publish` and the `reserveStock` lambda, compare the thread names and call stacks. Publish two events for the same order with different event IDs and compare their keys, partitions, and offsets in the console.

```bash
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group warehouse-v1
```

`CURRENT-OFFSET` shows the group's committed position. `LAG` is the distance between that position and the end of the partition when both positions are available. An offset can advance past a record sent to the dead-letter topic. To find which reservations worked, query the warehouse database; to find how far the group has moved, inspect its offsets.

**Key points**
- Startup connects channels and endpoints; runtime converts and delivers records.
- Channel acceptance, broker acknowledgement, handler return, and offset commit are separate milestones.
- Committed offsets show group progress, not successful stock reservations.

## Plan for Failure and Load

### Find Out Whether Checkout Published

`acks=all` asks the partition leader to wait for every current in-sync replica, not every configured replica. In production, a replication factor of three with `min.insync.replicas=2` requires at least two in-sync replicas for writes with `acks=all`; if fewer are available, the write fails rather than reporting success with less redundancy. With `acks=1`, the leader can acknowledge before followers copy the record. With `acks=0`, there is no broker write response.

Keep producer retries enabled. `delivery.timeout.ms` bounds how long the producer can keep attempting delivery after accepting a send. `enable.idempotence=true` prevents duplicates from the producer protocol's own retries; it requires `acks=all`, positive retries, and at most five requests in flight per connection. It does not recognize a new application send of the same event as a retry.

With `error-channel-enabled: true`, a failure reported after `send` returns becomes a Spring Integration error message. In this single-binder checkout, subscribe to the shared `errorChannel`. A production handler should count failures and correlate the failed message with its durable event ID. This example only reports the failure; it does not recover it.

```java
package com.example.orders;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.integration.annotation.ServiceActivator;
import org.springframework.messaging.support.ErrorMessage;
import org.springframework.stereotype.Component;

@Component
public final class PublishFailureReporter {

    private static final Logger LOG = LoggerFactory.getLogger(PublishFailureReporter.class);

    @ServiceActivator(inputChannel = "errorChannel")
    public void report(ErrorMessage failure) {
        LOG.error("Checkout messaging failure", failure.getPayload());
    }
}
```

If the caller needs a positive result, set `sync: true` on the Kafka producer binding and disable the asynchronous error channel for that binding. With `acks=all`, a successful synchronous send has waited for the broker acknowledgement; handle exceptions at the call site. This spends caller time on broker latency and retries. It still cannot tell you whether the warehouse acted. An asynchronous publisher that needs positive results can instead configure the Kafka binder's `record-metadata-channel` to receive successful send results on a `MessageChannel` bean.

A timeout is not proof that the record is absent: Kafka may have appended it before the response was lost. If the order database already committed, an exception cannot undo that commit. Keep a durable record of what needs publishing, retry uncertain sends with the same event ID, and alert on events that remain unconfirmed. If you have no durable publication record, reconcile against committed orders rather than assuming either success or loss.

### Keep Redelivery From Changing Stock Twice

*Redelivery* means the same record reaches the handler again. An *idempotent* stock handler applies the business effect once for a given event ID, even if the handler runs more than once.

```mermaid
flowchart LR
    Read["Read event"]
    Write["Commit stock and event ID"]
    Crash{"Stop before offset commit?"}
    Commit["Commit offset"]
    Replay["Read event again"]
    Skip["Skip existing event ID"]
    Read --> Write --> Crash
    Crash -->|No| Commit
    Crash -->|Yes| Replay --> Skip
```

1. **Read event** invokes the handler, which reaches **Commit stock and event ID** when PostgreSQL commits both writes together.
2. **Stop before offset commit?** identifies the gap between durable business state and durable Kafka progress.
3. On **No**, **Commit offset** lets a replacement reader start after the processed record.
4. On **Yes**, **Read event again** starts from the earlier committed position. **Skip existing event ID** prevents another decrement.

Do not hand the work to a background executor and return. The listener can commit past the event while the task is still in memory. An exception in that task cannot fail the already returned function call.

```java
package com.example.orders;

import java.util.concurrent.Executor;

public record EarlyReturnHandler(Executor executor, StockReservationService stock) {

    public void accept(OrderAccepted event) {
        // Wrong: an async executor can return before PostgreSQL commits.
        executor.execute(() -> stock.reserve(event));
    }
}
```

Instead, add the Boot JDBC starter and PostgreSQL driver, configure a data source, and write the marker and stock change in one transaction.

```sql
CREATE TABLE warehouse_stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);
CREATE TABLE processed_order_event (event_id uuid PRIMARY KEY);

INSERT INTO warehouse_stock (sku, available) VALUES ('CHAIR-42', 12);
```

```java
package com.example.orders;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StockReservationService {

    private final JdbcTemplate jdbc;

    public StockReservationService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void reserve(OrderAccepted event) {
        int inserted = jdbc.update("""
                INSERT INTO processed_order_event (event_id) VALUES (?)
                ON CONFLICT (event_id) DO NOTHING
                """, event.eventId());
        if (inserted == 0) {
            return;
        }

        int updated = jdbc.update("""
                UPDATE warehouse_stock SET available = available - ?
                WHERE sku = ? AND available >= ?
                """, event.quantity(), event.sku(), event.quantity());
        if (updated != 1) {
            // Roll back the event marker along with any stock change.
            throw new IllegalStateException("Cannot reserve " + event.sku());
        }
    }
}
```

Replace `WarehouseFunctions` with the following configuration; do not load both. Calling the injected service goes through Spring's transaction proxy, so the database commit completes before the handler returns. The unchecked exception rolls back the transaction. In a real warehouse, insufficient stock is often a business rejection to record, not a technical failure to retry.

```java
package com.example.orders;

import java.util.function.Consumer;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class DatabaseWarehouseFunctions {

    private final StockReservationService stock;

    public DatabaseWarehouseFunctions(StockReservationService stock) {
        this.stock = stock;
    }

    @Bean
    Consumer<OrderAccepted> reserveStock() {
        // Right: finish the transaction before returning to the listener.
        return stock::reserve;
    }
}
```

### Bound the Work Between Polls

`max.poll.records: 50` caps the number of records returned by one poll, not the bytes fetched from Kafka. At two seconds per record, a full poll can take 100 seconds before retries. If the listener goes longer than `max.poll.interval.ms` without polling, Kafka can reassign its partitions while it is still working. Bound database waits and retry delays before raising the interval.

`concurrency` sets the number of consumer loops per instance. Two warehouse replicas at concurrency two create four group members, but a three-partition topic can occupy only three of them. Check lag per partition before scaling: another member cannot split a busy partition, and adding partitions can change the mapping from keys to partitions.

`max-attempts: 3` includes the first handler attempt. After retries are exhausted, the configured Kafka binder can forward the failed record to the dead-letter topic. With no partition override, the binder selects the original partition number explicitly; matching partitions do not depend on hashing the key again. The destination needs at least as many partitions as the source. Grant the warehouse write access, alert on dead-letter arrivals and forwarding failures, and test both paths. Moving a failed record aside lets later records proceed, which is wrong if every change must be applied in order.

**Key points**
- Observe asynchronous send failures; use synchronous sends when the caller must wait for a broker result.
- Protect stock and its event marker with one database transaction.
- Tune poll size, retry time, and concurrency together.
- Treat dead-letter forwarding as a recovery decision, not a successful reservation.

## What Spring Cloud Stream Is NOT

### Not an Atomic Database-and-Broker Write

Kafka's *exactly-once processing* guarantee applies to a Kafka read-process-write flow that puts its output records and input group offsets in one Kafka transaction. A transaction makes those changes succeed or fail together. With `read_committed`, downstream Kafka consumers do not see aborted transactional outputs. The handler can still run more than once.

```mermaid
flowchart LR
    Input["Kafka input"]
    Container["Kafka listener container"]
    Handler["Handler"]
    Tx["Kafka transaction"]
    Output["Kafka outputs"]
    Offsets["Input group offsets"]
    Database["PostgreSQL commit"]
    Input --> Container
    Container -->|Invokes inside the transaction| Handler
    Container -->|Starts before invocation; adds offsets and commits on success| Tx
    Handler -->|Publishes outputs into the active transaction| Tx
    Tx -->|Committed together| Output
    Tx -->|Committed together| Offsets
    Handler -->|Separate database transaction| Database
```

1. In a Kafka binder pipeline configured for container-managed transactions, the **Kafka listener container** receives a record, starts a **Kafka transaction**, and invokes **Handler** inside it.
2. **Handler** publishes any **Kafka outputs** into the active transaction. On success, the container adds the **Input group offsets** and commits both together. If the transaction aborts, the outputs stay invisible to `read_committed` consumers and those offsets do not advance.
3. A **PostgreSQL commit** by **Handler** is outside that Kafka transaction. A Kafka abort cannot reverse it, so a replay still needs the database event ID guard.

Checkout has the inverse problem: committing the order before publishing leaves a crash window where the order exists but the event does not. Publishing first can expose an order whose database write later fails. A *transactional outbox* stores the event with the order in one database transaction. A separate publisher sends it and marks it sent after acknowledgement. A crash between those last two steps can still cause a duplicate, so it reuses the stored event ID.

### Not a Broker-Neutral Delivery Guarantee

The Java consumer can often stay the same when switching binders. Partition ordering, offset resets, and dead-letter behavior may not. If your application primarily needs direct control over Kafka polling, seeking, or commits, Spring Kafka may make that design clearer than Stream.

### Not a Remote Call With a Delayed Return

`OrderAccepted` says checkout accepted the order. It does not say the warehouse has stock. If checkout cannot finish without an immediate answer, this event does not meet the requirement. If waiting is acceptable, expose a pending state and model the warehouse decision separately.

**Key points**
- Kafka transactions can combine Kafka outputs and offsets, not PostgreSQL effects.
- A binder can abstract the connection without making delivery rules portable.
- A broker acknowledgement is not a business reply.

## Putting It All Together

A warehouse restart normally uses the group's valid committed offsets. When no usable offset exists for a partition, such as for a new group, expired group offsets, or a position outside the retained log, Kafka uses the configured starting policy. The named Kafka binder group defaults to `earliest`, made explicit here: read from the oldest retained record. `latest` starts at the log tail and waits for new records. Neither restores data Kafka has removed.

```mermaid
flowchart LR
    First["Publish two units"]
    Verify["Verify stock is ten"]
    Retry["Publish same event ID and capture its offset"]
    Observe["Observe successful duplicate handling"]
    Guard["Verify stock stays ten"]
    Restart["Save committed offsets and restart same group"]
    Inspect["Verify the consumer resumes from saved positions"]
    First --> Verify --> Retry --> Observe --> Guard --> Restart --> Inspect
```

1. **Publish two units** sends an accepted order for two `CHAIR-42` units, with a known event ID.
2. **Verify stock is ten** checks that the original twelve units fell to ten and that the event marker exists.
3. **Publish same event ID and capture its offset** uses the send result to identify the second record by partition and offset.
4. **Observe successful duplicate handling** for that record, then **verify stock stays ten** and the event marker still exists.
5. Once the offsets have committed, **save committed offsets and restart same group**, keeping `warehouse-v1`.
6. **Verify the consumer resumes from saved positions** by observing its starting position for each assigned partition, rather than relying only on an offset snapshot after processing.

A *replay* deliberately reads an earlier range again. Prefer a separate group and isolated output when rebuilding or investigating; a new group does not by itself prevent writes to live stock. To replay the live group, stop all its members, save its current offsets, and preview the reset before applying it. This example rewinds the whole topic to its retained beginning; use a narrower range when only part of the log needs repair.

```bash
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --group warehouse-v1 --topic orders.accepted.v1 \
  --reset-offsets --to-earliest --dry-run

# Apply only after reviewing the proposed offsets.
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --group warehouse-v1 --topic orders.accepted.v1 \
  --reset-offsets --to-earliest --execute
```

Restart the group after the reset. Keep processed-event markers for as long as you might replay those events into live stock. Moving an offset does not undo a previous stock change. In a separate crash test, establish a committed position, then stop the warehouse after PostgreSQL commits but before Kafka commits past the test record. Verify that the *same partition and offset* return and stock does not change again. Finally, drive a record to the dead-letter topic and verify that the alert reaches an operator.

**Key points**
- Valid committed offsets win over the starting policy on a normal restart.
- Preview offset resets and isolate replay effects before restarting consumers.
- Test stock state, group progress, and failure alerts as separate outcomes.
