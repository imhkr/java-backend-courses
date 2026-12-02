# RabbitMQ vs Kafka

An order service saves order `O-4107` and tells the shipping service to prepare a shipment. Shipping has four workers, but only one should handle each delivery. When shipping goes offline, the order service still needs somewhere to put the work.

RabbitMQ fits that first requirement. It is a message broker: a server that accepts messages from senders and makes them available to receivers. It can put each shipping request in a queue, a waiting list that workers drain. When a worker reports completion, the queue no longer needs that delivery.

Three months later, the audit team asks for every order placed last week. Shipping has already completed those jobs, so its empty queue cannot answer the question. Keeping another queue from now on can help with future orders, but it cannot recover last week’s messages.

Kafka offers a different contract. It keeps events in a log, an ordered history whose lifetime does not depend on whether any one reader has finished. Shipping can resume where it stopped, and audit can start earlier without changing shipping’s progress.

**RabbitMQ vs Kafka is a choice between routing work into queues that workers drain and retaining events in logs that independent readers can revisit.**

## Choose the Contract Before the Broker

`OrderPlaced` is an event: a statement that an order was placed. `CreateShipment` would be a command: a request to do something. Either broker can carry either kind of message. The useful question is what the receiver needs the broker to remember after processing succeeds.

In RabbitMQ, a publisher sends a message to an **exchange**, which routes messages. A **binding** connects an exchange to a queue and tells the exchange which messages belong there. A topic exchange matches a **routing key**, such as `order.placed`, against its bindings. A worker sends an **acknowledgment**, or ack, to settle a delivery. Other copies routed to other queues are unaffected.

In Kafka, a **topic** is a named collection of event records divided into **partitions**. Each partition is an ordered log. An **offset** identifies a record’s position within one partition. A **consumer group** is a set of readers that share the work of reading a topic. Each group saves its own position in each partition, so shipping can move forward without moving audit forward.

```mermaid
flowchart LR
    E["OrderPlaced"] --> R["RabbitMQ exchange"]
    R --> Q["Shipping queue"]
    Q --> W["One shipping worker"]
    E --> K["Kafka topic"]
    K --> S["Shipping group"]
    K --> A["Audit group"]
```

1. `OrderPlaced` is the same business event in both examples. The two branches are alternatives, not an instruction to publish twice.
2. On the RabbitMQ branch, the `RabbitMQ exchange` matches `order.placed` against a binding and routes the message to the `Shipping queue`.
3. The `Shipping queue` delivers the message to `One shipping worker`. Other workers on that queue compete for other deliveries; a failure can cause this delivery to be tried again.
4. On the Kafka branch, the `Kafka topic` stores the event in one partition. Reading the record does not remove it.
5. The `Shipping group` reads the record and saves its position independently.
6. The `Audit group` reads the same record and saves its own position, independently of shipping. Audit can start later if the record is still retained and its starting offset includes that record.

The distinction changes the cost of a new reader. A second RabbitMQ queue receives its own deliveries from the time its binding is in place. That queue can accumulate a backlog even when shipping is healthy. A second Kafka group adds read traffic and its own progress records, but it does not need another copy of the topic log just to read it.

Parallelism changes too. Four RabbitMQ workers can consume from one queue. Four Kafka consumers in one group need at least four assigned partitions to keep all four reading at once. Extra consumers do not split a busy partition within that group. More partitions can help when work spreads across them; they do not help much when one order key accounts for most of the traffic.

**Key points**
- RabbitMQ routes messages to queues; workers on a queue compete for deliveries.
- Kafka groups share work within a group and read independently across groups.
- Decide what a new reader should see after the first reader finishes.

## Publish and Process the Same Event

The lab sends two identifiers: order ID `O-4107` identifies the business entity, and event ID `E-9001` identifies this particular occurrence. An order can have several events, so using the order ID to suppress duplicates would also suppress legitimate later events. A retry must reuse the original event ID.

RabbitMQ carries the event ID in the message properties and the order ID in the body. Kafka carries the order ID as the **record key**, which the default producer uses to choose a partition, and the event ID as the value. The two fields are enough to show the broker contracts without introducing a serialization format.

```mermaid
flowchart LR
    P["Java publisher"] --> X["RabbitMQ orders exchange"]
    X -->|"Matching binding"| R["RabbitMQ shipping queue"]
    P --> K["Kafka orders topic"]
    R --> W["RabbitMQ worker"]
    K --> C["Kafka worker"]
    W --> D["Shipping requests table"]
    C --> D
```

1. The `Java publisher` sends an event down one branch at a time.
2. On the RabbitMQ branch, the exchange routes the event to the `RabbitMQ shipping queue`, which pushes it to the `RabbitMQ worker`.
3. On the Kafka branch, the producer appends the event to the `Kafka orders topic`, which the `Kafka worker` reads by polling.
4. Either worker writes to the `Shipping requests table`. The table keys rows by event ID, so processing the same event twice still creates only one row.

### Set Up the Lab

Use an existing RabbitMQ endpoint, a Kafka cluster running in KRaft mode, and a PostgreSQL database and user both named `orders`. KRaft is Kafka’s mechanism for replicating cluster metadata among controllers. The Kafka topic command later in the lesson assumes three brokers. For a one-broker lab, change both the replication factor and minimum in-sync replica count to `1`; that exercises the client code, not failure tolerance.

Save this as `build.gradle`. Put the Java classes under `src/main/java/com/example/messaging/`, one file per class.

```groovy
plugins {
    id 'application'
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
    implementation 'org.springframework.boot:spring-boot-starter-jdbc'
    implementation 'com.rabbitmq:amqp-client'
    implementation 'org.apache.kafka:kafka-clients'
    runtimeOnly 'org.postgresql:postgresql'
}

application {
    mainClass = 'com.example.messaging.MessagingLab'
}
```

Use `src/main/resources/application.yml`. The credential defaults are for local development only.

```yaml
spring:
  main:
    web-application-type: none
  datasource:
    url: "${DB_URL:jdbc:postgresql://localhost:5432/orders}"
    username: "${DB_USER:orders}"
    password: "${DB_PASSWORD:orders}"

messaging:
  rabbit-uri: "${RABBIT_URI:amqp://guest:guest@localhost:5672/%2F}"
  kafka-bootstrap-servers: "${KAFKA_BOOTSTRAP_SERVERS:localhost:9092}"
```

Save the table definition as `lab.sql`. Apply it with `psql -h localhost -U orders -d orders -f lab.sql` before starting a worker.

```sql
CREATE TABLE IF NOT EXISTS shipping_requests (
    event_id text PRIMARY KEY,
    order_id text NOT NULL
);
```

The shipment request is the durable effect in this lab. The single SQL statement runs outside an enclosing transaction, so a normal return means the database has committed the insert or found the event ID already present. In an application that writes several rows in one transaction, wait for that transaction to commit before reporting broker progress.

```java
package com.example.messaging;

import org.springframework.jdbc.core.JdbcTemplate;

final class ShippingStore {
    private final JdbcTemplate jdbc;

    ShippingStore(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    void record(String eventId, String orderId) {
        jdbc.update("""
                INSERT INTO shipping_requests (event_id, order_id)
                VALUES (?, ?)
                ON CONFLICT (event_id) DO NOTHING
                """, eventId, orderId);
    }
}
```

### RabbitMQ: Check Routing and Acknowledge the Delivery

A **quorum queue** is a replicated RabbitMQ queue that uses Raft, a consensus protocol, to agree on state changes across queue members. A **channel** is a logical session on a RabbitMQ connection. The publisher uses a channel to request **publisher confirms**, which report whether RabbitMQ accepted a publication. The worker uses a separate channel to acknowledge deliveries.

A confirm alone does not prove routing succeeded. With the `mandatory` flag set, RabbitMQ returns a message that matched no queue. This example publishes one message per channel, so one return slot is enough. The worker uses a **prefetch** of one, which limits it to one unacknowledged delivery at a time.

```java
package com.example.messaging;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

import com.rabbitmq.client.AMQP;
import com.rabbitmq.client.BuiltinExchangeType;
import com.rabbitmq.client.Channel;
import com.rabbitmq.client.ConnectionFactory;

final class RabbitOrders {
    private static final String EXCHANGE = "orders";
    private static final String QUEUE = "shipping.orders";
    private static final String ROUTING_KEY = "order.placed";

    private final ConnectionFactory connections;
    private final ShippingStore store;

    RabbitOrders(ConnectionFactory connections, ShippingStore store) {
        this.connections = connections;
        this.store = store;
    }

    void publish(String eventId, String orderId, String routingKey) throws Exception {
        try (var connection = connections.newConnection();
             var channel = connection.createChannel()) {
            declare(channel);
            channel.confirmSelect();

            var returned = new AtomicReference<String>();
            channel.addReturnListener(message -> returned.set(message.getReplyText()));

            var properties = new AMQP.BasicProperties.Builder()
                    .messageId(eventId)
                    .contentType("text/plain")
                    .deliveryMode(2)
                    .build();
            channel.basicPublish(EXCHANGE, routingKey, true, properties,
                    orderId.getBytes(StandardCharsets.UTF_8)); // Return unroutable messages.
            channel.waitForConfirmsOrDie(5_000);
            if (returned.get() != null) {
                throw new IllegalStateException("Unroutable order: " + returned.get());
            }
        }
    }

    void consume() throws Exception {
        try (var connection = connections.newConnection();
             var channel = connection.createChannel()) {
            declare(channel);
            channel.basicQos(1);

            var stopped = new CompletableFuture<Void>();
            channel.addShutdownListener(stopped::completeExceptionally);
            channel.basicConsume(QUEUE, false, (consumerTag, delivery) -> {
                try {
                    store.record(delivery.getProperties().getMessageId(),
                            new String(delivery.getBody(), StandardCharsets.UTF_8));
                    channel.basicAck(delivery.getEnvelope().getDeliveryTag(), false);
                } catch (Exception failure) {
                    stopped.completeExceptionally(failure);
                }
            }, consumerTag -> stopped.completeExceptionally(
                    new IllegalStateException("Subscription cancelled: " + consumerTag)));

            stopped.get();
        }
    }

    private static void declare(Channel channel) throws IOException {
        channel.exchangeDeclare(EXCHANGE, BuiltinExchangeType.TOPIC, true);
        channel.queueDeclare(QUEUE, true, false, false, Map.of("x-queue-type", "quorum"));
        channel.queueBind(QUEUE, EXCHANGE, ROUTING_KEY);
    }
}
```

The `false` in `basicConsume` disables automatic acknowledgment. If the SQL write fails, the worker does not ack; it exits and closes its channel. RabbitMQ can then make the unacknowledged delivery available again, subject to the queue’s delivery limits and policies. A production worker needs a policy for messages that fail repeatedly, not just a supervisor that restarts it immediately.

### Kafka: Wait for Produce Success and Commit the Next Offset

The producer uses `acks=all`: it requests acknowledgment based on replication to the partition’s in-sync replicas, the replicas tracking the leader closely enough to be counted. Producer idempotence lets Kafka recognize eligible produce retries from the client. It does not deduplicate separate business publications of the same event.

The consumer turns off automatic offset commits. Each successful record updates the candidate next offset for its partition. The consumer sends the candidates only after the whole batch succeeds.

```java
package com.example.messaging;

import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

final class KafkaOrders {
    private static final String TOPIC = "orders.events";

    private final String bootstrapServers;
    private final ShippingStore store;

    KafkaOrders(String bootstrapServers, ShippingStore store) {
        this.bootstrapServers = bootstrapServers;
        this.store = store;
    }

    void publish(String eventId, String orderId) throws Exception {
        Map<String, Object> settings = Map.of(
                ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers,
                ProducerConfig.ACKS_CONFIG, "all",
                ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);

        try (var producer = new KafkaProducer<>(
                settings, new StringSerializer(), new StringSerializer())) {
            producer.send(new ProducerRecord<>(TOPIC, orderId, eventId)).get();
        }
    }

    void consume(String groupId) {
        Map<String, Object> settings = Map.of(
                ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers,
                ConsumerConfig.GROUP_ID_CONFIG, groupId,
                ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false,
                ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest",
                ConsumerConfig.MAX_POLL_RECORDS_CONFIG, 16);

        try (var consumer = new KafkaConsumer<>(
                settings, new StringDeserializer(), new StringDeserializer())) {
            consumer.subscribe(List.of(TOPIC));
            while (!Thread.currentThread().isInterrupted()) {
                var records = consumer.poll(Duration.ofSeconds(1));
                var nextOffsets = new HashMap<TopicPartition, OffsetAndMetadata>();

                for (var record : records) {
                    store.record(record.value(), record.key());
                    var partition = new TopicPartition(record.topic(), record.partition());
                    nextOffsets.put(partition, new OffsetAndMetadata(record.offset() + 1));
                }

                if (!nextOffsets.isEmpty()) {
                    consumer.commitSync(nextOffsets); // Save progress only after the writes.
                }
            }
        }
    }
}
```

Batch commits reduce commit calls. They also enlarge the amount of already-completed work that may repeat if a late record in a batch fails. `earliest` means start at the earliest available offset when the group lacks a usable offset; it does not rewind a group with valid saved progress.

### Wire the Commands

Spring Boot supplies the database connection pool and `JdbcTemplate`. The runner selects one publisher or worker per process. The lab opens a fresh publisher connection or producer for each command to keep the lifecycle visible. A publishing service should reuse those resources rather than reconnect for each event.

```java
package com.example.messaging;

import com.rabbitmq.client.ConnectionFactory;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;

@SpringBootApplication
@EnableConfigurationProperties(MessagingLab.Settings.class)
public class MessagingLab {
    @ConfigurationProperties("messaging")
    public record Settings(String rabbitUri, String kafkaBootstrapServers) {}

    public static void main(String[] arguments) {
        SpringApplication.run(MessagingLab.class, arguments).close();
    }

    @Bean
    ShippingStore shippingStore(JdbcTemplate jdbc) {
        return new ShippingStore(jdbc);
    }

    @Bean
    RabbitOrders rabbitOrders(Settings settings, ShippingStore store) throws Exception {
        var factory = new ConnectionFactory();
        factory.setUri(settings.rabbitUri());
        factory.setAutomaticRecoveryEnabled(false);
        return new RabbitOrders(factory, store);
    }

    @Bean
    KafkaOrders kafkaOrders(Settings settings, ShippingStore store) {
        return new KafkaOrders(settings.kafkaBootstrapServers(), store);
    }

    @Bean
    ApplicationRunner commands(RabbitOrders rabbit, KafkaOrders kafka) {
        return arguments -> {
            var words = arguments.getNonOptionArgs();
            switch (words.getFirst()) {
                case "rabbit-publish" -> rabbit.publish(
                        words.get(1), words.get(2), words.get(3));
                case "rabbit-consume" -> rabbit.consume();
                case "kafka-publish" -> kafka.publish(words.get(1), words.get(2));
                case "kafka-consume" -> kafka.consume(words.get(1));
                default -> throw new IllegalArgumentException("Unknown command: " + words.getFirst());
            }
        };
    }
}
```

**Key points**
- Use a stable event ID for duplicate detection and a separate key for routing or partition placement.
- A RabbitMQ confirm and an unroutable return answer different questions.
- Ack the delivery or commit the next offset only after the database write succeeds.

## Under the Hood

### RabbitMQ: Route, Replicate, Deliver, Settle

At startup, `ConnectionFactory.newConnection()` opens the network connection. `createChannel()` opens a logical session on it. The declarations establish the exchange, queue, and binding before traffic flows. Matching declarations can be repeated, but changing an existing queue’s type by redeclaring its name is not a migration. For the worker, `basicConsume` registers a subscription, so the broker knows where to push deliveries.

At runtime, the RabbitMQ Java client implements `Channel.basicPublish` in `ChannelN`. The call sends the AMQP 0-9-1 publish method, message properties, and body as frames. The server’s `rabbit_channel` handles the publish and uses the exchange’s routing rules to find the destination queue. `rabbit_quorum_queue` handles operations for the quorum queue; its leader coordinates replication with the other members.

This is one successful trace. The publisher’s confirm and the worker’s delivery use different channels, and the applications must not rely on which one they observe first.

```mermaid
sequenceDiagram
    participant P as Publisher
    participant R as Rabbit node
    participant Q as Quorum queue
    participant W as Worker
    participant D as PostgreSQL
    P->>R: Publish with routing key
    R->>Q: Route to queue leader
    Q->>Q: Replicate to majority
    Q-->>R: Confirm acceptance
    R-->>P: Confirm publish
    Q-->>R: Make delivery available
    R-->>W: Deliver with tag
    W->>D: Insert shipment request
    D-->>W: Commit succeeds
    W->>R: Ack delivery tag
    R->>Q: Settle delivery
```

1. `Publisher` sends `order.placed` and the message to `Rabbit node`; the routing key is separate from the body.
2. `Rabbit node` matches the exchange binding and routes the publication to the leader of `Quorum queue`.
3. `Quorum queue` replicates the enqueue through its Raft group. A three-member queue needs a majority of two, not all three.
4. `Quorum queue` reports acceptance to `Rabbit node`, which sends the publisher confirm back to `Publisher`.
5. `Quorum queue` makes a delivery available. `Rabbit node` pushes it to `Worker` on the subscription’s channel, with a delivery tag that identifies this delivery on that channel.
6. `Worker` inserts the shipment request in `PostgreSQL`. The database reports success after the statement completes and commits.
7. `Worker` sends the delivery tag to `Rabbit node`. The node applies the settlement to `Quorum queue`, so this delivery no longer counts as outstanding work.

The Java client reads incoming frames on its connection I/O machinery and dispatches delivery callbacks on its consumer executor. The worker’s JDBC call therefore runs in the delivery callback, not on the thread waiting in `stopped.get()`. While that SQL call waits, the delivery occupies the subscription’s only prefetch slot. The publisher’s `waitForConfirmsOrDie` waits for broker confirmation; it does not wait for any worker.

The failure path matters as much as the happy path. If the exchange cannot route a mandatory publication, RabbitMQ sends `basic.return` before the confirm for that publication. A positive confirm in this case does not turn the return into a success. A worker delivery tag also cannot serve as a business identifier: a redelivery can have a different tag.

### Kafka: Batch, Append, Fetch, Save Position

Creating `KafkaProducer` starts its background `Sender` thread. When the application calls `send`, the producer obtains the topic metadata needed for partition selection, serializes the key and value, and places the record in a per-partition batch in `RecordAccumulator`. The background `Sender` uses partition-leader metadata to route the batch when it sends the produce request. The application gets a future. Calling `.get()` here makes the one-shot command wait for the result; `Sender` still handles the network exchange.

`KafkaConsumer.subscribe` sets up the subscription locally. Polling drives the application’s consumption loop, and the consumer joins the group and obtains partition assignments. The **group coordinator** is the broker responsible for managing that group’s membership and saved progress. It need not be the leader of any of the topic partitions the group reads.

```mermaid
sequenceDiagram
    participant P as Publisher
    participant L as Partition leader
    participant F as Followers
    participant W as Worker
    participant G as Group coordinator
    P->>L: Produce record batch
    F->>L: Fetch new records
    L-->>F: Return record batch
    F->>L: Fetch from later offset
    L-->>P: Acknowledge produce
    W->>L: Fetch assigned partition
    L-->>W: Return visible records
    W->>W: Commit database write
    W->>G: Commit next offset
    G-->>W: Acknowledge offset commit
```

1. `Publisher` sends a batch to `Partition leader`. The broker request path through `KafkaApis` and `ReplicaManager` appends it to the partition log.
2. `Followers` fetch from `Partition leader`. The leader returns the batch, and followers append it to their own logs.
3. `Followers` fetch again from a later offset, reporting their progress. `Partition leader` can then advance the high watermark, the offset boundary for replicated data available to ordinary consumers.
4. `Partition leader` acknowledges to `Publisher` once the replication condition is met. With `acks=all`, the minimum in-sync replica count is a floor for success, not a request to wait for exactly that many replicas.
5. `Worker` fetches data from `Partition leader` for its assigned partition. The leader returns visible records, which the Java consumer makes available through `poll`.
6. `Worker` writes the shipment request and waits for the database commit before preparing the progress update.
7. `Worker` sends the next offset to `Group coordinator`. The coordinator stores the group’s progress in the internal `__consumer_offsets` topic and acknowledges the commit.

The application thread owns the Kafka consumer and runs the database work between polls. The broker handles network requests and replica fetching independently; the KRaft controllers manage metadata such as partition leadership, not the append of each application batch. Time `send()` and the subsequent `.get()` separately. `send()` can block for metadata or producer buffer space; `.get()` waits for the remaining produce result, which can include batching, network I/O, and replication.

### See It Yourself

Run the RabbitMQ commands on a host with administrative access to the broker. Run the Kafka commands from the Kafka distribution. Use the consumer-group command after `shipping-v1` has joined and committed at least once.

```bash
rabbitmqctl list_queues name type messages_ready messages_unacknowledged
rabbitmq-queues quorum_status shipping.orders

bin/kafka-topics.sh --bootstrap-server localhost:9092 \
  --describe --topic orders.events
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group shipping-v1
```

Pause only the worker thread just before `basicAck` to see a RabbitMQ delivery remain unacknowledged. On Kafka, pause just before `commitSync` and compare the group’s saved offset with the partition’s end offset. The database row can already exist in both cases. Keep the pause short: a long pause between Kafka polls can cause partitions to be reassigned, which changes what the experiment measures.

**Key points**
- RabbitMQ tracks unsettled deliveries; Kafka stores a next offset per group and partition.
- A publisher confirmation says nothing about whether shipping processed the event.
- KRaft controller replication and Kafka topic data replication are separate paths.

## Where Production Breaks

The dangerous shortcut is to treat receiving a message as completing the work. Both methods below can lose a shipment request if the process exits after reporting progress and before writing to PostgreSQL. The Kafka version assumes automatic commits are disabled, just as in the lab.

```java
package com.example.messaging;

import java.io.IOException;
import java.time.Duration;

import com.rabbitmq.client.Channel;
import org.apache.kafka.clients.consumer.KafkaConsumer;

final class WrongAcknowledgments {
    static void rabbit(Channel channel, long deliveryTag, ShippingStore store,
                       String eventId, String orderId) throws IOException {
        channel.basicAck(deliveryTag, false); // Wrong: settles before the write.
        store.record(eventId, orderId);
    }

    static void kafka(KafkaConsumer<String, String> consumer, ShippingStore store) {
        var records = consumer.poll(Duration.ofSeconds(1));
        consumer.commitSync(); // Wrong: can save positions past unfinished records.
        for (var record : records) {
            store.record(record.value(), record.key());
        }
    }
}
```

Reversing the order, as the lab does, trades silent loss in that crash window for possible duplicate processing. The database commit and the broker progress update still happen separately.

```mermaid
flowchart TD
    D["Receive event"] --> W["Commit shipping row"]
    W --> P{"Did the subsequent ack or offset commit take effect?"}
    P -->|Yes| N["Move on"]
    P -->|No| C{"Does recovery redeliver or reread the event?"}
    C -->|No| M["No automatic retry"]
    C -->|Yes| R["Receive event again"]
    R --> I["Deduplicate by event ID"]
    I --> A["Retry progress update"]
```

1. `Receive event` starts one processing attempt.
2. `Commit shipping row` makes the effect durable before the worker attempts to acknowledge the delivery or commit the offset.
3. `Did the subsequent ack or offset commit take effect?` asks what the broker actually recorded. A crash can prevent the attempt, and a disconnect can leave its outcome unknown.
4. If progress was recorded, normal recovery does not replay the event because of this failure.
5. If progress was not recorded, RabbitMQ can redeliver when the delivery becomes eligible again, subject to queue policy. Kafka can reread the record when a consumer resumes or seeks to a position that includes it and the record is still retained. Continuing to poll without committing does not by itself rewind the consumer.
6. On replay, `Deduplicate by event ID` leaves the existing row unchanged. `Retry progress update` acknowledges the current delivery or commits the next safe offset.

### A Backlog Looks Different in Each Broker

On RabbitMQ, `messages_ready` counts work waiting for delivery and `messages_unacknowledged` counts work that has been delivered but not settled. Rising ready work with all prefetch slots occupied is a reason to inspect worker latency before adding more prefetch. If PostgreSQL is already saturated, allowing more in-flight work can move the backlog into your worker processes without making shipments finish any faster.

On Kafka, **consumer lag** is the distance between a consumer group’s saved position and the partition’s end position when measured with the group command. It is not necessarily an exact count of unfinished business operations. A poll batch can be partly written but not committed. Check lag by partition: one busy key can leave one partition far behind while the others stay current. Also measure the age of the oldest work that shipping has not completed. A low count can still hide a missed deadline.

### Replication and Retention Spend Different Budgets

A quorum queue without a reachable majority cannot keep confirming writes as if those writes were safely replicated. RabbitMQ resource alarms can also block publishing connections. Starting a five-second confirm wait after `basicPublish` returns does not bound time spent inside the publish call itself. On Kafka, a topic with three replicas and `min.insync.replicas=2` can keep accepting `acks=all` writes when one replica is out of sync, but not when only one eligible in-sync replica remains. After an ambiguous timeout, retry with the same event ID.

Kafka retention is a **storage policy**, not a promise that an offline group can catch up. A seven-day deletion policy allows old log segments to be removed regardless of who has read them. Deletion happens by segment, not at an exact expiration time for each record. Size the history for the longest tolerable outage plus catch-up time. In RabbitMQ, decide what should happen when a queue cannot drain, including where repeated failures go. Immediate requeue without a limit can turn one invalid request into a continuous load on the broker and the database.

**Key points**
- Reporting progress before the durable effect can lose work.
- Reporting progress afterward requires duplicate-safe effects.
- Monitor the age and location of backlog, not just its total size.
- Test degraded replication and slow dependencies, not just clean shutdowns.

## What the RabbitMQ–Kafka Comparison Is NOT

```mermaid
flowchart LR
    C["Broker choice"] --> T["Measure the same contract"]
    C --> F["Compare queues and groups"]
    C --> D["Trace the database boundary"]
```

1. `Broker choice` starts with what shipping and audit actually need, not with a broker label.
2. `Measure the same contract` means comparing equivalent durability settings, work, and completion criteria.
3. `Compare queues and groups` means checking who receives a copy and whether a new reader can see old events.
4. `Trace the database boundary` means finding the gap between a business write and the broker’s record of progress.

### Not a Throughput Ranking

A publisher waiting for each confirm and a producer sending large batches are doing different work at different points in their pipelines. Comparing those two publish rates tells you little about shipping. Hold the delivery contract, payload, replication, and database workload constant. Measure from order publication to committed shipment request, including the period after a dependency slows down. The system with the higher publish rate can still take longer to drain its backlog.

### Not Queueing Versus Fan-Out

**Fan-out** means making one event available to multiple receivers. RabbitMQ can route one publication into several queues. Kafka can distribute work among members of a single group. The dividing line is not whether either product can do both. It is whether each receiver needs its own pending delivery or its own position in shared history. RabbitMQ also has Streams, a retained-log option; the destructive-consumption comparison in this lesson is about RabbitMQ queues, not every RabbitMQ data structure.

### Not Exactly Once in PostgreSQL

A RabbitMQ confirm, a successful Kafka produce request, and a Kafka producer retry that is deduplicated all describe broker-side behavior. None proves that a shipment was created exactly once. The database constraint gives the lab at most one row per event ID. A row exists only after a write succeeds and commits. If the worker also calls a carrier API, the row does not protect that external call from repeating. That call needs its own duplicate-handling contract, such as a stable request ID that the carrier recognizes.

**Key points**
- Compare equivalent workloads and measure completed work, not just accepted publishes.
- Both products can distribute work and serve multiple receivers.
- Broker guarantees stop short of effects in systems the broker does not control.

## Putting It All Together

For shipping alone, start with a RabbitMQ quorum queue if you need broker-side routing and a pool of workers that drains pending jobs. For shipping plus an audit team that must read yesterday’s events without having registered yesterday, start with a retained Kafka topic. If you already operate one platform, check whether it meets the contract before adding the other. Two brokers mean two sets of upgrades, failure drills, and production alerts.

```mermaid
flowchart TD
    A{"Must new readers see old events?"}
    A -->|Yes| K["Evaluate a retained Kafka topic"]
    A -->|No| B{"Need broker routing to work queues?"}
    B -->|Yes| R["Evaluate RabbitMQ quorum queues"]
    B -->|No| O["Start with the platform you operate"]
```

1. `Must new readers see old events?` tests the audit requirement before you compare worker behavior.
2. On `Yes`, `Evaluate a retained Kafka topic` means validating that the history and available read capacity cover the required replay window.
3. On `No`, `Need broker routing to work queues?` tests whether independent queues and routing rules solve the main delivery problem.
4. On `Yes`, `Evaluate RabbitMQ quorum queues` means checking that the queues drain fast enough and their replicas fit the availability requirement.
5. On `No`, `Start with the platform you operate` means keeping the simpler operational footprint if it already meets the application’s needs.

Create the Kafka topic before running the Kafka commands. Run the topic command from the Kafka distribution and the Gradle commands from the lab project. Start each long-running consumer in a separate terminal.

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic orders.events --partitions 6 --replication-factor 3 \
  --config min.insync.replicas=2 --config cleanup.policy=delete \
  --config retention.ms=604800000
```

```bash
gradle run --args='rabbit-consume'
gradle run --args='rabbit-publish E-9001 O-4107 order.placed'
gradle run --args='rabbit-publish E-9003 O-4109 order.placd'

gradle run --args='kafka-consume shipping-v1'
gradle run --args='kafka-publish E-9002 O-4108'

psql -h localhost -U orders -d orders \
  -c 'SELECT event_id, order_id FROM shipping_requests ORDER BY event_id;'
```

Run the routing-miss test in a dedicated virtual host with only the lab’s RabbitMQ topology. With no route for `order.placd`, RabbitMQ returns the mandatory publication, the command fails, and no shipping row is created. After `shipping-v1` commits, read the Kafka event with a fresh group. This command reads without touching the shipping table or advancing shipping’s position:

```bash
bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic orders.events --group audit-lab --from-beginning --max-messages 1
```

Finish with the failure worth rehearsing: use a new event ID, pause after the database write but before the broker progress update, then terminate the worker process. Restart the same RabbitMQ subscription or Kafka group. The event should be available to process again, while the table should still contain just one row for that ID. That checks the boundary a successful publish alone cannot verify.

**Key points**
- Choose the broker by the delivery and history contract, not by a feature checklist.
- Test a routing miss, an independent read, and a crash after the database commit.
- Keep a single broker when it meets the contract and you can operate it well.
