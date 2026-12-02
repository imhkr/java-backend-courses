# Messaging with Kafka

On Monday, checkout waits for the warehouse to reserve stock. It also waits for the reporting service to record the sale. The customer needs to know whether the order was accepted, but the request takes as long as all three systems need to respond.

On Friday, checkout saves order `ord-417` and a note saying that it must announce the order, in the same database transaction. It can now tell the customer that the order was accepted. It cannot yet say that stock was reserved.

A separate process sends the announcement to Kafka. The warehouse reads it and reserves stock. Reporting reads the same announcement at its own pace. When reporting is down, the warehouse can keep working, and reporting can resume from where it left off.

The trade changes what can fail. If the warehouse reserves stock and crashes before recording its reading position, it can receive the announcement again. The warehouse must recognize that it already did the work. Kafka gives the two services independent progress; it does not make either service's work happen exactly once.

**Kafka is a distributed log that stores records in ordered partitions and lets independent groups of consumers read those records at their own pace.**

## Choose the Record and Its Key

A *record* is a stored message. It has a key, a value, and optional metadata called headers. Our value is an *event*: a description of something that already happened. `OrderPlaced` says checkout accepted an order. It does not say the warehouse has stock, and it does not ask a specific warehouse instance to do anything.

A *topic* is a named stream of records. We use `orders.placed.v1`. Kafka divides a topic into *partitions*, each an ordered, append-only log. An *offset* is a record's position within one partition. Offset `42` in partition `0` has no ordering relationship with offset `42` in partition `1`.

A *producer* writes records; a *consumer* reads them. Consumers that share a group ID form a *consumer group*. Within a group, a partition is assigned to at most one active member at a time. Different groups have independent assignments and reading positions, so the warehouse and reporting can each process the same event.

```mermaid
flowchart LR
    C["Checkout"] --> T["orders.placed.v1"]
    T --> P0["Partition 0"]
    T --> P1["Partition 1"]
    P0 --> W["Warehouse group"]
    P1 --> W
    P0 --> R["Reporting group"]
    P1 --> R
```
1. `Checkout` announces an accepted order by writing a record to `orders.placed.v1`.
2. `orders.placed.v1` contains `Partition 0` and `Partition 1` in this illustration. Each record goes to one partition, not both.
3. The `Warehouse group` reads both `Partition 0` and `Partition 1`. It can divide those assignments across instances.
4. The `Reporting group` also reads both `Partition 0` and `Partition 1`, independently of the warehouse's assignments and progress.

Use `orderId` as the key. With the default key-based partitioning and a stable partition count, records with the same serialized key go to the same partition. That gives you a place to preserve order for records about the same order *within this topic*. It does not establish order across topics, or fix two producers that publish business changes in the wrong sequence.

Partitioning sets a concurrency limit. A topic with three partitions can keep at most three consumers in one group assigned work from that topic. A fourth consumer can wait for a failure, but it does not increase throughput. The reverse problem is a *hot partition*: one partition receives more work than its consumer can handle, even while other partitions are idle. Keying by a large retailer's `tenantId` instead of `orderId` can create exactly that problem.

Give the event its own `eventId`, separate from the key. The key controls placement; the event ID identifies one occurrence. Two valid events can concern `ord-417`, but re-sending the same event must reuse its original event ID. The warehouse will use that ID to recognize a repeated delivery.

**Key points**
- Choose an event name that states a fact, not a downstream promise.
- Choose the key for the ordering boundary and check how traffic spreads across keys.
- Use separate group IDs for services that each need a copy of the stream.

## Write a Producer and a Consumer

This application publishes an event and records its arrival in a database table that the warehouse can query. The table is the downstream effect in the sample; it is not a stock reservation. The runnable example bypasses the checkout transaction so you can see the Kafka handoff on its own.

Use a Maven project with the Spring Boot `4.2.0` parent. The `spring-boot-starter-kafka` starter supplies Spring for Apache Kafka and the Kafka Java client. The JDBC starter supplies the database access used by the listener, and the Jackson starter supplies the auto-configured `JsonMapper`. Put this in `pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>kafka-orders</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-kafka</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jackson</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Use the Kafka and PostgreSQL services in `compose.yml`. A *broker* is a Kafka server that stores and serves partitions. This local broker also runs the controller role, which manages cluster metadata using Kafka's built-in KRaft quorum mechanism. One broker is enough to observe the client interactions, not enough to tolerate a broker failure.

```yaml
services:
  kafka:
    image: apache/kafka:4.4.0
    ports:
      - "127.0.0.1:9092:9092"
  postgres:
    image: postgres:19
    environment:
      POSTGRES_DB: warehouse
      POSTGRES_USER: warehouse
      POSTGRES_PASSWORD: warehouse
    ports:
      - "127.0.0.1:5432:5432"
```

The `bootstrap-servers` address is the first address the Java client contacts to discover the cluster. The serializers turn producer keys and values into bytes. The deserializers perform the reverse operation for consumers. Use strings at this boundary and explicitly map the event to JSON with Jackson, so the message does not depend on a Java class name in a header.

Put the following in `src/main/resources/application.yml`. An *offset commit* records the next position a group should read from a partition when it resumes. `enable-auto-commit: false` disables the Kafka client's periodic commits; `ack-mode: record` tells the Spring listener container to commit after successfully handling an individual record.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    producer:
      acks: all
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
      properties:
        "[enable.idempotence]": true
    consumer:
      group-id: warehouse-v1
      auto-offset-reset: earliest
      enable-auto-commit: false
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
    listener:
      ack-mode: record
  datasource:
    url: jdbc:postgresql://localhost:5432/warehouse
    username: warehouse
    password: warehouse
  sql:
    init:
      mode: always
```

`auto-offset-reset: earliest` starts at the earliest retained offset when the group has no usable committed position. It does not rewind a group that has a valid committed offset. Producer idempotence, another setting here, lets Kafka recognize a retried send from the producer protocol. It does not identify two application calls that publish the same `eventId`.

Create `src/main/resources/schema.sql`. The primary key is a database-enforced uniqueness rule; one logical event can create at most one row.

```sql
CREATE TABLE IF NOT EXISTS warehouse_order_work (
    event_id uuid PRIMARY KEY,
    order_id text NOT NULL,
    item_count integer NOT NULL CHECK (item_count > 0)
);
```

Create the following Java types as separate files under `src/main/java/com/example/orders/`. The application declares the topic explicitly and publishes once when started with the `demo` profile. The single replica matches the one-broker lab. Three partitions leave room to try more than one warehouse consumer.

```java
package com.example.orders;

import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.apache.kafka.clients.admin.NewTopic;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Profile;
import org.springframework.kafka.config.TopicBuilder;

@SpringBootApplication
public class OrderMessagingApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderMessagingApplication.class, args);
    }

    @Bean
    NewTopic orderPlacedTopic() {
        return TopicBuilder.name("orders.placed.v1")
                .partitions(3)
                .replicas(1)
                .build();
    }

    @Bean
    @Profile("demo")
    ApplicationRunner publishDemoOrder(OrderPublisher publisher) {
        return args -> publisher.publish(new OrderPlaced(
                UUID.fromString("84d61afb-4b87-42e4-8e38-2f0c26ebee5c"),
                "ord-417", 2)).get(10, TimeUnit.SECONDS);
    }
}
```

```java
package com.example.orders;

import java.util.UUID;

public record OrderPlaced(UUID eventId, String orderId, int itemCount) {
}
```

```java
package com.example.orders;

import java.util.concurrent.CompletableFuture;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.support.SendResult;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

@Component
public class OrderPublisher {

    private final KafkaTemplate<String, String> kafka;
    private final JsonMapper json;

    public OrderPublisher(KafkaTemplate<String, String> kafka, JsonMapper json) {
        this.kafka = kafka;
        this.json = json;
    }

    public CompletableFuture<SendResult<String, String>> publish(OrderPlaced event) {
        return kafka.send("orders.placed.v1", event.orderId(),
                json.writeValueAsString(event));
    }
}
```

```java
package com.example.orders;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

@Component
public class WarehouseListener {

    private final JdbcTemplate jdbc;
    private final JsonMapper json;

    public WarehouseListener(JdbcTemplate jdbc, JsonMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @KafkaListener(topics = "orders.placed.v1")
    public void accept(String payload) {
        OrderPlaced event = json.readValue(payload, OrderPlaced.class);
        jdbc.update("""
                INSERT INTO warehouse_order_work (event_id, order_id, item_count)
                VALUES (?, ?, ?)
                ON CONFLICT (event_id) DO NOTHING
                """, event.eventId(), event.orderId(), event.itemCount());
    }
}
```

The `CompletableFuture` represents the result of sending. Its successful completion is a broker acknowledgment under the configured acknowledgment policy, not a warehouse acknowledgment. The startup runner waits up to ten seconds *on the returned future* so a failed demo send is visible. The call to `send` can itself wait for metadata or buffer capacity before returning. A timeout waiting on the future is not proof that the record was never stored.

```mermaid
flowchart LR
    D["Demo runner"] --> P["OrderPublisher"]
    P --> K["Kafka"]
    K --> F["Send future"]
    K --> L["WarehouseListener"]
    L --> S["PostgreSQL"]
```
1. The `Demo runner` calls `OrderPublisher` with `ord-417` and a fixed event ID.
2. `OrderPublisher` sends the event to `Kafka` as JSON, keyed by `ord-417`.
3. The outcome from `Kafka`, as observed by the producer, resolves the `Send future`. It says nothing about when the listener will run.
4. `Kafka` supplies the stored record to the consumer that invokes `WarehouseListener`.
5. `WarehouseListener` inserts into `PostgreSQL`. If the same event ID is already present, PostgreSQL leaves the original row untouched.

From the project directory, start the services and run the application. If the containers are still starting, wait until the Kafka listener and PostgreSQL are ready before running Maven.

```bash
docker compose up -d
mvn spring-boot:run -Dspring-boot.run.profiles=demo
```

In another terminal, query the downstream state. Run the application again with the same profile after stopping it. It publishes another Kafka record, but the query still finds one row for that event ID.

```bash
docker compose exec postgres psql -U warehouse -d warehouse -c \
  "SELECT event_id, order_id, item_count FROM warehouse_order_work WHERE order_id = 'ord-417';"
```

**Key points**
- Use an explicit message format and pass the business key separately.
- Observe the send result; a successful send is not a successful business operation downstream.
- Let a database uniqueness constraint make the downstream insert safe to repeat.

## Under the Hood

### What Starts Before the First Send

Spring Boot uses `spring.kafka.*` to configure the producer factory, `KafkaTemplate`, consumer factory, and default listener container factory. Factories hold client configuration; they are not the broker connections themselves. `KafkaAdmin` uses the `NewTopic` bean to provision the topic during startup. In production, you can provision topics separately so application credentials do not need topic administration privileges.

`KafkaListenerAnnotationBeanPostProcessor` discovers `@KafkaListener` on `WarehouseListener` and registers an endpoint through the listener infrastructure. The endpoint describes which topic to subscribe to and which bean method to invoke. The `KafkaListenerEndpointRegistry` manages the endpoint's container lifecycle. A `ConcurrentMessageListenerContainer` runs one or more child `KafkaMessageListenerContainer` instances; this example runs one. Each child has a consumer and a thread that drives its poll loop. Merely instantiating `WarehouseListener` would not start a loop or join a group.

### From `send` to the Broker

```mermaid
sequenceDiagram
    participant App as Publisher
    participant T as Template
    participant P as Producer
    participant L as Leader
    participant R as Followers
    App->>T: send with key and JSON
    T->>P: send record with callback
    P->>P: obtain metadata, serialize, and enqueue
    par Calling thread
        P-->>T: return after enqueue
        T-->>App: return send future
    and Sender thread
        P->>L: send batch
        L->>L: append records and assign offsets
        opt Partition has followers
            R->>L: fetch leader records
            L-->>R: return records
            R->>R: append records locally
            R->>L: report replicated position in a later fetch
        end
        L-->>P: acknowledge batch
        P-->>T: invoke callback
        T->>T: complete send future
    end
```
1. `Publisher` calls `Template`, the `KafkaTemplate`, with the order key and JSON value.
2. `Template` constructs a `ProducerRecord` and calls `Producer`, the `KafkaProducer`, with a callback to report success or failure.
3. `Producer` obtains topic metadata if needed, serializes the key and value, chooses a partition, and appends the bytes to a client-side batch. It returns to `Template` once the record is queued on this successful path.
4. `Template` returns the send future to `Publisher`. A busy or unavailable cluster can make the enqueue step wait; returning the future is not the same as completing it.
5. `Producer` uses its sender thread to send the batch to `Leader`, the broker responsible for accepting writes to the partition. The network work can overlap the return to `Publisher`.
6. `Leader` appends the batch to the partition log and assigns offsets.
7. `Followers`, brokers holding the other copies of the partition, fetch records from `Leader`. `Leader` returns the records; `Followers` append them to their logs and report their progress through subsequent fetch requests.
8. `Leader` acknowledges the batch when the replication requirement for `acks=all` is satisfied. The local one-broker demo has no `Followers`, so the replication steps do not occur there.
9. `Producer` invokes the callback; `Template` completes the future with the send result, which `Publisher` can observe.

The `DefaultKafkaProducerFactory` normally creates the nontransactional producer on demand and lets sends share it. Inside the client, `RecordAccumulator` groups queued records by topic and partition. `Sender` drains batches and drives network I/O on the producer's background thread. A batch saves request overhead; waiting briefly to build it can add latency to lightly loaded traffic. Neither the producer buffer nor the returned future is durable storage on your application host.

For `acks=all`, the leader waits for the replicas in the *in-sync replica set*: the copies that are sufficiently caught up to participate in acknowledging writes. It also enforces the topic's `min.insync.replicas` requirement for such writes. If you need the write to survive the loss of a broker, one replica is insufficient regardless of the `acks` setting. An acknowledgment is also not a promise that every replica performed a disk flush for that individual send.

### From a Poll to a Committed Offset

```mermaid
sequenceDiagram
    participant C as Container
    participant K as Consumer
    participant B as Kafka
    participant W as Listener
    participant D as Database
    C->>K: poll
    opt Fetch needed to supply this poll
        K->>B: fetch records for assigned partitions
        B-->>K: return batches
    end
    K-->>C: return deserialized records from the fetch buffer
    C->>W: invoke accept
    W->>D: insert if absent
    D-->>W: finish statement
    W-->>C: return successfully
    C->>K: commit next offset
    K->>B: store group offset
    B-->>K: acknowledge commit
    K-->>C: commit returns
```
1. `Container` calls `poll` on `Consumer`, a `KafkaConsumer`, on the container's consumer thread.
2. `Consumer` fetches from `Kafka` for assigned partitions. `Kafka` returns batches that the client can buffer before a `poll` returns them.
3. `Consumer` deserializes the bytes and hands `ConsumerRecords` back to `Container`.
4. `Container` adapts the record to the listener method and calls `Listener` with the string payload on the same thread.
5. `Listener` parses the JSON and asks `Database` to insert the event ID if absent. The single statement completes with auto-commit in this example.
6. `Listener` returns normally only after the database call succeeds. That is the success signal `Container` sees.
7. With record acknowledgment and the container's default synchronous commits, `Container` asks `Consumer` to commit the next offset. `Consumer` sends it to the group coordinator in `Kafka`; the acknowledgment comes back before the commit returns successfully to `Container`.

The *group coordinator* is a broker that manages group membership and committed offsets. A *rebalance* changes partition assignments, for example when another warehouse instance joins. Kafka stores group offsets in its internal `__consumer_offsets` topic. After a rebalance or restart, an assigned consumer can resume from the group's committed position, provided that position is still available.

After the listener successfully handles offset `42`, the container asks the consumer to commit `43`, the next position, not `42`. The client's current reading position may already be farther ahead because `poll` returned several records. That local position is not a promise about what the group can safely skip on restart.

The database insert and the offset commit are two different operations on two different systems. If the process dies after the insert and before the commit, the next consumer may see `42` again. The uniqueness constraint turns the second insertion into a no-op. A successful duplicate check still lets the listener return normally and advance the group.

### See It Yourself

Set a breakpoint on `jdbc.update` in `WarehouseListener.accept`, then step over it and pause before the method returns. The warehouse row is now visible to a separate database session. In another terminal, inspect the group's committed position. Resume the listener and run the group command again. For this observation, avoid pausing longer than the consumer's poll interval limit; otherwise a rebalance can become part of what you observe.

```bash
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 \
  --describe --group warehouse-v1
```

Find the partition that received the record. `CURRENT-OFFSET` is the committed position for the group. `LOG-END-OFFSET` is the end position of the partition log; `LAG` expresses the distance between the two when both are known. Unlike a row query, a committed position tells you how far the *group* has acknowledged, not what any particular business record means.

**Key points**
- Spring prepares listener infrastructure at startup; client threads do the send and poll work at runtime.
- The producer completes the future on a broker result, not when it adds bytes to its local batch.
- The database can get ahead of the committed offset. Design for the record to come back.

## Design for Failure and Load

The first production problem is publishing a fact that must agree with a database write. Consider checkout code that runs both operations in a database transaction:

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;

public class UnsafeCheckout {

    private final JdbcTemplate jdbc;
    private final OrderPublisher publisher;

    public UnsafeCheckout(JdbcTemplate jdbc, OrderPublisher publisher) {
        this.jdbc = jdbc;
        this.publisher = publisher;
    }

    @Transactional
    public void accept(String orderId, int itemCount) {
        jdbc.update("INSERT INTO orders (order_id, item_count) VALUES (?, ?)",
                orderId, itemCount);
        publisher.publish(new OrderPlaced(UUID.randomUUID(), orderId, itemCount));
    }
}
```

The `publisher.publish(...)` line starts a separate Kafka write. Even if Spring manages the `UnsafeCheckout` instance and applies its database transaction, Kafka can accept the event before the database rolls back. The database can also commit and leave no event if the asynchronous send fails. Waiting for the future before returning does not make the two operations atomic: a successful Kafka send still cannot be undone by a later database commit failure.

A *transactional outbox* is a table of records to publish, written in the same database transaction as the business data. A *relay* is a separate worker that reads committed outbox rows, sends them to Kafka, and marks them sent after broker acknowledgment. This moves the uncertain operation out of the checkout transaction while leaving a durable record of work to do.

These are checkout-side tables, separate from the demo's warehouse schema:

```sql
CREATE TABLE orders (
    order_id text PRIMARY KEY,
    item_count integer NOT NULL CHECK (item_count > 0)
);

CREATE TABLE order_outbox (
    event_id uuid PRIMARY KEY,
    order_id text NOT NULL REFERENCES orders (order_id),
    item_count integer NOT NULL CHECK (item_count > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz
);
```

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OutboxCheckout {

    private final JdbcTemplate jdbc;

    public OutboxCheckout(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void accept(String orderId, int itemCount) {
        jdbc.update("INSERT INTO orders (order_id, item_count) VALUES (?, ?)",
                orderId, itemCount);
        jdbc.update("""
                INSERT INTO order_outbox (event_id, order_id, item_count)
                VALUES (?, ?, ?)
                """, UUID.randomUUID(), orderId, itemCount);
    }
}
```

The `INSERT INTO order_outbox` is part of the same database transaction as `INSERT INTO orders`. Call `accept` through the Spring-managed bean, using the same data source for both writes. In the relay, rebuild `OrderPlaced` from the stored fields, including the stored event ID. Once the send future succeeds, update `published_at`. If the relay dies before that update commits, another attempt sends the same event again. The listener's conflict check is what makes that retry acceptable.

```mermaid
flowchart TD
    A["Checkout transaction"] --> O["Committed outbox row"]
    O --> R["Relay sends row"]
    R --> Q{"Acknowledgment observed"}
    Q -->|Yes| M["Mark published"]
    Q -->|No| B["Leave pending"]
    B --> R
```
1. The `Checkout transaction` stores the order and produces a `Committed outbox row` only if both writes commit.
2. `Relay sends row` publishes the stored fields with the same key and event ID on every attempt.
3. At `Acknowledgment observed`, the relay checks the send result. When the answer is yes, `Mark published` records completion. A crash before that mark commits leaves the row eligible for another send.
4. When the answer is no, `Leave pending` keeps the row available for `Relay sends row` to try later. Not observing an acknowledgment does not prove that Kafka did not store the record.

The outbox is not free. Track the age of the oldest pending row, limit retry rates during outages, and clean up sent rows. If you run several relay workers, coordinate their claims so they do not all choose the same pending rows. If you later add multiple ordered events for an order, the relay must send them in business order; using the same Kafka key does not sort records the relay sends out of order.

On the consumer side, avoid returning success before the work is done. Submitting the JDBC call to another thread and returning from `accept` would allow the container to commit before that thread even starts the insert. Likewise, catching a database exception and returning normally reports success. The sample makes the database call on the consumer thread and lets failures reach the container.

Set a retry policy deliberately. A *poison record* is one that keeps failing, for example because its JSON is invalid. Repeating it cannot repair the payload. A dead-letter topic is a separate topic that keeps a failed record for investigation or repair. Spring Kafka provides `DefaultErrorHandler` for bounded retries and `DeadLetterPublishingRecoverer` for routing exhausted records. If you advance the offset after routing one, confirm that the routing write succeeded and alert on it. Moving past the record also means later records can take effect without it; that may be unacceptable for strictly ordered work.

Treat slow work differently from bad data. `max.poll.interval.ms` bounds the time a consumer can go without calling `poll` before the group can reassign its work. For a record listener, that time includes the work for records returned by the previous poll and any commit or retry delays. Tune `max.poll.records` with measured handler times, and give database calls finite timeouts. Increasing consumer concurrency trades lag for database load; stop adding consumers when the database is already saturated.

For a real cluster, decide how much unavailability you prefer over writing with too few copies. A common policy is three replicas across brokers, `min.insync.replicas=2`, and `acks=all`. It can accept writes with two in-sync copies and rejects them if only one remains. Monitor lag per partition, not just the group total, so one hot partition cannot hide. Also monitor retention headroom: lag is recoverable only while Kafka still retains the records you need.

**Key points**
- Store the outbox row and the business change in one database transaction.
- Let the relay retry with a stable event ID; make its consumers safe to repeat.
- Budget poll time, database capacity, retry time, and retention together.
- Decide whether a failed record may be skipped before enabling dead-letter recovery.

## What Kafka Is NOT

```mermaid
flowchart TD
    Q{"What must the caller know"}
    Q -->|"Answer now"| H["Request response"]
    Q -->|"Act later"| K["Kafka event"]
    K --> I["Repeat-safe effect"]
    K --> L["Finite retained history"]
```
1. Start at `What must the caller know`: decide whether the caller needs another system's answer before it can continue.
2. `Answer now` leads to `Request response`. A synchronous call can return the downstream decision directly to the caller.
3. `Act later` leads to `Kafka event`. Publish a fact when the receiving services can react independently.
4. With a `Kafka event`, build a `Repeat-safe effect` because a crash can cause redelivery.
5. Also plan for `Finite retained history`: a slow or stopped consumer can catch up only while the records it needs still exist.

### A Synchronous Request in Disguise

If checkout must refuse the sale when there is no stock, it needs a reservation decision before answering. Publishing `OrderPlaced` and waiting for a matching event adds two messaging paths, a timeout, and a new question: what should checkout do if the reply comes after the timeout? Use a direct request when that is the interaction you need. Keep the event for work that can start after acceptance.

### An Exactly-Once Guarantee for External Effects

Kafka transactions can make a consume-transform-produce flow atomic *within Kafka*: a producer transaction can commit output records and the input group's offsets together, and consumers using `read_committed` do not see aborted output. That boundary does not include a JDBC write, a card charge, or an email. For those effects, use uniqueness or an idempotency key at the system that performs the effect. An idempotency key lets the receiver recognize a repeat as the same operation rather than a second instruction.

### A Permanent Audit Archive

Retention is the policy that limits how long or how much Kafka keeps. On a topic with deletion retention, old log segments can disappear even if a group has never read them. The presence of a group or an offset does not pin those segments in place. If regulators or operators need a permanent record, write to a store with the required retention and access controls. Use Kafka replay to recover or rebuild within the history you actually keep.

**Key points**
- Use request-response when the downstream answer is part of the caller's contract.
- Keep Kafka's transaction guarantee separate from the guarantee of an external effect.
- Size retention for realistic recovery time; use a separate archive when necessary.

## Putting It All Together

The production path starts with a clear customer promise. Checkout accepts `ord-417` when it commits the order and its outbox row. The relay announces that fact. The warehouse records the work and can report its own result later. Each successful step has a different meaning, and none borrows certainty from a later step.

```mermaid
flowchart LR
    C["Checkout commit"] --> R["Outbox relay"]
    R --> K["Kafka record"]
    K --> W["Warehouse group"]
    K --> A["Reporting group"]
    W --> L["Warehouse listener"]
    L -->|Insert if absent| D["Warehouse database"]
    D -->|Statement succeeds| L
    L -->|Returns successfully| C2["Warehouse listener container"]
    C2 -->|Commit next offset through consumer| O["Kafka group coordinator"]
```
1. `Checkout commit` saves the order and the outbox entry, giving checkout a durable basis for its acceptance response.
2. `Outbox relay` reads the committed entry and creates a `Kafka record` keyed by order ID. It can try again with the same event ID if the send outcome is uncertain.
3. The `Kafka record` is available independently to the `Warehouse group` and the `Reporting group`. Reporting can fall behind without changing the warehouse's reading position.
4. Within the `Warehouse group`, the `Warehouse listener` inserts into the `Warehouse database` if the event is absent, and the database reports that the statement succeeded. The database makes a repeated delivery of the same event a no-op.
5. After that write succeeds, the `Warehouse listener` returns successfully to the `Warehouse listener container`, which commits the next offset through its consumer to the `Kafka group coordinator`. A crash between the write and the commit can cause the record to be delivered again if it is still retained. The uniqueness constraint prevents the repeated delivery from inserting a second row.

Before adding reporting, prove the warehouse path in two runs. First publish the demo event and inspect both the row and the group position. Then publish the same event ID again: the group's position should advance as another record is handled, but the row count for that event ID should stay at one. Those two observations distinguish repeated *delivery* from a repeated *effect*.

When you deploy the relay, test the other gap: stop Kafka, accept an order, and verify that the order and its pending outbox row both exist. Restore Kafka and verify that the relay marks the row sent only after a broker acknowledgment. The delay from order acceptance to warehouse work is now a measurable service property. Track it rather than making the checkout request wait for it.

**Key points**
- Name the exact step that lets checkout tell the customer the order was accepted.
- Test the gaps between database commits, Kafka acknowledgments, and offset commits.
- Measure end-to-end delay as well as consumer lag; either side of Kafka can be the bottleneck.
