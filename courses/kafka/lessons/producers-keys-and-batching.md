# Producers, Keys and Batching

The fulfillment team publishes `PAID` and `SHIPPED` events to `order-events`, a Kafka topic. A topic is a named stream split into partitions, each of which is a separate ordered log. One morning, the support screen shows order `order-417` as shipped before it shows the payment. Both events are in Kafka. They landed in different partitions, so the reader had no single log to follow.

Each event already had a unique ID, and the publisher used that ID as the key. A key is an optional part of a record that Kafka's standard Java client can use to choose a partition. The two event IDs answered “which event is this?” when the routing decision needed to answer “which order does this belong to?”

The team switches the key to `order-417` and keeps each event ID in the payload, the data carried by the record. Now, with the same partition count, both events go to the same partition. If the application submits `PAID` before `SHIPPED`, it has one log in which to record that order.

The next problem appears during a promotion. The publisher waits for a broker, a Kafka server that stores partition logs, to confirm each record before submitting the next. The team keeps those confirmations but changes when it waits for them. Now several records can accumulate in a batch, a group of records for one partition that the client can send together.

**A Kafka producer is a client that routes records to partitions, batches records destined for the same partition, and reports the outcome of each send.**

## Choose the Key Before Tuning the Batch

Start with the smallest group of events that must be read in order. Fulfillment needs the history of one order. It does not need the payment for `order-417` ordered relative to the shipment for `order-812`. An order ID groups the first pair without forcing unrelated orders into a single partition.

A `ProducerRecord` carries the topic, the key and value, and optionally a partition number. A serializer converts the key or value into bytes. Kafka's standard keyed routing uses the serialized key bytes, not the Java object's identity or its `hashCode()`. A hash converts those bytes into a number; the client uses that number and the partition count to choose a partition.

```mermaid
flowchart TD
    Record["ProducerRecord"] --> Explicit["Explicit partition set?"]
    Explicit -->|yes| Pinned["Use supplied partition"]
    Explicit -->|no| Key["Serialized key present?"]
    Key -->|yes| Hash["Hash key bytes"]
    Key -->|no| Sticky["Use sticky partition"]
    Pinned --> Queue["Partition queue"]
    Hash --> Queue
    Sticky --> Queue
```

1. `ProducerRecord` supplies the inputs. `Explicit partition set?` asks whether the caller has already made the routing decision.
2. If yes, `Use supplied partition` takes precedence over key-based routing and directs the record to that `Partition queue`.
3. If no, `Serialized key present?` checks whether serialization produced a non-null key. If yes, `Hash key bytes` selects a partition and sends the record to its `Partition queue`.
4. If no key bytes are present, `Use sticky partition` lets the client reuse a partition for a run of records instead of spreading consecutive records one by one. Those records go to that `Partition queue` and can share a batch.

This is the built-in routing path with keys honored and no custom partitioner. For a keyed record, the client uses Kafka's Murmur2 hash, masks off the sign bit, and takes the remainder after division by the number of partitions. Identical bytes and an unchanged partition count give the same answer for that topic. With `StringSerializer`, an empty string serializes to a non-null byte array and is hashed rather than routed as a missing key.

Put event identity and routing identity in separate fields. Saving both lets you trace one event without changing where that event goes.

```java
package com.example.kafka;

import org.apache.kafka.clients.producer.ProducerRecord;

public record OrderEvent(String orderId, String eventId, String status) {

    public ProducerRecord<String, String> keyedByEventId(String topic) {
        return new ProducerRecord<>(topic, eventId, payload()); // Can split one order across partitions.
    }

    public ProducerRecord<String, String> keyedByOrderId(String topic) {
        return new ProducerRecord<>(topic, orderId, payload()); // Routes one order's events together.
    }

    private String payload() {
        return "%s|%s|%s".formatted(orderId, eventId, status);
    }
}
```

A missing key is reasonable for records such as independent temperature samples when no downstream operation depends on the order of one device's readings. It is not a way to spread traffic from one busy order while keeping that order in a single log. Decide what must stay together before deciding how to distribute the work.

**Key points**
- Use the key for the order you need to preserve and the event ID to identify a particular record.
- Built-in keyed routing uses serialized bytes and the topic's partition count.
- An explicit partition takes precedence. With no explicit partition and built-in routing, a null serialized key uses sticky routing.

## Write a Producer That Can Batch

`KafkaProducer.send()` returns a `Future<RecordMetadata>`. A future is a handle to a result that may not be ready yet. On success, `RecordMetadata` identifies the partition. When `hasOffset()` is true, the offset identifies the record's position in that partition's log. With `acks=0`, the reported offset is `-1`. Calling `get()` waits for that result. You can wait for every result without waiting immediately after every submission.

```mermaid
flowchart LR
    Loop["Publish loop"] -->|wait each time| Serial["Send one"]
    Serial --> OneResult["Wait for one result"]
    OneResult -->|next record| Loop
    Loop -->|submit first| Window["Submit up to 64"]
    Window --> AllResults["Wait for window results"]
    AllResults -->|next group| Loop
```

1. `Publish loop` can take the `wait each time` path to `Send one`, submitting just one record from this caller.
2. `Send one` goes straight to `Wait for one result`. Only after a successful result does the `next record` arrow take this caller back to `Publish loop`.
3. On the `submit first` path, `Publish loop` goes to `Submit up to 64`. Records for the same partition can accumulate while the network thread works.
4. `Submit up to 64` goes to `Wait for window results`, where the caller checks each future. The `next group` arrow returns to `Publish loop` if the window succeeds and more records remain.

Here is the first version. It uses the right key but serializes submission and waiting on one application thread.

```java
package com.example.kafka;

import java.util.concurrent.ExecutionException;
import org.apache.kafka.clients.producer.Producer;

public final class SerialOrderPublisher {

    private final Producer<String, String> producer;
    private final String topic;

    public SerialOrderPublisher(Producer<String, String> producer, String topic) {
        this.producer = producer;
        this.topic = topic;
    }

    public void publish(Iterable<OrderEvent> events)
            throws InterruptedException, ExecutionException {
        for (OrderEvent event : events) {
            var metadata = producer.send(event.keyedByOrderId(topic)).get(); // Waits before submitting again.
            OrderProducerLab.report(event, metadata);
        }
    }
}
```

This can be appropriate for a command that sends one record and must verify it before exiting. In a loop, it adds a network round trip to the caller's critical path for every record. Raising the batch size cannot make this caller submit a second record while it waits for the first. Other threads sharing the producer may still contribute records, but this loop does not.

The second version uses a window: a fixed number of sends the application tracks before it waits and clears their results. The limit keeps the application from retaining an unbounded list of futures.

```java
package com.example.kafka;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.RecordMetadata;

public final class WindowedOrderPublisher {

    private static final int WINDOW_SIZE = 64;

    private final Producer<String, String> producer;
    private final String topic;

    public WindowedOrderPublisher(Producer<String, String> producer, String topic) {
        this.producer = producer;
        this.topic = topic;
    }

    public void publish(Iterable<OrderEvent> events)
            throws InterruptedException, ExecutionException {
        var pending = new ArrayList<PendingSend>(WINDOW_SIZE);
        for (OrderEvent event : events) {
            pending.add(new PendingSend(event, producer.send(event.keyedByOrderId(topic)))); // Submit before waiting.
            if (pending.size() == WINDOW_SIZE) {
                awaitWindow(pending);
            }
        }
        awaitWindow(pending);
    }

    private static void awaitWindow(List<PendingSend> pending)
            throws InterruptedException, ExecutionException {
        ExecutionException firstFailure = null;
        for (PendingSend send : pending) {
            try {
                OrderProducerLab.report(send.event(), send.result().get());
            } catch (ExecutionException failure) {
                System.err.printf("Send failed for %s: %s%n",
                        send.event().eventId(), failure.getCause());
                if (firstFailure == null) {
                    firstFailure = failure;
                } else {
                    firstFailure.addSuppressed(failure);
                }
            }
        }
        pending.clear();
        if (firstFailure != null) {
            throw firstFailure;
        }
    }

    private record PendingSend(OrderEvent event, Future<RecordMetadata> result) {}
}
```

The window is not a Kafka batch. The 64 records can span several partitions, and one partition can need more than one batch. The window limits how much work this caller submits before checking results. A slow result can hold up the next window even if every other result is ready. That trade-off is useful for a small import job; a service with many concurrent requests usually needs a limit shared across callers, not 64 outstanding sends per request.

The example inspects every asynchronous result in a completed window before throwing the first failure. If `send()` itself throws or waiting is interrupted, the method exits immediately. Previously submitted records can still succeed. Neither kind of exception rolls back writes.

**Key points**
- Submit several records before waiting if you want one caller to contribute to batching.
- An application window limits outstanding work; Kafka still builds batches per partition.
- Observe individual send outcomes even when you submit the records as a group.

## Under the Hood

### At startup: one client, two paths

Constructing a `KafkaProducer` creates a `ProducerMetadata` object for broker and topic information, a `RecordAccumulator` for batches waiting to send, and a `Sender` for network work. The producer starts a background thread to run the `Sender`. Application threads call `send()` and add work to the accumulator; the background thread uses a `NetworkClient` to exchange requests and responses with brokers.

Bootstrap addresses give the client brokers to contact, not a complete map of topic partitions and their leaders. A leader is the broker that accepts writes for a particular partition. The client learns that map from Kafka metadata. A send to a topic the producer has not used yet can have to wait for that information.

### At run time: from `send()` to an offset

```mermaid
sequenceDiagram
    participant App as App
    participant Client as Producer
    participant Queue as Accumulator
    participant IO as Sender
    participant Broker as Leader
    participant Result as Batch result
    App->>Client: Call send
    Client->>Queue: Append serialized record
    Note over Queue,IO: Sender work can proceed once the record is enqueued
    par Calling thread
        Queue-->>Client: Return append result with record future
        Client-->>App: Return future
    and Sender thread with acks=all
        IO->>Queue: Check broker readiness and drain
        Queue-->>IO: Return partition batches
        IO->>Broker: Send produce request via NetworkClient
        Broker-->>IO: Return partition results
        IO->>Result: Publish outcome and signal future completion
    end
```

1. `App` calls `send` on `Producer`. On the caller's thread, `KafkaProducer` obtains the metadata it needs and invokes the configured serializers for the key and value.
2. `Producer` calls `RecordAccumulator.append`, represented by `Append serialized record` to `Accumulator`. With a keyed send using built-in routing, the producer has already chosen the partition. With an unkeyed send using built-in routing, the accumulator chooses the sticky partition.
3. `Accumulator` appends to an existing batch or allocates space for a new one. Its append result carries the record's future back to `Producer`.
4. `Producer` returns that future to `App`. The return itself does not confirm the write. The sender can make progress as soon as the record is enqueued, so the future may already be complete by the time `send()` returns.
5. `Sender` checks `Accumulator` for work and drains batches for brokers it can send to. This happens on the background thread, independently of whether `App` calls `get()`.
6. `Accumulator` returns partition batches to `Sender`. The batches remain distinct even when several are destined for the same broker.
7. `Sender` sends a produce request to `Leader` through the network client. The request can carry batches for multiple partitions led by that broker.
8. `Leader` processes the writes and returns partition results to `Sender`. For a successful batch, the response includes a base offset, the starting position for that batch in its partition.
9. `Sender` processes those results. For a successful batch, the client uses the base offset and each record's position in the batch to produce its `RecordMetadata`. `App` can obtain the completed result from its future. If it supplied a callback, the normal broker response path invokes that callback on the producer's background thread.

### What the accumulator holds

The `RecordAccumulator` keeps a double-ended queue of `ProducerBatch` objects for each partition with buffered work. The application adds records to the batch at the tail while there is room. The sender takes batches from the head for transmission. Separate queues let one partition accumulate records without combining its log entries with another partition's.

A `BufferPool` supplies memory when a new batch is needed. A `MemoryRecordsBuilder` encodes the records in Kafka's batch format and applies compression when configured. Compression works on the records in a partition batch, not across the entire produce request. Bigger batches can compress better when records contain repeated data, but compression costs CPU. If the batch needs a new buffer and none is available, the calling thread can wait before `send()` returns.

### What makes a batch move

`Sender` uses `RecordAccumulator.ready` to identify brokers with work worth sending. A full batch can make a broker ready without waiting for `linger.ms`, the configured allowance for gathering more records. When a batch has aged past that allowance, it can make the broker ready even if it is small. `RecordAccumulator.drain` selects batches for brokers the sender can send to. A batch being ready doesn't make a broker connection ready.

On a retryable failure, the sender can put a batch back into the sending path if the producer's retry and time limits still permit it. On final completion, the batch's buffer can be reclaimed. A callback, a function supplied to `send()` to receive the outcome, should finish quickly. A callback that calls another service synchronously delays the same sender thread that needs to process responses and send batches for the producer's other partitions. Some early failures can invoke the callback on the calling thread, so callback code should not assume a particular thread.

### See It Yourself

With the lab below, set breakpoints in `KafkaProducer.send`, `RecordAccumulator.append`, and `RecordAccumulator.drain`. At `append`, inspect the topic and partition and note the current thread. At `drain`, look for the thread named `kafka-producer-network-thread | orders-lab`. Try the windowed run and inspect the batches being drained. Use the debugger to verify who calls what, not how long it takes: a breakpoint changes the time records have to accumulate.

**Key points**
- The calling thread serializes and enqueues; `Sender` handles normal broker communication.
- Batches belong to partitions, but a produce request can carry batches for several partitions.
- The broker assigns offsets; returning from a successful enqueue does not mean an offset exists yet.

## Tune for Load, Not for a Bigger Batch

The input rate that matters for filling a batch is the rate **per partition**. At 600 evenly distributed records per second across six partitions, each partition averages 100 records per second. If arrivals are evenly paced, that is one record every 10 milliseconds, so a 5-millisecond batching allowance often collects no second record. At 12,000 records per second across the same six partitions, about ten records arrive per partition in 5 milliseconds. At 400 bytes each, that's roughly 4,000 bytes before encoding overhead and compression. Neither estimate calls for a one-megabyte batch buffer.

```mermaid
flowchart TD
    Arrival["Records per partition"] --> Batch["Partition batch"]
    Batch -->|fills or reaches linger| Ready["Broker has sendable work"]
    Flush["Flush in progress"] --> Ready
    Ready -->|sender can send to broker| Drain["Drain eligible partition batches"]
    Drain --> Request["Produce request"]
    Ready -->|connection delayed and arrivals continue| Backlog["Queued bytes can grow"]
    Backlog -->|new buffer needed but unavailable| Wait["Send waits for a buffer"]
```

1. `Records per partition` feed the `Partition batch`. Traffic to other partitions does not fill it.
2. A full batch or one whose linger has expired can make the broker ready. A flush can also make work sendable without waiting for linger.
3. If the sender can send to that broker, it drains eligible partition batches into a `Produce request`. This can include batches for other partitions on that broker whose own linger has not expired.
4. If the connection is delayed and arrivals continue, queued bytes can grow while batches wait.
5. If a caller needs a new batch buffer and one is unavailable, `send()` can wait for it within the remaining `max.block.ms` budget.

Suppose you have a 40-millisecond budget for normal publish latency. The following change is a poor starting point: it lets the producer intentionally hold a lightly loaded partition's records well beyond that budget.

```yaml
linger.ms: 500 # An undersized batch can wait longer than the latency budget.
batch.size: 1048576
```

Use the following `application.yml` for the lab. It is a flat map of native Kafka producer settings, not Spring Boot configuration. The Java application loads it directly.

```yaml
bootstrap.servers: "localhost:9092"
client.id: "orders-lab"
acks: "all"
enable.idempotence: true
batch.size: 32768
linger.ms: 5
compression.type: "lz4"
buffer.memory: 33554432
max.block.ms: 5000
request.timeout.ms: 30000
delivery.timeout.ms: 35000
```

`batch.size` is in bytes. It sets a normal batch buffer size, not a minimum send size or a way to accept arbitrarily large records. A single large record can require a larger allocation if the size limits permit it. If a record is rejected as too large, check the producer's `max.request.size` and the topic's `max.message.bytes`; those limits apply at different points and are not interchangeable with `batch.size`.

`linger.ms` trades some waiting on a quiet partition for fewer requests when nearby records can share a batch. It is not a minimum delay: a batch can leave sooner. It is also not an upper bound on queue time: a disconnected leader can hold work up long after the linger allowance has expired. Measure with compression enabled if that's how you'll run; smaller wire batches can come at the expense of more CPU.

`buffer.memory` sizes the producer's record buffer pool, not its total heap use. More buffering can absorb a burst, but it cannot fix a sustained gap between what the application submits and what brokers can write. Under that gap, more memory can mean a longer queue and later failures. `max.block.ms` limits how long `send()` can wait for metadata and buffer allocation; it does not include time spent in user serializers or partitioners. Bound admitted work in the application as well, so a slow broker does not tie up every request handler.

`request.timeout.ms` governs waiting for a request response. `delivery.timeout.ms` sets the producer's delivery budget for an enqueued record, including batching, waiting for acknowledgment, and retries. It does not bound the pre-enqueue work in `send()`. It must be at least `request.timeout.ms + linger.ms`. A record that joins an existing batch can inherit an earlier expiry. Neither setting counts time spent in an application queue before `send()`.

When diagnosing a slowdown, start with `record-queue-time-avg` and `request-latency-avg`. Rising queue time with stable request latency calls for a different investigation than both rising together. Check `buffer-available-bytes` and `waiting-threads` before raising `buffer.memory`. Compare `batch-size-avg` with `records-per-request-avg`: the former describes partition batches, while the latter also reflects several partition batches sharing a request. If only one partition's traffic is causing trouble, inspect the key distribution. A hot key, one that accounts for a disproportionate share of writes, still goes to one partition no matter how many spare partitions you add.

**Key points**
- Size and time batches from the arrival rate per partition, not the aggregate topic rate.
- More buffer memory buys room for a burst, not more sustained broker capacity.
- Diagnose queue time, request latency, and buffer pressure before changing batching settings.

## What Producer Batching Is NOT

### It is not topic-wide ordering

Kafka orders records in a partition by offset. It does not define an offset comparison across partitions. Even within one partition, two independent producers do not agree on which business event was supposed to happen first. The log records the order in which writes are appended. If `PAID` must precede `SHIPPED`, the publishing application has to establish that sequence before handing the events to Kafka.

Increasing the partition count can also move new records for an existing key. For a hypothetical nonnegative hash of `23`, the remainder is `5` with six partitions and `11` with twelve. Adding partitions does not move the historical records from partition `5` to partition `11`. If a reader depends on the complete history of a key being in one log, a partition increase is a migration decision, not just a capacity change.

### It is not an atomic group

An atomic operation succeeds or fails as a unit. A batch is an encoding and transmission unit for one partition. Batching does not make an application window, or even a single produce request, an atomic write across partitions.

```mermaid
flowchart TD
    Request["One produce request"] --> First["Partition 2 batch"]
    Request --> Second["Partition 5 batch"]
    First --> Error["Partition 2 error"]
    Second --> Success["Partition 5 success"]
```

1. `One produce request` carries two batches to a broker that leads both partitions. The request points to `Partition 2 batch` and `Partition 5 batch` because each has its own destination log.
2. `Partition 2 batch` gets a `Partition 2 error`. The producer may retry it if the error and delivery budget permit.
3. `Partition 5 batch` gets `Partition 5 success`. The error on partition 2 neither rolls back this write nor requires the producer to resend it.

The lab turns on idempotence, the producer protocol feature that prevents supported producer retries from appending the same batch twice. It does not deduplicate separate calls to `send()` with the same event ID. If you resubmit an entire application window after one error, you can duplicate writes from that window that already succeeded.

### It is not a delivery receipt

A returned future is not an acknowledgment. An acknowledgment is the broker's confirmation under the selected write policy. With `acks=all`, a successful future means Kafka accepted the write under the broker's replication rules. It does not mean a downstream reader processed it, and on the single-broker lab there is no second copy to acknowledge.

A timeout is not proof that the record is absent. The broker can append a record and the producer can lose or time out waiting for the response. Preserve the event ID so you can trace an uncertain result. Decide how to handle that uncertainty before implementing a blind resend.

`flush()` makes previously buffered sends eligible to go out promptly and waits for their completion, whether they succeed or fail. It does not replace checking each result. Calling it after each record defeats the reason to accumulate records in the first place.

**Key points**
- A stable key gives you partition affinity, not topic-wide ordering or a business sequencer.
- A shared request does not make partition writes atomic.
- Distinguish local submission, broker acknowledgment, and downstream processing.

## Putting It All Together

Run both publishers against the same topic with the same keys and producer settings. Changing only when the caller waits lets you see the difference between the application window and Kafka's actual batches.

```mermaid
flowchart LR
    Config["application.yml"] --> Lab["OrderProducerLab"]
    Lab -->|serial| Serial["SerialOrderPublisher"]
    Lab -->|default| Window["WindowedOrderPublisher"]
    Serial --> Producer["KafkaProducer"]
    Window --> Producer
    Producer --> Broker["Local broker"]
    Broker --> Logs["Six partition logs"]
    Producer --> Metrics["Producer metrics"]
```

1. `application.yml` supplies the Kafka client settings to `OrderProducerLab`.
2. `OrderProducerLab` selects `SerialOrderPublisher` for the `serial` argument or `WindowedOrderPublisher` by default. Both use the same record generator.
3. Either publisher submits records to `KafkaProducer`, which serializes the keys and routes the records.
4. `KafkaProducer` sends produce requests to `Local broker`. The broker appends each accepted batch to its destination among `Six partition logs`.
5. `KafkaProducer` also exposes `Producer metrics`. The lab prints a subset after publishing so you can compare batching, request grouping, and queue time.

Save the Java classes under `src/main/java/com/example/kafka/`. Place `application.yml`, `pom.xml`, and `compose.yml` in the project root. This `pom.xml` uses the native client and a YAML parser; no application framework is required.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>kafka-producer-lab</artifactId>
    <version>1.0.0</version>
    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.apache.kafka</groupId>
            <artifactId>kafka-clients</artifactId>
            <version>4.4.0</version>
        </dependency>
        <dependency>
            <groupId>org.yaml</groupId>
            <artifactId>snakeyaml</artifactId>
            <version>2.4</version>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
        </plugins>
    </build>
</project>
```

Use this `compose.yml` for a local Kafka broker. It uses the image's single-node KRaft configuration, in which Kafka manages its own cluster metadata. The exposed port is bound to the host's loopback interface for this lab.

```yaml
services:
  kafka:
    image: apache/kafka:4.4.0
    ports:
      - "127.0.0.1:9092:9092"
```

The lab creates one producer per run and shares it with the selected publisher through constructor injection. It prints the partition and offset only after each send succeeds. Closing the producer releases its network resources; the publishers, not `close()`, check the futures.

```java
package com.example.kafka;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.serialization.StringSerializer;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

public final class OrderProducerLab {

    private static final String TOPIC = "order-events";

    public static void main(String[] args)
            throws IOException, InterruptedException, ExecutionException {
        var events = new ArrayList<OrderEvent>();
        for (int orderNumber = 417; orderNumber < 465; orderNumber++) {
            String orderId = "order-" + orderNumber;
            events.add(new OrderEvent(orderId, orderId + "-1", "PLACED"));
            events.add(new OrderEvent(orderId, orderId + "-2", "PAID"));
            events.add(new OrderEvent(orderId, orderId + "-3", "SHIPPED"));
        }

        try (var producer = new KafkaProducer<>(
                loadSettings(), new StringSerializer(), new StringSerializer())) {
            if (args.length == 1 && "serial".equals(args[0])) {
                new SerialOrderPublisher(producer, TOPIC).publish(events);
            } else {
                new WindowedOrderPublisher(producer, TOPIC).publish(events);
            }

            var metrics = Set.of(
                    "batch-size-avg", "records-per-request-avg", "record-queue-time-avg");
            producer.metrics().forEach((name, metric) -> {
                if ("producer-metrics".equals(name.group()) && metrics.contains(name.name())) {
                    System.out.printf("%s = %s%n", name.name(), metric.metricValue());
                }
            });
        }
    }

    static void report(OrderEvent event, RecordMetadata metadata) {
        System.out.printf("event=%s status=%s key=%s partition=%d offset=%d%n",
                event.eventId(), event.status(), event.orderId(),
                metadata.partition(), metadata.offset());
    }

    private static Properties loadSettings() throws IOException {
        var yaml = new Yaml(new SafeConstructor(new LoaderOptions()));
        try (var input = Files.newInputStream(Path.of("application.yml"))) {
            if (!(yaml.load(input) instanceof Map<?, ?> settings)) {
                throw new IllegalArgumentException("Expected a map in application.yml");
            }
            var properties = new Properties();
            settings.forEach((name, value) -> properties.setProperty(
                    name.toString(), value.toString()));
            return properties;
        }
    }
}
```

Start the broker. Once it is ready, create the six-partition topic and run the two modes from the project root using Java 25.

```bash
docker compose up -d

docker compose exec kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 \
  --create --if-not-exists --topic order-events \
  --partitions 6 --replication-factor 1

mvn -q compile dependency:copy-dependencies

java -cp 'target/classes:target/dependency/*' com.example.kafka.OrderProducerLab serial
java -cp 'target/classes:target/dependency/*' com.example.kafka.OrderProducerLab
```

Find the three records for `order-417` in each run. Check that they share a partition and that `PLACED`, `PAID`, and `SHIPPED` have increasing offsets. The second run intentionally sends those events again, so expect new offsets, not deduplication. Compare `batch-size-avg` and `records-per-request-avg`; they need not move by the same amount because a request can carry several batches.

Then change `linger.ms` to `0` and repeat the windowed run. You do not need to rebuild to change the YAML. Zero removes the intentional wait for more records; it does not prevent records that are already queued together from sharing a batch. Treat the short run as a way to see the mechanism, not a throughput benchmark. The useful result is knowing which metric to check, and which knob you changed, before repeating the experiment at your real record size and per-partition arrival rate.

**Key points**
- Verify routing with assigned partitions and offsets before comparing performance.
- Compare batching with the same records, keys, and topic; change one setting at a time.
- Choose the ordering scope first, bound outstanding sends second, and tune from measurements last.
