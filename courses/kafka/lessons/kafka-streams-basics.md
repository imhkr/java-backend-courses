# Kafka Streams Basics

At 9:05 a.m., the fulfillment dashboard says order `O-17` has one item. The warehouse sees three. The dashboard updated a shared total from two service instances, and the second write replaced the first. Retrying either request just changes which number wins.

The order service already publishes one Kafka record per accepted item addition. Each record has an order ID as its key and a quantity as its value. You want to turn those additions into a running total without making the order service wait for a second database write.

You build a separate Java application that reads the additions in order for each order ID, remembers the current total, and publishes the new total to another Kafka topic. The dashboard can restart without making the order service resend anything. If the calculator loses a machine, a replacement can rebuild the totals it needs from Kafka.

That solves the lost update, but it introduces a new set of questions. Who owns the total for `O-17`? What survives a crash? Why might the dashboard see `3` without ever seeing `1`? Those answers come from how Kafka Streams divides work, stores state, and publishes results.

**Kafka Streams is a Java library that runs inside your application to read Kafka records, process them with optional recoverable local state, and write results back to Kafka.**

## From Additions to Current Totals

A Kafka *topic* is a named collection of records. A *partition* is one ordered log within that topic. A producer that uses the standard key-based partitioning behavior sends records with the same serialized key to the same partition, provided the partition count stays fixed. That is the first requirement for this design: every addition for `O-17` must reach the same partition of `orders.additions.v1`.

A *topology* is the graph of processing steps your application defines. This topology reads the additions, rejects records that do not fit its contract, groups the valid records by order ID, and adds each quantity to the total for that order. It publishes totals to `orders.totals.v1`.

```mermaid
flowchart LR
    A["Additions topic"] --> B["Validate record"]
    B -->|"Invalid"| C["Rejects topic"]
    B -->|"Valid"| D["Group by order ID"]
    D --> E["Update totals store"]
    E --> F["Totals topic"]
```

1. The **Additions topic** supplies each order ID and quantity to **Validate record**.
2. **Validate record** sends an **Invalid** record to the **Rejects topic** so a consumer can investigate it without applying it to a total. In this lesson, invalid means a blank or missing key, or a null or nonpositive quantity, after decoding succeeds.
3. **Validate record** sends a **Valid** record to **Group by order ID**, using the key that the producer already assigned.
4. **Group by order ID** sends the record to **Update totals store**, which reads the old total for that key and adds the quantity. The store is the calculator’s local working copy of its totals.
5. **Update totals store** supplies updates to the **Totals topic**. A local cache can combine several updates for the same key before publication, so the topic is not an audit trail of every intermediate total.

Kafka Streams represents the additions as a `KStream`: each record is a separate event. Two records with key `O-17` and value `2` mean two additions, not one replacement. It represents the result as a `KTable`: each update sets the current value for a key. If the calculator publishes `O-17 → 1` and then `O-17 → 3`, the current total is `3`, not `4`.

A *serde* specifies how to serialize a typed value to bytes and deserialize bytes back to that type. Here the key serde is for `String`, and both the input quantity and output total use the `Long` serde. A producer sending the text `"2"` is not sending the binary `Long` that this topology expects. That failure happens before your validation predicate can run.

The input and output topics also need different retention contracts. The additions are events, so this example uses delete retention rather than keeping only the latest record per key. Kafka removes old segments according to the configured retention limits; the example does not set a size limit. The totals are current values, so the output uses *log compaction*: Kafka can remove older values for a key while retaining its latest value. Compaction does not run on demand, and a consumer can still see older values. The consumer must replace its stored total on each update.

**Key points**
- Partitioning by order ID gives one task an ordered view of the additions for that order.
- A `KStream` carries events; a `KTable` carries updates to current values.
- Keep event history and current totals in separate topics with different retention contracts.

## Build and Run the Calculator

Use the `org.apache.kafka:kafka-streams:4.4.0` dependency in a Java 25 application. The example uses the Kafka Streams library directly so you can see which code defines the topology and which code starts it. It does not need a web server or an application framework.

Create the three application topics before starting the calculator. The commands assume an existing Kafka cluster at `localhost:9092` with at least three brokers. The replication factor is the number of brokers that hold copies of a partition. Three partitions give the input up to three active processing tasks for this topology; three replicas improve availability but do not increase that processing parallelism.

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic orders.additions.v1 --partitions 3 --replication-factor 3 \
  --config cleanup.policy=delete

bin/kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic orders.totals.v1 --partitions 3 --replication-factor 3 \
  --config cleanup.policy=compact

bin/kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic orders.additions.rejects.v1 --partitions 3 --replication-factor 3 \
  --config cleanup.policy=delete
```

The calculator names its store `order-totals`. A stable name makes it easier to identify the store in topology descriptions and its associated internal topic in Kafka. The aggregation uses `Math.addExact` so a total outside the range of a `long` fails rather than wrapping to an apparently valid negative number. A production contract should bound quantities and totals before that limit becomes an outage.

```java
package com.example.orderstreams;

import java.util.Properties;

import org.apache.kafka.common.serialization.Serdes;
import org.apache.kafka.streams.KafkaStreams;
import org.apache.kafka.streams.StreamsBuilder;
import org.apache.kafka.streams.StreamsConfig;
import org.apache.kafka.streams.Topology;
import org.apache.kafka.streams.kstream.Consumed;
import org.apache.kafka.streams.kstream.Grouped;
import org.apache.kafka.streams.kstream.KStream;
import org.apache.kafka.streams.kstream.Materialized;
import org.apache.kafka.streams.kstream.Produced;

public final class OrderTotalsApplication {
    private OrderTotalsApplication() {
    }

    public static Topology topology() {
        var builder = new StreamsBuilder();
        var additions = builder.stream(
                "orders.additions.v1",
                Consumed.with(Serdes.String(), Serdes.Long()));

        KStream<String, Long> valid = additions.filter(
                OrderTotalsApplication::validAddition);

        additions.filterNot(OrderTotalsApplication::validAddition)
                .to("orders.additions.rejects.v1",
                        Produced.with(Serdes.String(), Serdes.Long()));

        valid.groupByKey(Grouped.with(Serdes.String(), Serdes.Long()))
                .reduce(Math::addExact, Materialized.as("order-totals"))
                .toStream()
                .to("orders.totals.v1",
                        Produced.with(Serdes.String(), Serdes.Long()));

        return builder.build();
    }

    private static boolean validAddition(String orderId, Long quantity) {
        return orderId != null && !orderId.isBlank()
                && quantity != null && quantity > 0;
    }

    public static void main(String[] args) {
        String bootstrapServers = args.length > 0 ? args[0] : "localhost:9092";
        String stateDirectory = args.length > 1 ? args[1] : "./streams-state";

        var config = new Properties();
        config.put(StreamsConfig.APPLICATION_ID_CONFIG, "order-totals-v1");
        config.put(StreamsConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers);
        config.put(StreamsConfig.STATE_DIR_CONFIG, stateDirectory);
        config.put(StreamsConfig.PROCESSING_GUARANTEE_CONFIG,
                StreamsConfig.EXACTLY_ONCE_V2);
        config.put(StreamsConfig.REPLICATION_FACTOR_CONFIG, 3);

        Topology topology = topology();
        System.out.println(topology.describe());

        var streams = new KafkaStreams(topology, config);
        Runtime.getRuntime().addShutdownHook(
                new Thread(streams::close, "order-totals-shutdown"));
        streams.start();
    }
}
```

`groupByKey` says that the existing record key is the grouping key. The reducer uses the first valid quantity as the initial total and calls `Math.addExact` when there is already a value for the key. `Materialized.as` gives the resulting table a named state store. `toStream` turns the table’s forwarded updates into records that `to` writes to the totals topic.

The `application.id` identifies this logical application. Run replicas with the same ID so they share the processing work. Give each process its own writable state directory when running multiple instances on one machine. Two processes should not share a live store directory.

```mermaid
flowchart LR
    A["Additions partitions"] --> B["Java calculator replicas"]
    B --> C["Local totals stores"]
    B --> D["Changelog topic"]
    B --> E["Totals topic"]
    B --> F["Rejects topic"]
```

1. **Additions partitions** supply records to **Java calculator replicas**. The replicas use one application ID and divide the partitions among themselves.
2. **Java calculator replicas** keep their assigned totals in **Local totals stores**, so the calculation does not make a remote read for every addition.
3. **Java calculator replicas** write logged state updates to a Kafka **Changelog topic**, an internal topic used to recover store contents. Kafka Streams creates and manages it.
4. **Java calculator replicas** write forwarded current values to the **Totals topic**, which is the public result of this application.
5. **Java calculator replicas** write decoded records that fail validation to the **Rejects topic**. The example preserves the readable key and value; it does not add a reason code or source metadata.

Use a producer that writes the same types as the topology. This small program waits for each write so the order of additions for `O-17` is straightforward to inspect. It is a smoke-test producer, not a throughput example.

```java
package com.example.orderstreams;

import java.util.Properties;
import java.util.concurrent.ExecutionException;

import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.LongSerializer;
import org.apache.kafka.common.serialization.StringSerializer;

public final class SampleAdditions {
    private SampleAdditions() {
    }

    public static void main(String[] args)
            throws InterruptedException, ExecutionException {
        String bootstrapServers = args.length > 0 ? args[0] : "localhost:9092";
        var config = new Properties();
        config.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers);

        try (var producer = new KafkaProducer<String, Long>(
                config, new StringSerializer(), new LongSerializer())) {
            producer.send(new ProducerRecord<>(
                    "orders.additions.v1", "O-17", 1L)).get();
            producer.send(new ProducerRecord<>(
                    "orders.additions.v1", "O-17", 2L)).get();
            producer.send(new ProducerRecord<>(
                    "orders.additions.v1", "O-18", 4L)).get();
            producer.send(new ProducerRecord<>(
                    "orders.additions.v1", "O-18", -1L)).get();
        }
    }
}
```

For the first run, use fresh application topics, an unused local state directory, and a test cluster with no existing internal topics or committed offsets for `order-totals-v1`. Run the producer once. After the calculator catches up and commits, the latest totals are `O-17 → 3` and `O-18 → 4`; the negative addition goes to the rejects topic. There is no ordering promise between different partitions, and there may be no separate `O-17 → 1` update. Running the producer twice sends new input records and changes the totals again.

**Key points**
- Use the same key and value encodings on both sides of the input topic.
- Keep the application ID stable across replicas and give each process its own local state directory.
- Verify current values, not the count or cross-partition order of intermediate updates.

## Under the Hood

The line `valid.groupByKey(...).reduce(...)` defines work; it does not consume records. `StreamsBuilder` records the source, filters, aggregation, store, and sinks. `build()` returns a `Topology`, and `describe()` lets you inspect the graph before starting the client. Because the sample only filters and then groups on the existing key, it does not need an intermediate repartition topic.

`KafkaStreams.start()` starts the runtime. A `StreamThread` polls for input and runs assigned *tasks*. A task is a unit of work that runs a copy of a portion of the topology for assigned topic partitions. For this one-input topology, each input partition has one active task and each active task owns the corresponding shard of `order-totals`. A thread can run multiple tasks; adding threads does not split a partition between them.

During assignment, Kafka Streams uses the common application ID to distribute tasks across replicas. When ownership changes, the new owner has to make its local state usable before processing new input for that task. It can reuse valid local state and replay any missing updates from the corresponding changelog partition. If it has no usable local state, it rebuilds the shard from the changelog. Another replica’s process memory is not part of that recovery path.

The diagram follows an update to a key that already has a total. The **Reduce processor** manages state and invokes the **Reducer** (`Math.addExact`) only to calculate the new value. **Store** is the task’s key-value store. This example shows a commit-driven cache flush, not two synchronous network writes per input.

```mermaid
sequenceDiagram
    participant T as StreamThread
    participant A as StreamTask
    participant S as SourceNode
    participant R as Reduce processor
    participant M as Reducer
    participant K as Store
    participant F as Totals sink
    participant P as Producer
    T->>A: Supply polled records and drive task processing
    A->>S: Process next decoded record
    S->>R: Forward via valid filter
    R->>K: Read total for O-17
    K-->>R: Return 1
    R->>M: Apply Math.addExact to 1 and 2
    M-->>R: Return 3
    R->>K: Store new total 3
    T->>A: Prepare commit via task manager
    A->>K: Flush state-store cache
    K->>P: Enqueue changelog write via record collector
    K->>F: Forward via cache-flush listener and toStream
    F->>P: Enqueue totals write via record collector
    A->>P: Flush pending sends via record collector
    T->>P: Add processed offsets and commit transaction via task manager
```

1. **StreamThread** polls Kafka and drives the assigned **StreamTask**. The input serdes decode the record before the task invokes **SourceNode**.
2. **SourceNode** forwards through the valid filter to the **Reduce processor**. The record keeps key `O-17` and quantity `2`. The rejects filter does not forward it.
3. The **Reduce processor** looks up `O-17` in its own **Store** shard, not across application instances.
4. **Store** returns `1`. If that value is still cached, the processor can use it without waiting for a Kafka commit.
5. The **Reduce processor** calls the **Reducer** with `1` and `2` and puts the returned `3` into **Store**. With caching enabled, repeated writes for the same key can collapse into one pending update.
6. During commit preparation, **StreamTask** flushes the store cache. Cache pressure can also trigger a flush before commit preparation.
7. The logged **Store** enqueues the changelog write through the record collector. The changelog records the resulting value for state restoration.
8. The cache-flush listener forwards the table update downstream from the aggregation’s processor context. It does not call the reduce function again. With caching disabled, the processor can forward the update without waiting for a cache flush.
9. The update passes through `toStream` to the **Totals sink**, which enqueues `O-17 → 3`. The task flushes pending producer sends during commit preparation.
10. Under `exactly_once_v2`, the **Producer** adds the processed input offsets to the same transaction as the output and changelog writes, then commits it. Those offsets mark where processing should resume; the consumer may already have polled ahead.

The local store is not a participant in the broker transaction. Its bytes can change before the transaction commits. If processing fails, Kafka Streams must recover a usable local view of committed state before relying on it. That distinction matters when diagnosing an incident: seeing `3` in a local store does not prove a downstream consumer can see `3`.

The commit boundary also explains why a consumer’s configuration matters. A consumer using `read_committed` does not deliver records from aborted transactions and must wait for unresolved transactions where they block the readable portion of a partition. If an instance dies after sending writes but before committing, a replacement can reprocess the uncommitted input from the committed position. A committed reader does not treat those aborted writes as a second total update. This guarantee applies to the Kafka transaction; it does not make a second producer submission of the same business event disappear.

### See It Yourself

Start with the topology description printed at startup. Look for `order-totals` attached to the aggregation and for the three application topics at the source and sinks. There should be no repartition step for this graph. Once the calculator has started and processed input, use the first command to confirm that the changelog topic exists and inspect its partition metadata. Use the second command to read committed records from the public totals topic. The timeouts make the commands convenient for a smoke test; a consumer may time out before an update is available if the application has not finished starting or committing.

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe \
  --topic order-totals-v1-order-totals-changelog

bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic orders.totals.v1 --from-beginning --timeout-ms 10000 \
  --consumer-property isolation.level=read_committed \
  --property print.key=true \
  --property key.deserializer=org.apache.kafka.common.serialization.StringDeserializer \
  --property value.deserializer=org.apache.kafka.common.serialization.LongDeserializer
```

For a call-by-call inspection in a local run, put a breakpoint in `org.apache.kafka.streams.processor.internals.StreamTask.process` and another in `org.apache.kafka.clients.producer.KafkaProducer.commitTransaction`. The first is on the processing path; the second is a transaction boundary, not a per-record callback. Avoid pausing a live instance: a long pause can change the assignment and obscure the behavior you are trying to observe.

**Key points**
- The topology defines the graph; stream threads execute the graph using partition-owned tasks.
- Each task owns local state, and the changelog gives a replacement a way to restore it.
- With `exactly_once_v2`, Kafka output, changelog writes, and processed input offsets commit together.

## Where It Fails Under Load

A *hot key* is a key that accounts for enough traffic to dominate its partition. If one order receives most of the additions, that order still has one active task. Adding application replicas can help busy partitions that have work to distribute; it cannot spread one order’s running total across replicas while preserving this topology’s ownership and order.

Watch lag by partition, not only as a group total. *Lag* is the distance between a partition’s logged input and the consumer’s recorded position. In this application the committed position advances at transaction boundaries, so a short gap is not proof that processing is stuck. Sustained growth on one partition while the others stay caught up calls for a different investigation than growth on every partition.

```mermaid
flowchart TD
    A["Totals fall behind"] --> B["Compare input partitions"]
    B -->|"One stays behind"| C["Check key skew and task health"]
    B -->|"Many fall behind"| D["Check shared capacity"]
    A --> E["Check store restoration"]
```

1. **Totals fall behind** means additions have arrived but the expected current values have not become visible within your freshness target.
2. **Compare input partitions** to find out whether the delay is isolated or shared. Compare trends over multiple commits instead of treating one observation as a diagnosis.
3. If **One stays behind**, **Check key skew and task health**. A hot order ID, a slow disk on the assigned instance, or a task repeatedly changing owners can isolate the delay to one partition.
4. If **Many fall behind**, **Check shared capacity**. Look for CPU saturation, blocked stream threads, disk contention, and slow broker writes or transaction commits.
5. Also **Check store restoration** when **Totals fall behind**, especially during a rollout. A replacement may be reading a large changelog before it can process its share of new additions. Input lag alone does not tell you how far restoration has progressed.

A *repartition* is an intermediate Kafka write and read that redistributes records by key, even if the key has not changed. Do not add one just to make a grouping call look explicit. This alternative reselects the same key, marking the stream for repartitioning before aggregation even though the producer already routed it correctly:

```java
package com.example.orderstreams;

import org.apache.kafka.common.serialization.Serdes;
import org.apache.kafka.streams.kstream.Grouped;
import org.apache.kafka.streams.kstream.KStream;
import org.apache.kafka.streams.kstream.KTable;

public final class RedundantRekey {
    private RedundantRekey() {
    }

    public static KTable<String, Long> totals(KStream<String, Long> valid) {
        return valid.groupBy((orderId, quantity) -> orderId,
                        Grouped.with(Serdes.String(), Serdes.Long())) // Same key, extra hop.
                .reduce(Math::addExact);
    }
}
```

Use `groupByKey` as in the calculator when the producer already partitions by order ID and the topology has not changed the key. If the input is keyed by customer ID and carries the order ID in its value, use `groupBy` to select the order ID. The DSL repartitions before aggregation. Without that step, a local per-order aggregation would need a separate guarantee that all additions for each order already reach the same task. A necessary repartition costs broker storage, network traffic, and another queue to monitor. An unnecessary one charges all three costs for no correctness gain.

Do not increase the input partition count as a quick fix on a running keyed aggregate. The default key-to-partition mapping can change when the partition count changes. An order’s old records can remain on one partition while new records land on another. Kafka Streams also sees that the existing `order-totals` changelog no longer has one partition per task, and it stops with an "invalid partitions" error. If someone works around that by resetting the application and rebuilding, two tasks end up with partial totals for the same order. Plan a migration that preserves ownership or rebuilds from complete history into a correctly partitioned input. More partitions do not split a hot key even after that migration.

Recovery has its own capacity budget. Local state requires disk space; a replacement restoring many stores requires broker read capacity, network bandwidth, and local writes. An unwindowed total has no automatic expiry for old orders. A *window* groups records into a time interval, which changes the meaning of the total; adding one just to cap disk use is not equivalent to retiring completed orders. If totals should expire, define what closes an order and how late additions are handled before designing state removal.

**Key points**
- Diagnose persistent lag by partition and check whether tasks are processing or restoring.
- Repartition when the grouping key changes, not when it already matches the input routing.
- Treat partition expansion and state retirement as changes to correctness, not just capacity.

## What Kafka Streams Is NOT

```mermaid
flowchart LR
    A["Requirement"] -->|"Run keyed calculations"| B["Kafka Streams application"]
    A -->|"Find any total on demand"| C["Query serving layer"]
    A -->|"Apply an external effect once"| D["Idempotent receiver"]
```

1. **Requirement** is the job you need to do. Decide whether it is computing a result, serving one to callers, or executing an external effect.
2. To **Run keyed calculations**, use a **Kafka Streams application** when Kafka input should drive partitioned computation and recoverable state.
3. To **Find any total on demand**, use a **Query serving layer**. It can consume the totals topic into a database or explicitly route a query to the instance that owns the relevant store.
4. To **Apply an external effect once**, use an **Idempotent receiver** that can recognize a repeated request and avoid applying its effect twice. A Kafka transaction does not perform that check for a remote system.

### Not a Broker Feature

The brokers store and serve records. Your Java processes run the topology. Deploying a topic configuration does not install a reducer on a broker, and adding a broker does not give the calculator another stream thread. If every calculator instance stops, input can still accumulate in Kafka, but no application instance advances the totals.

### Not a Global Query Service

An instance may own all, some, or none of the active totals shards, depending on the task assignment. A local read that misses `O-17` can mean the key belongs to another instance, not that the order is absent. Ownership can change during a rollout. If the dashboard needs an endpoint that serves any order, it needs either routing that understands task ownership or a separate read model. Reading the compacted totals topic into a database trades another stored copy and some delay for a straightforward query interface.

### Not Exactly Once for Business Effects

An *idempotent* operation can receive the same request again without applying the effect a second time. This matters if a consumer of the totals sends a notification or writes to an external service. If that service accepts the request but the consumer stops before recording its progress, the next attempt can send the request again. Use a stable operation ID and a destination that records or enforces it. Do not place blocking remote calls inside the reducer: a slow destination delays other keys on the same thread, and an aborted Kafka transaction cannot undo the call.

The same distinction applies to the input. If the order service publishes the same item addition in two distinct Kafka records, `exactly_once_v2` can process both correctly and still leave the business total too high. This sample’s input contains only an order ID and a quantity. It cannot distinguish a duplicate from two legitimate additions of the same quantity. If repeated submissions are possible, design a stable event ID and decide where to enforce its uniqueness.

**Key points**
- Brokers hold the logs; your deployed Java processes run the calculation.
- Local state ownership is not the same thing as a cluster-wide query interface.
- Kafka transaction guarantees do not deduplicate business events or cover remote side effects.

## Putting It All Together

A useful acceptance test is not just “did it print `3`?” Check both the value and the recovery contract. Use fresh application topics for the first run, and keep the application ID fixed during the restart test. Keep disposable test topics separate from any existing calculator because reusing input history changes the expected totals.

```mermaid
flowchart LR
    A["Publish sample additions"] --> B["Verify committed totals"]
    B --> C["Stop calculator"]
    C --> D["Start with empty local state"]
    D --> E["Publish one more addition"]
    E --> F["Verify recovered total"]
```

1. **Publish sample additions** once to fresh input. They include two valid additions for `O-17`, one for `O-18`, and one invalid quantity.
2. **Verify committed totals** using `read_committed`. The latest values are `3` and `4`, and the negative quantity belongs in the rejects topic.
3. **Stop calculator** after you have observed those committed results. This isolates state restoration from the separate question of what happens to in-flight transactions during an unclean crash.
4. **Start with empty local state** by passing a different, unused state directory to the calculator. Keep the same application ID and Kafka topics. The calculator must recover the previous committed state without its old local files.
5. **Publish one more addition** with key `O-17` and value `5L`, using the same producer code and serdes but only that single record.
6. **Verify recovered total** by waiting for the next committed value for `O-17`. It should be `8`, not `5`. A value of `5` would show that the new addition was applied without the prior total.

Before rollout, also check what your input retention means for a rebuild. Restarting the same application can restore the store from its changelog. Starting with a new application ID does not inherit the old application’s state or committed input offsets. If historical additions have expired, even reading from the earliest remaining input cannot reconstruct lifetime totals. Decide whether you will retain enough history or build an explicit state migration before you need one.

This calculator is a good fit when the result can be computed from keyed records, local state is affordable, and Kafka is the boundary for publishing results. If the source of truth is already a database and the only requirement is to increment a row within that database’s existing transaction, use the database transaction. Kafka Streams earns its place here because the calculation must run independently of the order service and recover from Kafka.

**Key points**
- Verify committed results and state restoration separately.
- Preserve the application ID for ordinary restarts; treat changing it as a rebuild or migration.
- Choose Kafka Streams when partitioned computation and recovery from Kafka solve a problem your existing write path does not.
