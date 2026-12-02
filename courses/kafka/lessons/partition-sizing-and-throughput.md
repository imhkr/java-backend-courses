# Partition Sizing and Throughput

At noon, the `order-events` topic falls behind. At checkout, a Java service publishes one event per order change. In the warehouse, six running copies of another Java service read those events and update a database. Adding six more copies does not make the warehouse catch up.

The topic has six partitions. A partition is an ordered, append-only log within a topic. The warehouse copies share a consumer group, which divides the work so that each partition has at most one assigned reader in that group at a time. With one reader per copy, six partitions give twelve copies only six places to work.

The team considers doubling the partition count. A closer look changes the plan: the publisher uses the merchant ID as the key, the value Kafka uses to route a record. One large merchant accounts for much of the traffic, and all of that merchant's events land in one partition. Giving the group more places to work does not divide that merchant's stream.

The warehouse needs events for the same order in sequence, not every event for a merchant in sequence. The team tests order IDs as keys on a fresh topic, measures how fast each reader can finish warehouse updates, and checks what happens when a broker, a Kafka server, is unavailable. The new partition count comes from those measurements, not from the number of service copies already deployed.

**Partition sizing is choosing the number of ordered logs in a Kafka topic to meet throughput and recovery targets while preserving the ordering your application needs.**

## Start with the Work, Not the Broker Count

Throughput is completed work per unit of time. For the warehouse, count an event when its database update finishes, not when Kafka delivers it to the application. For the publisher, count a write when Kafka acknowledges it. Record both events per second and bytes per second: a stream of small records can exhaust database capacity, while a stream of large records can exhaust network or disk capacity at a much lower event rate.

Size for a recovery window as well as ordinary traffic. A backlog is work that has arrived but has not finished. If peak input is 18,000 events per second and you want to clear a backlog of 3.6 million events within ten minutes while that input continues, readers must complete 24,000 events per second: 18,000 for new arrivals and 6,000 for the backlog. These are example requirements, not Kafka performance figures.

```mermaid
flowchart LR
    A["Peak arrivals"] --> C["Required completion rate"]
    B["Backlog and deadline"] --> C
    C --> E["Candidate partition count"]
    D["Measured reader rate"] --> E
    E --> F["Skew and failure test"]
```

1. **Peak arrivals** sets the work per second that readers must keep up with during the recovery window.
2. **Backlog and deadline** adds the work per second needed to catch up: divide the backlog in events by the allowed recovery time in seconds.
3. **Required completion rate** adds those two rates. Independently, benchmark the **Measured reader rate** with one reader assigned one partition, using representative records, database calls, and latency requirements. Both rates feed the candidate partition-count calculation.
4. **Measured reader rate** gives you a divisor for **Candidate partition count**: divide the required completion rate by the rate one reader can sustain and round up, assuming one active reader per partition.
5. **Candidate partition count** goes into the **Skew and failure test**. Keep it only if the busiest partitions and the surviving brokers can handle the workload within your deadlines.

Suppose one reader assigned one partition completes 2,200 events per second in that test. Dividing 24,000 by 2,200 and rounding up gives eleven partitions as a starting point. If you test twelve, the average is 2,000 events per second per partition. At that average, a partition whose share is just 10% above average reaches the measured reader rate. Averages can make a nearly full design look comfortable.

Do the same check in bytes. If the serialized key and value average 900 bytes together, 18,000 events per second means 16.2 MB/s of key and value data before batch overhead and compression. That is not a prediction of broker traffic. Compression acts on batches, brokers copy data to other brokers, and readers fetch their own copies over the network. Use the estimate to design the test, then measure the actual bytes on the paths that matter.

Choose the key before you finalize the count. An order ID spreads independent orders while keeping changes to one order together. It does not split a single busy order, and Kafka does not infer which of two concurrent updates happened first in the business. If a business rule depends on update order, the publisher must establish that order, for example by publishing changes in sequence from a durable log of committed changes. Do not trade away an ordering requirement just to get a flatter traffic graph.

**Key points**
- Size for peak arrivals plus the rate needed to clear backlog by the deadline.
- Measure completed application work and broker bytes separately.
- Treat the even-distribution calculation as a starting point and test the hottest partition.

## Build a Testable Candidate

Use a fresh topic so you can compare keys without splitting an existing order history. On a Kafka cluster with at least three brokers, create a twelve-partition candidate. The replication factor is the number of copies of each partition. This topic has three copies and requires at least two to be caught up enough to count toward acknowledgments when the publisher uses `acks=all`.

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic order-events-v2 --partitions 12 --replication-factor 3 \
  --config min.insync.replicas=2

bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe \
  --topic order-events-v2
```

`--describe` reports each partition's leader, replicas, and in-sync replicas. A leader is the copy that accepts writes for that partition. A replica is any copy, and the in-sync replica set, or ISR, contains the copies Kafka currently considers sufficiently caught up. Before you run a comparison, check that the topic has the intended replica placement and that all expected replicas are in the ISR. Otherwise, you are starting with a degraded cluster.

```mermaid
flowchart LR
    A["Committed order change"] --> B["Publisher uses order ID"]
    B --> C["Selected partition"]
    C --> D["Assigned warehouse reader"]
    D --> E["Database update completes"]
```

1. **Committed order change** supplies the order ID and event payload after the source service has committed the change.
2. **Publisher uses order ID** sends the ID as the Kafka record key so that changes for that order have a common routing input.
3. **Selected partition** holds the record in its append order. With the same key bytes, routing rule, and partition count, later events for that order select the same partition.
4. **Assigned warehouse reader** fetches records from that partition and applies them in order if its processing path is sequential for that partition.
5. **Database update completes** is the completion event the capacity test counts. Merely receiving the record does not mean the warehouse has caught up.

Include Spring Kafka in the Java service that publishes the changes. The following `application.yml` establishes a starting producer configuration, not a recommended setting for every topic. A producer batch groups records for one partition so that Kafka can send and compress them together. `batch-size` sets the target batch buffer size in bytes. `linger.ms` is how long the producer may wait to fill a batch before it is eligible to send it; it is not a guarantee of total send latency.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
      acks: all
      batch-size: 32768
      compression-type: lz4
      properties:
        "[linger.ms]": 5
```

This version publishes with the wrong key for the warehouse workload. It compiles and can publish successfully, which is why the problem often passes functional tests. The failure appears when the busiest merchant's event rate exceeds what its assigned reader can process.

```java
package com.example.partitions;

import java.util.concurrent.CompletableFuture;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.support.SendResult;

public final class MerchantKeyPublisher {
    private final KafkaTemplate<String, String> kafka;

    public MerchantKeyPublisher(KafkaTemplate<String, String> kafka) {
        this.kafka = kafka;
    }

    public CompletableFuture<SendResult<String, String>> publish(
            String merchantId, String eventJson) {
        return kafka.send("order-events-v2", merchantId, eventJson); // One busy merchant stays on one partition.
    }
}
```

For the stated requirement, publish by order instead. Use a stable, globally unique order ID; if IDs are unique only within a merchant, use an unambiguous encoding of both IDs. Return the future so the caller can observe success or failure. In a load run, keep a bounded number of sends outstanding. Calling `get()` immediately after every send measures one-at-a-time acknowledgment latency as much as partition capacity; ignoring the futures counts failed sends as work.

```java
package com.example.partitions;

import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.support.SendResult;
import org.springframework.stereotype.Component;

@Component
public final class OrderKeyPublisher {
    private final KafkaTemplate<String, String> kafka;

    public OrderKeyPublisher(KafkaTemplate<String, String> kafka) {
        this.kafka = kafka;
    }

    public CompletableFuture<SendResult<String, String>> publish(
            String orderId, String eventJson) {
        return kafka.send("order-events-v2",
                Objects.requireNonNull(orderId, "orderId"), eventJson); // Route by the ordering unit.
    }
}
```

Use the returned `SendResult` to record the actual partition from its record metadata. Feed the same arrival schedule, payload sizes, and merchant distribution to each experiment. Use separate fresh topics with the same settings when comparing key schemes, so old records and earlier group progress do not contaminate the result. Compare acknowledged writes per partition with completed warehouse updates per partition. If both the merchant-key and order-key runs hit the same database ceiling, increasing the partition count will not fix it.

**Key points**
- Test the key and partition count together with representative traffic.
- Keep the producer's pending work bounded and count only acknowledged writes.
- Verify replica placement and health before comparing runs.

## Under the Hood

The topic and its partition assignments exist before the application starts. In KRaft, Kafka's metadata system, the active controller records topic and partition metadata in the cluster's metadata log. Brokers use that metadata to serve the partitions they host. The producer learns the topic's partition count and partition leaders through metadata requests to brokers; it does not ask the controller to route each record.

At application startup, Spring builds the `KafkaTemplate` and its producer factory. With the usual non-transactional Spring Boot configuration, `DefaultKafkaProducerFactory` creates the shared `KafkaProducer` on first use. Creating that producer sets up a `RecordAccumulator`, which holds unsent batches, and starts a background `Sender` thread. The partition for a particular order is not selected at startup. That happens when the application submits a record and the client has the topic metadata it needs.

```mermaid
sequenceDiagram
    participant App as App
    participant Tpl as KafkaTemplate
    participant Prod as KafkaProducer
    participant Acc as RecordAccumulator
    participant Send as Sender
    participant Lead as Leader
    participant Rep as Follower
    App->>Tpl: Send keyed record
    Tpl->>Prod: Send ProducerRecord with callback
    Prod->>Prod: Obtain topic metadata, serialize, and select partition
    Prod->>Acc: Append record to partition batch
    par Calling thread
        Prod-->>Tpl: Return Kafka send future
        Tpl-->>App: Return CompletableFuture
    and Successful background I/O
        Send->>Acc: Drain ready batches
        Send->>Lead: Send produce request
        Lead->>Lead: Append batch and assign offsets
        Rep->>Lead: Fetch new records
        Lead-->>Rep: Return log data
        Rep->>Rep: Append data to local log
        Rep->>Lead: Report progress in subsequent fetch
        Lead-->>Send: Acknowledge after replication requirements are met
        Send->>Tpl: Invoke producer callback
        Tpl->>Tpl: Complete App's CompletableFuture
    end
```

1. **App** calls `KafkaTemplate.send` with the topic, order ID, and payload. The template builds a `ProducerRecord` and calls the Kafka **Producer**, a `KafkaProducer`.
2. **Producer** serializes the key and value, hashes the key bytes, and appends the record to a batch for the selected partition in the `RecordAccumulator`.
3. **Producer** returns its send future to `KafkaTemplate`, which returns a `CompletableFuture` to **App**. If that future is still pending, the write has not yet been acknowledged to the application. The background I/O in the next steps does not have to wait for `KafkaTemplate.send` to return.
4. **Sender** drains ready batches from **Producer**'s accumulator. This occurs on the producer's background I/O thread rather than on the application thread that submitted the record.
5. **Sender** sends a produce request to **Leader**. The broker appends the batch to the partition log and assigns offsets, the positions of records within that partition.
6. **Follower** sends a fetch request to **Leader**, asking for records starting at its next offset.
7. **Leader** returns log data to **Follower**, which appends the data to its local copy.
8. **Follower** sends another fetch with its new offset. **Leader** uses the reported position to track how much the follower has replicated. There can be several followers doing this independently.
9. **Leader** replies to **Sender** when the conditions for `acks=all` are met. A successful acknowledgment requires replication to the in-sync set, subject to the configured minimum. With three replicas all in sync, the minimum of two does not mean Kafka acknowledges after just two copies.
10. **Sender** runs the Kafka producer completion callback. `KafkaTemplate` uses that callback to complete **App**'s future with metadata on success or an exception on failure.

For this example, no explicit partition or custom partitioner is configured and keys are not ignored. The built-in producer path hashes the serialized key with Murmur2, a hash function, converts the result to a nonnegative value, and takes the remainder after dividing by the partition count. A useful consequence is that equal key bytes go to the same partition. A useful warning is that the routing input is bytes, not your Java object's idea of equality. Changing the key serialization can change placement even if the application calls the key the same thing.

The accumulator maintains batches by topic and partition, with a queue of batches for each active partition. It appends to an existing batch when there is room; otherwise it needs another batch buffer. `Sender` takes batches that are ready and can include batches for several partitions in one request to a common leader broker. More partitions do not imply more producer I/O threads. At the same total event rate, spreading records over more partitions can yield smaller batches, weaker compression, and more work per event. The effect depends on key distribution, batch and linger settings, and how long batches wait.

An asynchronous `send` is also not a promise that the call returns immediately. If metadata is unavailable or the producer cannot allocate batch buffer space, the calling thread can wait up to the applicable `max.block.ms` limit. A slow broker can therefore first show up as a longer time to complete futures and later as a longer time to submit sends. These are different symptoms worth timing separately.

On the read path, consumers join their group at runtime. A broker acting as group coordinator manages group membership. When the group divides its partitions among members, each reader learns which partitions it owns; that redistribution is called a rebalance. A `KafkaConsumer` fetches from the leaders for its assigned partitions, and the warehouse's polling thread receives records through `poll`. One consumer can read several partitions. That does not give a sequential listener a separate processing thread for each one.

Suppose a reader gets twelve records and the database stalls on the first. The remaining eleven can already be fetched and waiting in the reader's memory, but none of their updates have started or completed. Adding a partition will not unblock the stalled call. If that processing pattern also prevents the reader from polling within `max.poll.interval.ms`, it can lose its assignment, adding a rebalance to the load problem. This is why the completion rate belongs in the sizing calculation, while the polling and processing times belong in diagnosis.

### See It Yourself

Set a debugger breakpoint at `KafkaProducer.doSend` to watch the serialized key and selected partition on the calling thread. Set a second breakpoint at `RecordAccumulator.append` to see records for the same partition enter the same batch when space allows. Use `Sender.run` to locate the producer's background thread, then compare the partition and offset from the completed `SendResult` with the leaders listed by `kafka-topics.sh --describe`. Do this in a development run: stopping the I/O thread also changes batch timing and can cause timeouts.

**Key points**
- Partition selection happens on send using serialized key bytes and current metadata.
- Batching is per partition, while one producer I/O thread sends batches across partitions.
- An acknowledged write, a fetched record, and a finished database update are three different milestones.

## Change Capacity Without Breaking Order

Adding partitions to an existing topic is not a data redistribution operation. Old records stay where they were written. A producer that refreshes its metadata uses the new divisor in the hash calculation, so even an unchanged order ID can route elsewhere. Producers may refresh at different times, which means a mixed routing period can begin before every publisher even knows about the expansion.

```mermaid
flowchart TD
    A["Need more capacity"] --> B{"Must existing key order hold?"}
    B -->|"No"| C["Expand and remeasure"]
    B -->|"Yes"| D["Prepare a new topic"]
    D --> E["Gate and drain old writes"]
    E --> F["Finish old reads"]
    F --> G["Switch and resume"]
```

1. **Need more capacity** starts with evidence that partitions or their assigned readers are the constraint, rather than a shared database or exhausted broker network.
2. **Must existing key order hold?** asks whether a new event for a key may be processed before an older event already on the topic.
3. **No** leads to **Expand and remeasure**. Expand in place only if the application can tolerate remapping, then measure the actual post-change traffic and reader work.
4. **Yes** leads to **Prepare a new topic**. Create it with the tested count and routing rule while the old topic is still live.
5. **Gate and drain old writes** stops new writes to the old topic and waits for outstanding sends to reach a known outcome. Hold new changes durably while the gate is closed.
6. **Finish old reads** waits for warehouse updates through the old topic's final boundary on every partition. Fetch progress alone is not enough.
7. **Switch and resume** sends new records only to the new topic and releases held changes in the required order. Retain the old topic for investigation or a controlled replay.

This is the wrong way to scale a live topic that still requires ordering across existing history. It also assumes the old topic has fewer than twelve partitions.

```bash
# Wrong for ordered history: the hash divisor changes, but old records do not move.
bin/kafka-topics.sh --bootstrap-server localhost:9092 --alter \
  --topic order-events --partitions 12
```

The fresh `order-events-v2` topic and `OrderKeyPublisher` are the write side of the safer approach; a new topic by itself is not the cutover. Once you have gated all old-topic publishers and settled outstanding sends, record the final log-end offset for every old partition. The log-end offset is the next offset after the last appended record. Wait until the warehouse can show that it has durably handled all records before those offsets. The consumer-group command below reports committed offsets, meaning the positions the group has saved for resuming reads.

```bash
# Compare committed positions to the cutover boundary after old writes stop.
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group warehouse-orders
```

Use the committed positions as proof of processing only if the application commits after the database work is durable. If it commits earlier, use a separate durable completion record. Once the switch is complete, don't simply point writers back to the old topic if the new one has already accepted traffic. A return cutover needs its own boundary, or it can invert order just as the original expansion could.

A full write gate costs time and can make the queue upstream grow. If that cost is unacceptable, you need a migration protocol that fences publishers and tracks completion per key, or a different routing design agreed before launch. That is more application state and more failure cases to test. Do not substitute “read both topics at once” for a protocol that knows which history comes first.

Count replicas when you budget the change. Twelve partitions at replication factor three mean 36 partition copies for this one topic, even while healthy traffic uses only twelve leaders. Each hosted copy adds log files, indexes, and work to recover or catch up data. More partitions can help spread leadership across brokers, but they can also add work during restarts and spread the same producer traffic across smaller batches. Moving existing replicas between brokers can correct uneven placement without changing where keys hash; it does not add parallelism within a partition.

**Key points**
- Adding partitions does not move old records and can remap existing keys.
- For an ordered cutover, drain writes and verify durable reads before switching.
- Budget for partition copies and for the work brokers do when those copies catch up.

## What Partition Sizing Is NOT

Several controls change throughput, but each changes a different part of the system. Use the constraint you can observe to decide what to change.

```mermaid
flowchart TD
    A["Too much unfinished work"] --> B["One key is hot"]
    A --> C["One group has idle readers"]
    A --> D["Shared database is full"]
    B --> E["Check the ordering unit"]
    C --> F["Check partition assignments"]
    D --> G["Measure database capacity"]
```

1. **Too much unfinished work** is the symptom. Separate work by key, partition, and downstream operation before concluding that Kafka is short of partitions.
2. **One key is hot** leads to **Check the ordering unit**. Determine whether that key groups work that can safely be split; another partition will not divide one unchanged key.
3. **One group has idle readers** leads to **Check partition assignments**. Look for unassigned readers and verify that the assigned readers, rather than a shared dependency, are the limiting factor.
4. **Shared database is full** leads to **Measure database capacity**. If the warehouse can't complete more database updates, increasing Kafka reader parallelism can add waits without adding throughput.

### A Fix for One Indivisible Key

More partitions create more logs, not more ways to process a single ordered stream. If the application's real ordering unit is a merchant, keep the merchant key and improve the work on that path. You might combine multiple updates in a database transaction if business semantics permit it, reducing round trips while preserving update order. If one merchant still exceeds the resulting ceiling, the sequencing requirement or the workload has to change.

### Another Name for Replication or Reader Count

A second replica preserves another copy of a partition. It does not give a group another assignment for that partition. Likewise, an additional reader beyond the number of assignable partitions may help replace a failed reader, but it cannot increase steady-state parallelism. Independently deployed groups can each read the same partition, but that performs separate work; it does not divide warehouse processing among more members of the same group.

### A Substitute for Measuring the Sink

The sink is where the consumer writes its result, in this case the warehouse database. Imagine a test in which warehouse completion stops increasing at 19,000 events per second while acknowledgments at the publisher remain fast. If database connection waits climb as readers are added, investigate the database before trying eighteen partitions. A higher `poll` rate or an empty producer buffer tells you nothing about that write bottleneck.

**Key points**
- A partition cannot split an ordering requirement.
- Replicas provide copies; partitions provide assignments within a consumer group.
- More concurrent readers can make a saturated downstream service slower.

## Putting It All Together

Turn the estimate into an acceptance test with an explicit pass condition. For the example, the candidate must sustain 18,000 arrivals per second and finish 24,000 warehouse updates per second during recovery. It must also meet your service's write and processing latency limits. Measure under normal conditions and under the failure conditions you promise to handle. If you only need to keep up during a broker failure and can catch up afterward, write those as two separate targets.

```mermaid
flowchart LR
    A["Set workload targets"] --> B["Run candidate under load"]
    B --> C["Repeat with broker loss"]
    C --> D{"Targets met?"}
    D -->|"No"| E["Fix measured constraint"]
    E --> B
    D -->|"Yes"| F["Roll out with a boundary"]
```

1. **Set workload targets** fixes the peak input rate, record sizes, key distribution, recovery deadline, and acceptable latency before the benchmark starts.
2. **Run candidate under load** tests the partition and reader counts together using acknowledged writes, completed database updates, and per-partition traffic.
3. **Repeat with broker loss** runs the same workload in a test cluster while a broker is unavailable. Observe leader changes, remaining replica health, and how long the warehouse takes to recover when the broker returns.
4. **Targets met?** compares the observed results with both the normal and degraded targets. Passing on total throughput while one partition misses its deadline is not a pass.
5. **No** leads to **Fix measured constraint**. Change what limits throughput, then return to **Run candidate under load** with the same workload so the comparison tells you what improved.
6. **Yes** leads to **Roll out with a boundary**. Use the ordered cutover if history matters and verify the same completion signals once real traffic arrives.

First run the twelve-partition topic with enough readers to occupy all twelve assignments. Then compare it with a smaller candidate and the same workload. If the smaller one meets all targets, prefer it: fewer partitions are less work to operate. If twelve fails because several readers reach their measured per-partition ceiling and the traffic can be spread farther, test a larger count. If one order dominates or the database reaches its ceiling, change that constraint instead.

During the broker-loss run, a partition with three healthy copies before the loss may be able to continue with two in sync, but only after any necessary leader change and only while the minimum is still satisfied. Do not count on twelve partitions being equally cheap to serve after a broker drops out. The surviving brokers may now lead a larger share of the traffic. When the missing broker returns, fetching the data it missed consumes resources that the live workload also needs.

Read the results at the same level you will act on them. A topic-wide average can justify the hardware budget, but a per-partition completion gap tells you whether to revisit the key. If publisher latency rises first, check batching and the brokers serving those partitions. If the publisher stays fast and warehouse completions flatten, check reader assignment and database waits. If throughput declines only after broker loss, test leader placement and the capacity of the survivors before changing the partition count.

Write down why the chosen count passed: the ordering unit, actual key distribution, reader count, peak and recovery rates, and degraded-mode results. That record gives the next engineer a reason to change the count when the workload changes, rather than a number to copy to every new topic.

**Key points**
- Pick the smallest tested count that meets normal and degraded targets.
- Test the loss and return of a broker, not just a healthy cluster.
- Record the ordering unit and measured bottleneck alongside the partition count.
