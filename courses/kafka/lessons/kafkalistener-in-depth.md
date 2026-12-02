# KafkaListener in Depth

An order ships, and the warehouse publishes a record to `orders.shipped.v1`. A Kafka topic is a named stream of records. Here, each record carries an order ID as its key and a tracking code as its value. The shipping service reads that stream and keeps a PostgreSQL table that the support team can query.

Your first implementation reads one record at a time, writes the row, and saves its place in Kafka. It works until PostgreSQL slows down. You move the write to a background task so the reader can keep going. The backlog shrinks, but now a support agent can open an order that Kafka says you have processed and find no tracking code.

What changed was the meaning of *done*. Kafka keeps a saved reading position for the service, but it does not check the shipping table before accepting an update to that position. If the method returns while the write is still pending, the saved position can move ahead of the actual work.

With Spring Kafka, you can keep the write on the reading thread and let several readers work on different parts of the topic. The question is no longer how to write a loop. It is how to make a method return mean that the record is safe to move past.

**`@KafkaListener` is a Spring Kafka annotation that connects a Spring bean method to a managed Kafka reader and lets you define what must finish before the reader advances its saved position.**

## What the Listener Controls

Kafka divides a topic into **partitions**, which are independently ordered logs. A record’s **offset** is its position within one partition. Offset `42` in partition `0` and offset `42` in partition `1` refer to different records. A **consumer** is a Kafka client that reads records. A **consumer group** is a set of consumers that divide up the partitions and save a reading position for each partition.

Spring Kafka runs consumers in **listener containers**. A listener container manages the consumer’s lifecycle and calls your method when records arrive. When you configure concurrency, a parent container starts multiple child containers. Each child has its own consumer and listener thread. In this lesson, `orders.shipped.v1` has three partitions and one application instance starts two children.

```mermaid
flowchart LR
    P0["Partition 0"] --> A["Worker A"]
    P1["Partition 1"] --> A
    P2["Partition 2"] --> B["Worker B"]
    A --> D["Shipping table"]
    B --> D
```
1. `Partition 0` is assigned to `Worker A`. That worker reads and handles its records.
2. `Partition 1` is also assigned to `Worker A`, which handles records from both partitions on one listener thread.
3. `Partition 2` is assigned to `Worker B`, so it can make progress while `Worker A` waits on PostgreSQL. This is one possible assignment, not a fixed routing rule.
4. `Worker A` writes its records to the `Shipping table` before its listener calls return.
5. `Worker B` writes to the same `Shipping table` independently. The table must accept concurrent writes safely.

The listener has two names with different jobs. Its `id` identifies the container in Spring’s registry, the component that keeps track of listener containers. Its `groupId` identifies the group in Kafka. Set both explicitly. By default, Spring Kafka can use the listener `id` as the group ID when you omit `groupId`. In that case, a rename you intended to be local to Spring can give the application a different saved position in Kafka.

A saved position is called a **committed offset**. On startup, a group normally resumes at its committed offset for each assigned partition. The `earliest` reset setting in this lesson is a fallback when there is no valid committed offset. It sets the consumer position to the partition’s log start offset, which need not be zero or contain a deliverable record. It does not rewind an existing group on every restart.

Concurrency is per application instance, while partition ownership is shared across the group. Two replicas configured with concurrency `2` start four consumers. On this three-partition topic, at least one consumer has no partition to read. More consumers also cannot split a busy partition among themselves. Measure where the work is accumulating before you add replicas.

**Key points**
- `id` names a Spring container; `groupId` selects the Kafka group and its saved positions.
- Each child container has one consumer and one listener thread.
- Partitions, not the number of application replicas, bound useful parallelism within a group.

## Build the Shipment Listener

The shipping table is a **projection**: a read model built from events rather than the original source of those events. This example has one rule: each order ships once, and a repeated shipment fact has the same order ID and tracking code. A system with split shipments or tracking-code corrections needs a different row identity or update rule.

Use a Gradle 9 release that supports Java 25. The Spring Boot dependency platform manages the library versions. The Kafka starter supplies the consumer integration, and the JDBC starter supplies database access. Save this as `build.gradle`.

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter-kafka'
    implementation 'org.springframework.boot:spring-boot-starter-jdbc'
    runtimeOnly 'org.postgresql:postgresql'
}
```

Put the configuration in `src/main/resources/application.yml`. A **deserializer** turns bytes from Kafka into Java values. The producer in this lesson sends strings, so both deserializers are `StringDeserializer`. The **acknowledgment mode** tells the container when to commit offsets after processing. `record` selects a processing commit after each successful record listener call. With `enable-auto-commit: false`, the Kafka client does not periodically commit offsets on its own.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/shipping
    username: shipping_app
    password: "${DB_PASSWORD}"
    hikari:
      auto-commit: true
  kafka:
    bootstrap-servers: localhost:9092
    consumer:
      auto-offset-reset: earliest
      enable-auto-commit: false
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      max-poll-records: 50
      properties:
        "[max.poll.interval.ms]": 120000
    listener:
      ack-mode: record
      concurrency: 2
```

Put the Java files under `src/main/java/com/example/shipping`. Spring Boot supplies the default listener container factory, so the application does not need to define one. Keeping the application class, listener, and projection in the same package lets the application’s component scan find both beans.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShippingApplication {
    public static void main(String[] args) {
        SpringApplication.run(ShippingApplication.class, args);
    }
}
```

Save the table definition as `schema.sql` in the project root and apply it before starting the listener. The primary key makes PostgreSQL enforce the rule that only one shipment row exists per order.

```sql
CREATE TABLE IF NOT EXISTS order_shipping_status (
    order_id text PRIMARY KEY,
    tracking_code text NOT NULL
);
```

`ShipmentProjection` uses Spring’s `JdbcClient` to execute one SQL statement. In this application, there is no surrounding database transaction, and the connection uses auto-commit: the successful statement is committed before the JDBC call returns. `ON CONFLICT` handles the uniqueness check inside the insert, so two callers cannot both observe a missing row and then insert it.

```java
package com.example.shipping;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;

@Service
public class ShipmentProjection {
    private final JdbcClient jdbc;

    public ShipmentProjection(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public void recordShipment(String orderId, String trackingCode) {
        if (orderId == null || orderId.isBlank()
                || trackingCode == null || trackingCode.isBlank()) {
            throw new IllegalArgumentException("Order ID and tracking code are required");
        }

        jdbc.sql("""
                INSERT INTO order_shipping_status (order_id, tracking_code)
                VALUES (:orderId, :trackingCode)
                ON CONFLICT (order_id) DO NOTHING
                """)
                .param("orderId", orderId)
                .param("trackingCode", trackingCode)
                .update();
    }
}
```

`ShippedOrderListener` takes a `ConsumerRecord`, the Kafka client object that holds the topic, partition, offset, key, and value. Passing that object is useful when the Kafka coordinates matter for diagnosis. The method does not store per-record state in fields: both listener threads can call the same Spring bean.

```java
package com.example.shipping;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
public class ShippedOrderListener {
    private final ShipmentProjection projection;

    public ShippedOrderListener(ShipmentProjection projection) {
        this.projection = projection;
    }

    @KafkaListener(
            id = "shipment-listener",
            groupId = "shipping-projection-v1",
            topics = "orders.shipped.v1")
    public void onShipped(ConsumerRecord<String, String> record) {
        projection.recordShipment(record.key(), record.value()); // Finish the write before returning.
    }
}
```

```mermaid
flowchart LR
    R["Kafka record"] --> L["ShippedOrderListener"]
    L --> P["ShipmentProjection"]
    P --> I["PostgreSQL insert"]
    I --> N["New row"]
    I --> E["Existing row kept"]
```
1. The `Kafka record` reaches `ShippedOrderListener` with the deserialized order ID and tracking code.
2. `ShippedOrderListener` passes both values to `ShipmentProjection` and waits for it to finish.
3. `ShipmentProjection` validates the values and issues the `PostgreSQL insert`. Invalid input or a database failure throws rather than reporting success.
4. The `PostgreSQL insert` creates a `New row` when the order ID is absent.
5. The same insert leaves the `Existing row kept` when the primary key already exists. Under the one-shipment rule, no further work is needed.

The insert is **idempotent** for this event: processing the same shipment fact again leaves the table in the same state. It deliberately does not correct a previously stored tracking code. If conflicting values are valid business input, define how to distinguish a duplicate from a correction before using this insert.

**Key points**
- Align a successful listener return with completion of the work you care about.
- Enforce duplicate safety in PostgreSQL, where concurrent writes meet.
- Keep the listener stateless because multiple child containers can call the same bean.

## Under the Hood

### From Annotation to Running Container

The annotation is configuration, not a polling loop. At startup, `KafkaListenerAnnotationBeanPostProcessor` inspects initialized Spring beans for annotated methods. For `onShipped`, it creates a `MethodKafkaListenerEndpoint`: a description containing the bean, the method to invoke, and settings such as the topic and group ID. No record has been read yet.

```mermaid
sequenceDiagram
    participant P as Listener processor
    participant R as Registrar
    participant G as Registry
    participant F as Container factory
    participant C as Parent container
    P->>R: Register method endpoint
    R->>G: Register listener container
    G->>F: Create container
    F-->>G: Return configured parent
    G->>C: Start during context refresh
    C->>C: Start two children
```
1. The `Listener processor` passes the endpoint to the `Registrar`, the `KafkaListenerEndpointRegistrar`. The registrar collects endpoint descriptions so they can be registered after singleton initialization.
2. The `Registrar` asks the `Registry`, the `KafkaListenerEndpointRegistry`, to register the endpoint’s container. The registry tracks the container by `shipment-listener`.
3. The `Registry` calls the `Container factory`. With no factory named in the annotation, the default `ConcurrentKafkaListenerContainerFactory` is used.
4. The `Container factory` returns the configured `Parent container`, a `ConcurrentMessageListenerContainer`. As part of setup, the method endpoint installs a `RecordMessagingMessageListenerAdapter`, which connects record delivery to the method.
5. During context refresh, Spring starts the `Registry` through its lifecycle mechanism. The registry starts the `Parent container` because it is configured to start automatically.
6. The `Parent container` starts two `KafkaMessageListenerContainer` children. Each creates a consumer through the consumer factory, subscribes to the topic, and runs its listener loop on a separate thread.

At the end of registration, Spring knows how to call the method, but it does not know which worker will read which partition. That decision belongs to the group. As the consumers begin polling, they participate in group coordination and receive assignments. When membership changes, Kafka can redistribute partitions; that redistribution is a **rebalance**. This is why you provision the table before starting the application rather than relying on code that runs after the listeners start.

### From Poll to PostgreSQL to Offset Commit

A **poll** is a call to `KafkaConsumer.poll(Duration)` asking the Kafka client for records. A poll can return records the client has already fetched, so it is not necessarily a fresh trip to the broker. The client returns a `ConsumerRecords` collection organized by `TopicPartition`, the pair of topic name and partition number. In record mode, the child container dispatches those records individually on its listener thread.

```mermaid
sequenceDiagram
    participant W as Child thread
    participant K as Kafka consumer
    participant A as Record adapter
    participant L as Shipment listener
    participant D as PostgreSQL
    W->>K: poll
    K-->>W: Return records
    W->>A: onMessage
    A->>L: onShipped
    L->>D: Insert shipment
    D-->>L: Statement committed
    L-->>A: Return
    A-->>W: Return
    W->>K: commitSync
    K-->>W: Commit confirmed
```
1. The `Child thread` calls `poll` on its `Kafka consumer`. This call is part of a loop, not something your method invokes.
2. The `Kafka consumer` returns the records available for delivery, up to the configured count. The records now contain Java strings because the client has already run the deserializers.
3. The `Child thread` calls `onMessage` on the `Record adapter` for one record. It does not start a new thread for that record.
4. The `Record adapter` uses Spring Messaging’s method invocation support to call `onShipped` on the `Shipment listener`. It supplies the original `ConsumerRecord` required by the method signature.
5. The `Shipment listener` invokes `ShipmentProjection`, which uses JDBC to send the insert to `PostgreSQL`. The child thread waits for that work.
6. `PostgreSQL` completes the statement. If the insert is a duplicate, it can succeed without adding a row. In either case the listener can move on only once the database call returns successfully.
7. The `Shipment listener` returns to the `Record adapter`, which returns to the `Child thread`. That normal return marks the end of processing for this record in this example.
8. The `Child thread` calls `commitSync` on the `Kafka consumer` in the normal `RECORD` path with synchronous commits. The consumer sends the new position to the group coordinator, the broker responsible for managing the group, and the call returns successfully when Kafka confirms the commit.

For a record at offset `42`, the processing commit is `43` for that topic and partition. The commit map associates a `TopicPartition` with an `OffsetAndMetadata` value. It does not contain the shipment, update another partition’s position, or delete anything from the topic. Kafka stores the group’s committed positions in its internal `__consumer_offsets` topic.

There are two positions worth keeping separate. The consumer’s current position can advance when `poll` hands a collection of records to the container. The committed position advances according to the acknowledgment mode and the outcome of committing. If one poll hands over 20 records, the client can already know where to read next while the listener is still working through those 20. A replacement consumer resumes from a valid committed position or applies `auto.offset.reset` if there is none. It does not inherit the old consumer’s fetch position.

### See It Yourself

In a local debugger, set breakpoints at `RecordMessagingMessageListenerAdapter.onMessage`, `ShippedOrderListener.onShipped`, and `KafkaConsumer.commitSync`. Send one record and compare `record.offset()` with the offset supplied to the commit call. Look at the thread name at each stop: for a particular record in this example, listener invocation and the processing commit run on the same child thread. Keep pauses short; a long debugger stop can itself cause a rebalance.

After the call completes, ask Kafka for the group’s saved positions:

```bash
kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 \
  --describe \
  --group shipping-projection-v1
```

**Key points**
- Startup builds an endpoint and adapter; runtime polling supplies the records.
- The child thread calls the listener and requests the processing commit.
- A committed offset is the next position to resume from, not proof of an external effect.

## Production Limits and Pitfalls

### Budget for the Whole Poll

The container cannot start its next normal poll while its child thread is busy processing the current records. `max.poll.records` caps how many records a call returns, not how many bytes the client can fetch. `max.poll.interval.ms` limits how long the consumer can go without polling and still remain an active group member. The relevant budget is the time to finish the entire set of returned records, including writes, offset commits, and any waiting on the database connection pool.

In the sample configuration, a poll can deliver 50 records and the interval is 120 seconds. If a database slowdown makes each write take three seconds, the writes alone take 150 seconds. The listener does not have to throw an exception for this to become a group problem.

```mermaid
flowchart LR
    S["Slow PostgreSQL writes"] --> M["Poll deadline missed"]
    M --> A["Partition reassigned"]
    A --> R["Uncommitted record read again"]
    R --> D["Duplicate insert becomes no-op"]
```
1. `Slow PostgreSQL writes` keep the child thread occupied with records from one poll.
2. With the `Poll deadline missed`, the consumer can lose group membership even though its Java call is still running.
3. With the `Partition reassigned` to another consumer, the old thread can still finish a database call. Kafka cannot cancel that call, and the old consumer may no longer be able to commit its position.
4. `Uncommitted record read again` occurs when the replacement starts from the saved position and encounters a record the former owner already wrote.
5. For the same shipment fact, `Duplicate insert becomes no-op` because PostgreSQL checks the order ID’s primary key.

Start by bounding dependency waits and choosing a poll size that leaves time for slow calls, not just typical ones. At three seconds per write, a cap of 10 puts the equivalent set of writes at 30 seconds before other costs. Raising the poll interval may be appropriate for genuinely long work, but it also gives a stuck listener longer before the poll deadline detects it. Adding consumers can make a saturated database worse: each new active child can make another database call, and replicas multiply that pressure.

Watch **lag**, the gap between the group’s committed offset and the end of a partition, alongside write latency and rebalance frequency. If lag grows on just one partition, check whether a few keys dominate its traffic before you increase concurrency. If it grows across all partitions while connection acquisition slows, look at the database and pool first.

### Do Not Detach the Write

This class is intentionally not a Spring bean. It shows what would go wrong if you registered it in place of `ShippedOrderListener`.

```java
package com.example.shipping;

import java.util.concurrent.CompletableFuture;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.kafka.annotation.KafkaListener;

public class UnsafeShippedListener {
    private final ShipmentProjection projection;

    public UnsafeShippedListener(ShipmentProjection projection) {
        this.projection = projection;
    }

    @KafkaListener(
            id = "unsafe-shipment-listener",
            groupId = "shipping-projection-v1",
            topics = "orders.shipped.v1")
    public void onShipped(ConsumerRecord<String, String> record) {
        CompletableFuture.runAsync(
                () -> projection.recordShipment(record.key(), record.value())); // The method does not wait for the write.
    }
}
```

The `void` method returns as soon as the work is scheduled. A later exception belongs to the discarded future, not to the listener invocation. The container can commit the offset while the write is still queued. If the process then exits, the next consumer starts after that record, and the row may never appear. The synchronous call in `ShippedOrderListener` avoids this gap: the database write either finishes or throws before the listener returns.

### Choose the Batch Boundary Deliberately

A **batch listener** receives the records from a poll in one method call. That is separate from `AckMode.BATCH`, which changes the commit boundary. You can have a record listener with batch acknowledgment: the container still calls the method once per record but normally commits after processing the records from the poll. Use a batch listener when your code has useful work to do with the set, such as writing it in bulk, not just to reduce method calls.

This alternative is also not registered as a bean. To try it, register it instead of `ShippedOrderListener` and change the listener acknowledgment mode to `batch`.

```java
package com.example.shipping;

import java.util.List;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.kafka.annotation.KafkaListener;

public class BatchedShippedListener {
    private final ShipmentProjection projection;

    public BatchedShippedListener(ShipmentProjection projection) {
        this.projection = projection;
    }

    @KafkaListener(
            id = "batched-shipment-listener",
            groupId = "shipping-projection-v1",
            topics = "orders.shipped.v1",
            batch = "true")
    public void onShipped(List<ConsumerRecord<String, String>> records) {
        for (ConsumerRecord<String, String> record : records) {
            projection.recordShipment(record.key(), record.value());
        }
    }
}
```

```yaml
spring:
  kafka:
    listener:
      ack-mode: batch
```

This loop shows the boundary; it does not do a bulk insert or put the entire poll in one PostgreSQL transaction. The separate inserts can finish before the batch’s offset commit. If the process exits halfway through, some rows can already exist when those records are read again. Batching can reduce offset commit calls, but it can also increase the amount of completed work that gets repeated.

**Key points**
- Budget for the slowest plausible poll, not the average record.
- Do not return from a `void` listener while its required work is pending.
- Batch delivery and batch acknowledgment are separate choices.

## What KafkaListener Is NOT

### Not an Atomic Commit Across Kafka and PostgreSQL

Atomic work either all takes effect or none of it does. In this application PostgreSQL and Kafka each accept a separate commit. Even with a synchronous listener and synchronous offset commits, the process can exit between the two.

```mermaid
flowchart LR
    D["SQL commit succeeds"] --> X["Process exits and offset commit never takes effect"]
    X --> R["Replacement can reread same offset"]
    R --> P["Primary key keeps one row"]
```
1. `SQL commit succeeds`, so the shipment row survives the process exit.
2. If the offset commit never takes effect, any earlier valid committed position remains in effect. A fresh group may have no committed position yet.
3. The `Replacement can reread same offset` if it is still retained and the committed position or the `earliest` reset places the consumer at or before it. Kafka does not check whether the first SQL write succeeded.
4. The `Primary key keeps one row` when the same shipment fact is processed again. That protection belongs to the database write, not to Kafka’s offset commit.

A manual acknowledgment, where the application explicitly signals completion, cannot close this gap. Neither can wrapping just the SQL in a transaction. The shipment insert is safe to repeat; an additional effect, such as sending a customer notification, needs its own duplicate protection.

### Not a Global Ordering Guarantee

Kafka gives you a read order within a partition. The sample uses `orderId` as the key so that a producer using normal key-based partitioning routes records for the same order to the same partition while the partition count stays fixed. That does not order `order-471` relative to an order on another partition, and it does not guarantee that changing the partition count preserves key placement. Even within one partition, handing work off to independent background tasks can change the order in which effects finish.

### Not an Error-Handling Policy

If validation or SQL throws, the listener call has not returned successfully. Spring Kafka hands the failure to the container’s error-handling path. The configured policy determines whether processing is tried again, whether the record is handed off for recovery, and whether the group can move past it. Catching an exception, logging it, and returning normally removes that choice from the container: it sees success. This lesson establishes the processing boundary; the next lesson covers how to configure that failure policy.

**Key points**
- Kafka offset commits and PostgreSQL commits are independent.
- Ordering belongs to a partition and can be broken by how you execute the work.
- Let failures reach the container when it is responsible for deciding what happens next.

## Putting It All Together

Use a local Kafka broker running in KRaft mode, Kafka’s built-in metadata mode, and a local PostgreSQL database named `shipping`. The commands assume the Kafka CLI scripts are on your path and the `shipping_app` user can create and query the table. Use a fresh development topic and a tracking code you can recognize in the query.

```mermaid
flowchart LR
    P["Create topic and table"] --> A["Start shipping service"]
    A --> S["Publish shipment twice"]
    S --> D["Query shipping table"]
    S --> G["Inspect consumer group"]
```
1. `Create topic and table` provisions the three partitions and the primary key before any listener can read.
2. `Start shipping service` builds and runs the application. Its two consumers join `shipping-projection-v1`.
3. `Publish shipment twice` sends two Kafka records with the same key and value. They are distinct records with distinct offsets, but they represent the same shipment fact.
4. `Query shipping table` checks that only one row exists for the order and that it contains the expected tracking code.
5. `Inspect consumer group` checks the saved position independently. Once both records have been handled and committed, the position on that partition is past both records.

Export `DB_PASSWORD` in the shell that runs `gradle bootRun`, then provision the table and topic. Use replication factor `1` only for the single-broker development environment.

```bash
PGPASSWORD="$DB_PASSWORD" psql \
  -h localhost -U shipping_app -d shipping \
  -v ON_ERROR_STOP=1 -f schema.sql

kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --topic orders.shipped.v1 \
  --partitions 3 --replication-factor 1

gradle bootRun
```

From another terminal, publish the shipment twice. The producer reads the text before the colon as the record key and the text after it as the value.

```bash
printf '%s\n' 'order-471:track-A51' 'order-471:track-A51' |
  kafka-console-producer.sh \
    --bootstrap-server localhost:9092 \
    --topic orders.shipped.v1 \
    --property parse.key=true \
    --property key.separator=:
```

Run this query against `shipping`, and use the group description command from **See It Yourself** to inspect the committed position.

```sql
SELECT order_id, tracking_code
FROM order_shipping_status
WHERE order_id = 'order-471';
```

Expect one row with tracking code `track-A51` on a fresh table. Publishing twice is not the same as forcing Kafka to redeliver one offset; it tests the duplicate behavior of the SQL. Checking the database and the group separately is useful precisely because neither can tell you what the other committed.

**Key points**
- Verify the business result in PostgreSQL and the reading position in Kafka.
- Test duplicate input even when the listener returns only after the write succeeds.
- Start with a bounded synchronous listener; add batching or concurrency for a measured bottleneck.
