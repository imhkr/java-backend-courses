# Topics, Partitions and Offsets

A Java order service writes status changes to one shared work queue. On Monday, a worker handles `CREATED` and then `PAID` for order `order-42`. On Friday, two workers take jobs from the same queue. The worker handling `CREATED` stalls on a database call, and the other worker finishes `PAID` first.

The team wants to process different orders in parallel without losing the sequence of changes for any one order. It gives order changes a named destination, `order-events`, and uses the order ID as the routing value. That value is called a *key*.

Kafka calls a named destination a *topic*. A topic is split into *partitions*, each a numbered, append-only sequence of records. The order service sends both changes for `order-42` to the same partition, while other orders can land in other partitions.

When a worker stalls now, the first question is concrete: Which partition was it reading, and at which position? Kafka calls a record's position within its partition an *offset*. An offset of `19` in partition `0` has no ordering relationship to offset `19` in partition `2`.

**A Kafka topic is a named collection of partitions, each of which orders its records by partition-local offsets.**

## Start With What Must Stay in Order

A *producer* is an application that writes records to Kafka. A *consumer* is an application that reads them. A *broker* is a Kafka server that stores partitions and answers producer and consumer requests. Your order service produces status changes; a separate Java service consumes them to maintain an order history.

The producer must answer a business question before it picks a key: What must stay in order? For the order history, the answer is changes to **one order**, not changes to every order in the shop. If the producer sends the changes in the intended order and keeps routing that order to the same partition, the partition gives the history service a sequence it can read in that order.

```mermaid
flowchart LR
    Service["Order service"]
    Key["Key: order ID"]
    Topic["Topic: order-events"]
    P0["Partition 0: order-42"]
    P1["Partition 1: order-57"]
    P2["Partition 2: order-91"]
    Service --> Key --> Topic
    Topic --> P0
    Topic --> P1
    Topic --> P2
```
1. The **Order service** publishes a record when an order changes. It supplies the **Key: order ID** so changes to an order can follow the same route.
2. The producer targets **Topic: order-events** and chooses a partition in that topic. The diagram shows possible destinations, not a broadcast to all three.
3. **Partition 0: order-42** stores the records for `order-42` in append order. This placement is illustrative, not a prediction of where that key hashes.
4. **Partition 1: order-57** shows a different order landing in a different partition, where it can be read independently.
5. **Partition 2: order-91** shows a third possible destination. Different keys can also share a partition; Kafka does not allocate a partition to each order.

A record has a key and a *value*, which is the payload. Two records can share a key and have different values, such as `CREATED` and `PAID`. On this topic both records remain readable until the topic's retention rules remove them. Writing `PAID` does not edit `CREATED` in place.

Within a particular instance of a topic in a Kafka cluster, a stored record is identified by its **partition and offset**. Use the **topic, partition, and offset** as operational coordinates, but remember that deleting and recreating a topic under the same name can reuse them. If a support ticket says “we failed at offset `19`,” ask for the topic and partition. With all three coordinates, you know where to look, provided the data is still retained.

The order Kafka provides is append order, not business causality. If one service sends `PAID` before another service sends `CREATED`, a shared key puts them in the same partition but does not fix their order. The application still owns the decision about which change should come first.

**Key points**
- Choose a key for the business entity whose changes must stay in order.
- Kafka orders records within a partition, not across a topic.
- Identify a stored record by topic, partition, and offset together.

## Write and Read a Small Topic

Use the native Kafka client here so the positions Kafka returns are visible in the code. In a Maven project with `org.apache.kafka:kafka-clients` on its classpath, put each Java class in its own file under `src/main/java/com/example/orderevents/`. These commands assume a disposable Kafka 4.4 broker with a plaintext listener reachable at `localhost:9092`, its command-line tools on your path, and no existing `order-events` topic. The broker uses KRaft, Kafka's built-in system for managing cluster metadata.

The address in `--bootstrap-server` is an initial contact point. A Kafka client connects there to discover the cluster; the partition it needs might be served by another broker.

```bash
kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --topic order-events \
  --partitions 3 --replication-factor 1 # One copy for this local exercise.

kafka-topics.sh --bootstrap-server localhost:9092 \
  --describe --topic order-events
```

The *replication factor* is the number of copies of each partition. One copy keeps this exercise runnable with one broker; it is not a production availability setting. The describe command shows the three partitions and the *leader* for each, meaning the broker that handles writes for that partition.

```mermaid
flowchart LR
    Create["Create order-events"]
    Produce["Send CREATED and PAID"]
    Receipt["Print record coordinates"]
    Read["Read one partition"]
    Position["Print next position"]
    Create --> Produce --> Receipt --> Read --> Position
```
1. **Create order-events** provisions three partitions before either Java program runs. Both programs can depend on the same topic name.
2. **Send CREATED and PAID** writes two records with the key `order-42`. Sending them one at a time makes the intended write order explicit in this exercise.
3. **Print record coordinates** shows the actual topic, partition, and offset Kafka returned for each write. You do not need to guess where the key went.
4. **Read one partition** starts a consumer at the first record still available in the partition you select from the producer output.
5. **Print next position** reports the consumer's next read position after polling. It is not a stored checkpoint.

A *serializer* turns a Java value into bytes for Kafka to store. Both the key and value below are strings, so the producer uses `StringSerializer` for each. A *future* represents a result that may not be ready yet. Calling `get()` on the future returned by `send()` waits for the result, and the `RecordMetadata` it returns contains the record coordinates.

```java
package com.example.orderevents;

import java.util.Properties;
import java.util.concurrent.ExecutionException;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.serialization.StringSerializer;

public final class OrderEventWriter {
    private static final String TOPIC = "order-events";

    public static void main(String[] args)
            throws ExecutionException, InterruptedException {
        Properties settings = new Properties();
        settings.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092");
        settings.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        settings.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        settings.put(ProducerConfig.ACKS_CONFIG, "all");

        try (var producer = new KafkaProducer<String, String>(settings)) {
            write(producer, "order-42", "CREATED");
            write(producer, "order-42", "PAID");
        }
    }

    private static void write(
            KafkaProducer<String, String> producer, String orderId, String status)
            throws ExecutionException, InterruptedException {
        var record = new ProducerRecord<>(TOPIC, orderId, status);
        RecordMetadata stored = producer.send(record).get(); // Wait for this append result.
        System.out.printf("%s partition=%d offset=%d key=%s value=%s%n",
                stored.topic(), stored.partition(), stored.offset(), orderId, status);
    }
}
```

An *acknowledgment* is a broker's confirmation of a write. `acks=all` asks Kafka to wait for the required in-sync copies before acknowledging; on this one-copy topic, there is still only one copy. Waiting for each future also gives up the chance to send many records without blocking. That is useful for watching this example, but it is not a throughput pattern.

A *consumer group* is a set of consumers that share the work of reading partitions. A *committed offset* is a checkpoint Kafka stores for a group and partition, normally the position where that group should resume. To isolate the partition itself, the next program manually selects a partition, explicitly chooses where to start, and neither reads nor writes group checkpoints. A *deserializer* is the inverse of a serializer: it converts the bytes back into Java values.

```java
package com.example.orderevents;

import java.time.Duration;
import java.util.List;
import java.util.Properties;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringDeserializer;

public final class OrderPartitionReader {
    public static void main(String[] args) {
        if (args.length != 1) {
            throw new IllegalArgumentException("Pass the partition number from the writer");
        }

        var partition = new TopicPartition("order-events", Integer.parseInt(args[0]));
        Properties settings = new Properties();
        settings.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092");
        settings.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
        settings.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
        settings.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);

        try (var consumer = new KafkaConsumer<String, String>(settings)) {
            var partitions = List.of(partition);
            consumer.assign(partitions);
            long first = consumer.beginningOffsets(partitions).get(partition);
            long stop = consumer.endOffsets(partitions).get(partition);
            consumer.seek(partition, first); // Start at the partition's log start offset.

            long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
            while (consumer.position(partition) < stop && System.nanoTime() - deadline < 0) {
                var records = consumer.poll(Duration.ofMillis(500));
                for (var record : records) {
                    if (record.offset() < stop) {
                        System.out.printf("%s partition=%d offset=%d key=%s value=%s%n",
                                record.topic(), record.partition(), record.offset(),
                                record.key(), record.value());
                    }
                }
            }

            long next = consumer.position(partition);
            if (next < stop) {
                throw new IllegalStateException("Did not reach the captured end offset " + stop);
            }
            System.out.printf("nextPosition=%d capturedEnd=%d%n", next, stop);
        }
    }
}
```

Run the writer first, then run `OrderPartitionReader` with the partition number from the writer's output. On a fresh topic with no other writers, the two records share a partition, have offsets `0` and `1`, and leave the reader at position `2`. The end offset is a boundary, not the offset of the last record. The reader captures that boundary once so the exercise can finish even if someone appends more data while it runs. The deadline bounds repeated polling; it is not a hard timeout for the entire program.

**Key points**
- `RecordMetadata` tells you where a successful write landed.
- `assign` selects a partition; `seek` selects the next read position.
- Reaching the end of a partition means catching up, not deleting what you read.

## Under the Hood

Follow the writer's `producer.send(record).get()` and the reader's `consumer.poll(...)`. The partition is chosen before the produce request reaches a broker; the offset is assigned when the leader appends the record. The consumer later asks for bytes starting at a position. These are separate operations on separate connections, not a handoff from the writer to the reader.

```mermaid
sequenceDiagram
    participant App as Writer
    participant Client as Producer
    participant Net as Sender
    participant Broker as Leader
    participant Reader as Reader
    App->>Client: send keyed record
    Client->>Net: buffer partition batch
    Net->>Broker: produce batch
    Broker->>Broker: assign offsets and append
    Broker-->>Net: acknowledge with base offset
    Net-->>App: complete send future
    Reader->>Broker: fetch from position
    Broker-->>Reader: return available batches
    Reader->>Reader: poll returns and advances
```
1. **Writer** calls **Producer** with a keyed record. The producer obtains topic metadata if needed, serializes the key and value, and resolves the destination partition.
2. **Producer** adds the bytes to a batch for that partition. **Sender**, the producer's background network task, drains ready batches; the arrow represents work made available through a shared buffer, not a synchronous call to the broker.
3. **Sender** sends the batch to **Leader**, the broker currently responsible for writes to the partition.
4. **Leader** assigns offsets and appends the batch to the partition's log. The in-place step happens on the broker, not in the Java application.
5. **Leader** sends **Sender** a successful produce response with the base offset, the starting offset of the batch. The acknowledgment follows the write policy configured by the producer.
6. **Sender** processes the response and completes the send future. **Writer**, which is waiting in `get()`, can now print the individual record's coordinates.
7. **Reader** sends a fetch request with a partition and starting offset. The diagram shows a fetch from **Leader**, the usual path for this exercise.
8. **Leader** returns available log batches. The fetch is bounded by Kafka's readable range and request limits, so one response need not contain the whole partition.
9. **Reader** returns records to the Java application from `poll` and advances its local position for each partition. This step says nothing about whether application processing succeeded.

### Client Setup and Record Routing

When you construct `KafkaProducer`, the client sets up serializers, a metadata cache, a `RecordAccumulator`, and the sender thread. The `RecordAccumulator` holds queued batches by topic and partition. Client construction does not create the topic, preassign an offset, or guarantee the necessary metadata is already cached.

`KafkaProducer.send` needs metadata describing the topic's partitions and their current leaders. The first send can wait for metadata, even though sending records normally happens asynchronously. A later send can use cached metadata. If leadership changes, the client has to refresh its routing information rather than keep treating the old broker as the writer.

With the default partitioning behavior, a record with a key and no explicit partition is routed by hashing the serialized key bytes against the topic's partition count. The bytes matter: changing how the same logical order ID is encoded can change the selected partition. An explicitly supplied partition takes precedence over this key-based choice.

The application thread adds the serialized record to the accumulator. `Sender` runs on a separate producer thread and builds broker requests from ready batches. Grouping records this way reduces the number of requests and lets many application sends share a network round trip. It also means that `send()` returning a future is not evidence that Kafka has stored anything. Under pressure, `send()` itself can wait for buffer space rather than buffering without limit.

### Broker Append and Consumer Fetch

On the broker, `ReplicaManager` coordinates produce requests for the local partition leaders. A leader appends to its local log, represented by `UnifiedLog`. That log is split into *segments*, which are files covering successive portions of a partition. The active segment receives new appends; rolling to a new segment lets Kafka eventually remove old data without rewriting the entire partition.

The broker assigns offsets because it owns the append order. If two producers send to the same partition at the same time, neither client has enough information to decide which record goes first. Kafka can batch several records together, so a successful produce response includes a base offset from which the producer can determine the offsets of individual records in the batch.

Fetching uses an offset to locate data, not as a byte address. The broker can use a segment's offset index, which maps selected offsets to file positions, to get near the requested record and then scan the relevant batches. Fetch reads are also bounded by the partition's *high watermark*: the boundary up to which replication has made records visible to ordinary consumers. For this example's one-copy partition, there is no follower to wait for.

The consumer is configured when you construct `KafkaConsumer`; it decides what to read only after it has a partition assignment and a position. In this example `assign` and `seek` supply both explicitly. At run time, fetch responses supply batches to the client, and `poll` returns deserialized records to the application thread. A poll can return no records, several records from one partition, or records from several assigned partitions. It does not establish an order among those partitions.

Polling can advance the local position before application processing starts and can also move past records that are not returned, such as transaction control records. Position advancement does not wait for your database transaction to complete. If `poll` gives you offsets `19` and `20`, the position can already be `21` while your handler is still working on `19`. That distinction is why the position is useful for inspecting fetching but not sufficient as proof of completed work.

### See It Yourself

Run the two classes under a debugger. Break first on `KafkaProducer.send` to inspect the key and the absence of an explicit partition. Break on `RecordAccumulator.append` to see the resolved partition on the application thread, then on `Sender.runOnce` to see the producer's network thread drain the batch. `Sender.run` itself is entered only once, when that thread starts during `KafkaProducer` construction. A normal breakpoint can pause all threads, so do not use the debugger to draw timing conclusions.

To inspect the stored coordinates without attaching a debugger, pick the partition printed by the writer. This command reads directly from that partition's earliest available position and exits after two records. Use the actual partition in place of `0`; do not assume `order-42` mapped there.

```bash
partition=0 # Replace with the partition from OrderEventWriter.
kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic order-events --partition "$partition" --offset earliest \
  --max-messages 2 \
  --property print.key=true --property print.partition=true \
  --property print.offset=true
```

**Key points**
- The producer selects the partition; its leader assigns the offsets.
- Batches connect application-thread sends to background network writes.
- A consumer position measures what polling has returned, not what your handler has finished.

## Where the Model Breaks Under Load

A *hot partition* receives more work than the other partitions can help with. A common cause is a key that groups too much traffic. If your largest merchant supplies half the orders and you key by merchant ID, all those orders go to one partition. Spare capacity elsewhere does not drain that partition faster.

```mermaid
flowchart LR
    Orders["Many orders from one merchant"]
    Merchant["Merchant ID key"]
    Hot["One hot partition"]
    Order["Order ID key"]
    Spread["Several busy partitions"]
    Orders --> Merchant --> Hot
    Orders --> Order --> Spread
```
1. **Many orders from one merchant** presents one workload with many independent order histories. Each history needs its own ordering boundary; the merchant as a whole does not.
2. The **Merchant ID key** gives every record from the merchant the same route. That preserves a sequence for more records than the application needs to order together.
3. **One hot partition** now receives that merchant's traffic. Other partitions can be almost idle while reads from the hot one fall behind.
4. The alternative **Order ID key** groups updates by order instead. The key can vary across the merchant's orders but stays fixed within each order.
5. **Several busy partitions** shows the likely effect when orders distribute well. Hashing does not guarantee equal load, and an exceptionally busy single order can still make its partition hot.

Here is the wrong key beside the right one for **per-order** history. If order IDs are only unique within a merchant, build a stable key from both IDs. Do not group the whole merchant simply because one field is easier to access.

```java
package com.example.orderevents;

import org.apache.kafka.clients.producer.ProducerRecord;

public final class OrderEventKeys {
    public static ProducerRecord<String, String> groupedByMerchant(
            String merchantId, String orderId, String status) {
        return new ProducerRecord<>("order-events", merchantId, orderId + ":" + status);
        // Wrong for this workload: unrelated orders share one routing key.
    }

    public static ProducerRecord<String, String> groupedByOrder(
            String orderId, String status) {
        return new ProducerRecord<>("order-events", orderId, status); // Right: group one order.
    }
}
```

Consumer concurrency can undo the ordering you got from Kafka. A reader can poll offsets `19` and `20` in order, hand them to two worker threads, and finish `20` first. If the application must apply changes in partition order, keep effects for that partition serial or provide an explicit ordering mechanism. Parallelizing **across** partitions preserves more of Kafka's structure than making every record an independent job.

Adding partitions has a second cost: it changes the input to the default key-to-partition calculation. Existing records do not move. New records for a key may go to a new partition while its history remains in an old one. A consumer can then see the newer part before the older part. Treat partition expansion as a routing change if you rely on stable per-key order. One way to preserve the boundary is a planned cutover: stop the old writes, finish processing the old stream, then start writing to a new topic with the new partition count.

Use evidence before you change routing. *Lag* is how far a reader or group is from the readable end, usually expressed as an offset difference. For a group, inspect its committed offsets by partition instead of judging only from a topic-wide total. One partition with steadily growing lag while the others stay near the end suggests a concentrated workload or a slow path for that partition; it does not prove either one by itself.

```bash
group=order-history # Use an existing group; the manual reader does not create one.
kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group "$group"
```

Finally, lag can turn into missing history. *Retention* is the policy that limits how long, or how much, data Kafka keeps. When old segments go away, the earliest valid offset moves forward. A reader returning after a long outage might ask for data that is no longer there. Decide whether the service should stop for investigation or recover from a separate source. Silently jumping ahead may restore green health checks while leaving holes in the order history.

**Key points**
- Compare load and lag per partition before adding capacity.
- More partitions can change where future records for a key go.
- Keep effects ordered within a partition when the business needs that order.
- Retention bounds how far back a reader can recover from Kafka alone.

## What Topics, Partitions and Offsets Are NOT

```mermaid
flowchart LR
    Topic["Topic"]
    History["Many ordered histories"]
    Key["Key"]
    Route["Routing value"]
    Offset["Offset"]
    Coordinate["Position in one partition"]
    Topic --> History
    Key --> Route
    Offset --> Coordinate
```
1. **Topic** points to **Many ordered histories**: its partition logs are each ordered, but Kafka does not merge them into one timeline.
2. **Key** points to **Routing value**: the producer uses it to choose a partition by default. Reusing it does not give a record a unique identity.
3. **Offset** points to **Position in one partition**: it identifies a place in that log. It does not identify the same event in another partition or prove that a handler finished.

### Not a Topic-Wide Queue

Reading `PAID` in partition `2` after reading `CREATED` in partition `0` tells you about your reader's schedule, not which write came first. Even comparing the two offsets cannot answer that question. If you truly need one append order for all records, one partition can supply it, at the cost of giving up parallel reads across partitions. Before accepting that limit, verify that the business requires a global order and not merely an order per entity.

Unlike a queue that removes a task when you take it, Kafka keeps records independently of whether a consumer has read them. A second reader can independently read the same retained records. That is why an order-history updater and a reporting job can read from one topic without taking records away from each other.

### Not a Key-Value Database

Sending `order-42=PAID` does not provide a lookup for the latest status of `order-42`. Kafka reads by partition and offset, not by an arbitrary key. A consumer can build a separate table keyed by order ID if the application needs fast lookups. That table answers “what is the state now?” while the log can answer “what happened, and in what order within this partition?”

### Not a Count or a Processing Receipt

Offsets can have gaps. For example, *compaction*, an optional cleanup policy that retains the latest value for each key, can remove older records without renumbering the survivors. Seeing offsets `19` and `22` therefore does not by itself prove that your consumer dropped two messages. Likewise, subtracting two offsets measures a distance in offset space, not always an exact number of records.

Distinguish a record offset, the consumer's local position, and the group's checkpoint. The record offset locates the data. The position tells the client where to read next. The checkpoint tells a group where to resume. None of these, on its own, proves that the matching database write happened.

**Key points**
- A topic is not a global sequence or a destructive queue.
- A key routes records; a separate store can serve key-based lookups.
- Treat offsets as coordinates, not record counts or completion receipts.

## Putting It All Together

For the order history service, start with one sentence: *Changes for a given order must be applied in the order the service publishes them.* That sentence determines the stable order ID key and the need to preserve partition order on the consumer side. It does not require all orders to share one partition.

```mermaid
flowchart LR
    Rule["Changes ordered per order"]
    Key["Publish with order ID"]
    Receipt["Record topic, partition, offset"]
    Reader["Read and apply in partition order"]
    Operate["Check lag and retention"]
    Rule --> Key --> Receipt --> Reader --> Operate
```
1. **Changes ordered per order** defines the business requirement before you choose a Kafka setting. Different orders can progress independently.
2. **Publish with order ID** translates that requirement into a stable routing key. Keep its serialized form and routing assumptions consistent.
3. **Record topic, partition, offset** gives you an exact coordinate for support and debugging once Kafka acknowledges the write.
4. **Read and apply in partition order** means the service preserves the sequence in its effects, not just in the records it receives from `poll`.
5. **Check lag and retention** means you watch where work backs up and whether the needed history will still exist when a stopped reader returns.

Use the local exercise to trace one order from producer to reader. Run the writer on a fresh topic, copy the partition from its output, and read that partition twice. Both reads show the same two records because reading does not consume them from storage. Then send some other order IDs and inspect where those writes land. Different keys can share a partition. With default keyed routing, the same serialized key maps to the same partition as long as the partition count stays unchanged and no explicit partition overrides the choice.

In production, if a handler reports a missing `CREATED`, begin with the coordinates of the `PAID` record. Check whether `CREATED` was acknowledged in the same partition and at an earlier offset. If it was, inspect how the consumer applied the two records. If it was acknowledged in another partition, inspect the key bytes and partition-count history. If its offset is below the earliest retained offset, check your recovery source instead of retrying the same fetch.

**Key points**
- Start with the smallest business boundary that requires ordering.
- Follow topic, partition, and offset from acknowledgment to diagnosis.
- Separate routing failures, processing failures, and expired history before picking a fix.
