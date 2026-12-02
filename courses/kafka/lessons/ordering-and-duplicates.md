# Ordering and Duplicates

An order service publishes `PACKED` and then `SHIPPED` for order `851`. The tracking service occasionally displays `PACKED` after it has displayed `SHIPPED`. Both records reached Kafka in the right order. The tracking service handed them to separate worker threads, and the slower write finished last.

The team removes the worker pool. The state no longer moves backward under normal load, but a restart exposes a second problem. The service updates PostgreSQL, stops before saving its Kafka position, and receives the same record again. Its history screen now shows two shipping entries.

The fix starts by deciding what must stay in order: transitions for **one order**, not transitions for all orders. The producer routes each order to one partition, the consumer applies its transitions in sequence, and PostgreSQL records which events it has already applied.

Now a retry of `SHIPPED` leaves the state and history unchanged. If `SHIPPED` arrives before `PACKED`, the consumer detects the missing transition instead of pretending that the newer state makes the missing history irrelevant.

**Ordering and duplicate handling mean preserving the required sequence of business changes and making repeated delivery of the same change safe.**

## Choose What Must Be Ordered

An **ordering scope** is the set of changes whose relative order matters. For tracking, it is one order: `PACKED` must precede `SHIPPED` for order `851`, but neither transition needs to wait for order `992`. A Kafka **partition** is an ordered log within a topic. An **offset** is a record’s position in that partition. Offsets from different partitions cannot tell you which business change came first.

A record’s **key** is a value the producer can use to select a partition. With the default key-aware partitioning behavior, a producer serializes the order ID and uses those bytes to select a partition. For this to keep an order together, producers must agree on the topic, key bytes and partitioning behavior, and the partition count must stay stable. Sending numeric order ID `851` as binary bytes in one service and as the string `851` in another breaks that agreement.

```mermaid
flowchart LR
    Order851["Order 851 events"] --> LogA["Partition A"]
    Order992["Order 992 events"] --> LogB["Partition B"]
    LogA --> Tracking851["Tracking for order 851"]
    LogB --> Tracking992["Tracking for order 992"]
```
1. Order 851 events use one key and, in this example, go to Partition A. That partition gives those records a common log order.
2. Order 992 events use a different key and happen to go to Partition B. Different keys can also share a partition.
3. Tracking for order 851 applies the records from Partition A in order. Reading the log in order is not enough if the writes finish out of order.
4. Tracking for order 992 can advance independently from Partition B. No comparison of offsets across the two partitions is needed.

The log records the order in which records were appended, not the order in which the business intended them to happen. Two publisher instances can race on the same order. If one publishes `SHIPPED` before the other publishes `PACKED`, Kafka can faithfully preserve the wrong order.

Give each event two separate identifiers. An **event ID** identifies one business change and stays the same whenever that change is republished. An **aggregate version** is the change’s sequence number within one business entity, here an order. In this example, version `1` is `PACKED` and version `2` is `SHIPPED`. In a real service, assign the version where the order changes state and persist it with the event. The publisher should not invent a new version or event ID when a send times out.

A gap check is valid only if the consumer expects to receive every version in the sequence. If an order increments its version for address edits but the tracking topic contains only shipping events, use a separate contiguous sequence for the tracking feed. Otherwise a valid `SHIPPED` event can look as though it skipped a transition.

**Key points**
- An offset orders records within one partition, not across the topic.
- A stable key keeps related records together; it does not resolve races between publishers.
- Use a stable event ID to recognize repeats and a business version to detect gaps.

## Apply Each Transition Once

The tracking service maintains a **projection**, a database view of published events shaped for reading. Here it stores the current state of each order and a receipt for every applied event. A **database transaction** makes both writes succeed or fail together. A repeat is harmless only if the receipt proves that the associated state change committed.

Use the Kafka client directly for this example so that the offset commit is visible in the code. Configure the group and explicitly disable automatic offset commits. In a Boot application, the Kafka properties are:

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
      acks: all
      properties:
        enable.idempotence: true
    consumer:
      group-id: order-tracking
      enable-auto-commit: false
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      properties:
        max.poll.records: 100
```

Use equivalent properties if you instantiate Kafka clients outside Boot. The payload in this example is deliberately small: `<event-id>|<order-id>|<version>|<status>`. It keeps parsing out of the reliability discussion; in a real application, use an event format with an explicit schema. The Kafka key remains the order ID.

```java
package com.example.tracking;

import java.util.Objects;
import java.util.UUID;

public record OrderEvent(UUID eventId, long orderId, long version, String status) {
    public OrderEvent {
        Objects.requireNonNull(eventId);
        Objects.requireNonNull(status);
        if (orderId < 1 || version < 1) {
            throw new IllegalArgumentException("Order ID and version must be positive");
        }
        if (!status.equals("PACKED") && !status.equals("SHIPPED")) {
            throw new IllegalArgumentException("Unsupported tracking status: " + status);
        }
    }

    public String key() {
        return Long.toString(orderId);
    }

    public String encode() {
        return eventId + "|" + orderId + "|" + version + "|" + status;
    }

    public static OrderEvent decode(String value) {
        String[] fields = value.split("\\|", -1);
        if (fields.length != 4) {
            throw new IllegalArgumentException("Invalid order event");
        }
        return new OrderEvent(
                UUID.fromString(fields[0]),
                Long.parseLong(fields[1]),
                Long.parseLong(fields[2]),
                fields[3]);
    }
}
```

The publisher receives an event that already has a persisted identity. Waiting for acknowledgement here makes a send failure visible to the caller; it is not a recommendation to block on every send in a high-throughput publisher.

```java
package com.example.tracking;

import java.util.concurrent.ExecutionException;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerRecord;

public final class OrderEventPublisher {
    private final Producer<String, String> producer;
    private final String topic;

    public OrderEventPublisher(Producer<String, String> producer, String topic) {
        this.producer = producer;
        this.topic = topic;
    }

    public void publish(OrderEvent event) throws InterruptedException, ExecutionException {
        // Retry with the same event ID if the result is uncertain.
        producer.send(new ProducerRecord<>(topic, event.key(), event.encode())).get();
    }
}
```

On the receiving side, `processed_order_event` is an **inbox table**: a durable record of events this projection has processed. The event ID is its primary key. A second uniqueness constraint makes two different event IDs claiming the same order version an error, rather than treating them as harmless repeats.

```sql
CREATE TABLE order_tracking (
    order_id bigint PRIMARY KEY,
    version bigint NOT NULL CHECK (version > 0),
    status text NOT NULL CHECK (status IN ('PACKED', 'SHIPPED'))
);

CREATE TABLE processed_order_event (
    event_id uuid PRIMARY KEY,
    order_id bigint NOT NULL,
    version bigint NOT NULL CHECK (version > 0),
    status text NOT NULL CHECK (status IN ('PACKED', 'SHIPPED')),
    UNIQUE (order_id, version)
);
```

```mermaid
flowchart TD
    Receive["Receive event"] --> Claim["Insert receipt"]
    Claim -->|"Same event ID (insert skipped)"| Compare["Compare stored fields"]
    Compare -->|"Match"| Done["Finish database transaction"]
    Compare -->|"Mismatch"| Fail["Fail and roll back"]
    Claim -->|"New receipt"| Apply["Apply expected version"]
    Claim -->|"Version collision"| Fail
    Apply -->|"One row changed"| Done
    Apply -->|"No row changed"| Fail
    Done --> Offset["Commit Kafka offset"]
```
1. Receive event decodes the payload and checks that its order ID matches the Kafka key before opening the database transaction.
2. Insert receipt tries to claim the event ID. A new receipt goes to Apply expected version. A different event ID claiming an existing order version is a Version collision and goes to Fail and roll back.
3. Compare stored fields handles the Same event ID branch. A Match means there is nothing to apply again. A Mismatch means an ID was reused for different data, so processing fails.
4. Apply expected version inserts version `1` or updates a row at exactly the previous version. One row changed means the transition succeeded. No row changed means the precondition failed, so the receipt must roll back with the attempted write.
5. Finish database transaction commits the receipt and state together for a new event, or finishes without any change for a duplicate. Only after that succeeds does Commit Kafka offset advance the group’s saved position.

The code uses `JdbcTemplate` and `TransactionTemplate` backed by the same `DataSource`. Use a JDBC transaction manager, such as `JdbcTransactionManager`, and call `apply` without an enclosing database transaction. This makes a successful return from `apply` mean the transaction has actually committed, not merely joined another transaction that is still open.

```java
package com.example.tracking;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

public final class OrderProjection {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    public OrderProjection(JdbcTemplate jdbc, TransactionTemplate transactions) {
        this.jdbc = jdbc;
        this.transactions = transactions;
    }

    public void apply(OrderEvent event) {
        transactions.executeWithoutResult(transaction -> {
            int inserted = jdbc.update("""
                    INSERT INTO processed_order_event (event_id, order_id, version, status)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT (event_id) DO NOTHING
                    """, event.eventId(), event.orderId(), event.version(), event.status());

            if (inserted == 0) {
                Boolean matches = jdbc.queryForObject("""
                        SELECT order_id = ? AND version = ? AND status = ?
                        FROM processed_order_event WHERE event_id = ?
                        """, Boolean.class,
                        event.orderId(), event.version(), event.status(), event.eventId());
                if (!Boolean.TRUE.equals(matches)) {
                    throw new IllegalStateException("Event ID reused: " + event.eventId());
                }
                return;
            }

            int changed = event.version() == 1
                    ? jdbc.update("""
                            INSERT INTO order_tracking (order_id, version, status)
                            VALUES (?, ?, ?)
                            ON CONFLICT (order_id) DO NOTHING
                            """, event.orderId(), event.version(), event.status())
                    : jdbc.update("""
                            UPDATE order_tracking SET version = ?, status = ?
                            WHERE order_id = ? AND version = ?
                            """, event.version(), event.status(), event.orderId(),
                            event.version() - 1); // Require the immediate predecessor.

            if (changed != 1) {
                throw new IllegalStateException("Unexpected version " + event.version()
                        + " for order " + event.orderId());
            }
        });
    }
}
```

This version check enforces sequence, not every business rule. It does not, for example, prove that version `1` is `PACKED`. The order service owns that rule. If publishers are not trusted to enforce it, validate allowed state transitions as part of the same database write.

The consumer subscribes to the tracking topic before calling `pollOnce`. Run the method repeatedly on one consumer thread. If it throws, stop the loop and close the consumer; do not catch the exception and call `pollOnce` again. The consumer’s in-memory position can already be past the failed record, even though its saved group offset is not. The example commits after each record for clarity and supplies an explicit offset for that record’s partition.

```java
package com.example.tracking;

import java.time.Duration;
import java.util.Map;
import org.apache.kafka.clients.consumer.Consumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.TopicPartition;

public final class OrderedTrackingConsumer {
    private final Consumer<String, String> consumer;
    private final OrderProjection projection;

    public OrderedTrackingConsumer(Consumer<String, String> consumer,
                                   OrderProjection projection) {
        this.consumer = consumer;
        this.projection = projection;
    }

    public void pollOnce() {
        for (var record : consumer.poll(Duration.ofMillis(500))) {
            OrderEvent event = OrderEvent.decode(record.value());
            if (!event.key().equals(record.key())) {
                throw new IllegalArgumentException("Record key does not match order ID");
            }

            projection.apply(event);
            var partition = new TopicPartition(record.topic(), record.partition());
            // Save the next position only after the database commit.
            consumer.commitSync(Map.of(partition, new OffsetAndMetadata(record.offset() + 1)));
        }
    }
}
```

**Key points**
- Commit the event receipt and projection update in one database transaction.
- A repeated ID with changed data and a new ID claiming an old version are errors, not duplicates.
- Commit only a processed position, and stop rather than polling past a failed record.

## Under the Hood

There are three different records of progress: Kafka’s partition log, the consumer group’s saved offset, and PostgreSQL’s applied version. None of them substitutes for the others. The log says what arrived. The group offset says where a consumer should resume. The database version says what changed in the application.

```mermaid
sequenceDiagram
    participant P as Publisher
    participant L as Leader
    participant C as Tracker
    participant D as Postgres
    participant G as Coordinator
    P->>L: Send keyed record
    L-->>P: Acknowledge append
    C->>L: Fetch partition records
    L-->>C: Return records in offset order
    C->>D: Insert receipt and update
    D-->>C: Commit succeeds
    C->>G: Commit next offset
    G-->>C: Acknowledge offset commit
```
1. Publisher sends a keyed record to Leader, the broker responsible for appending to the selected partition.
2. Leader acknowledges the append when the producer’s acknowledgement requirement is met. This says nothing about whether Tracker has processed the record.
3. Tracker fetches records from Leader for its assigned partition, starting at its current position.
4. Leader returns the partition’s records in offset order. Tracker must preserve the required application order after receiving them.
5. Tracker asks Postgres to insert the receipt and update the order version in one transaction.
6. Postgres reports that the commit succeeded. The tracking change survives even if Tracker stops before its next instruction.
7. Tracker sends the next offset to Coordinator, the broker responsible for managing the consumer group’s saved positions.
8. Coordinator acknowledges the offset commit. A group member resuming from that saved position can continue after the processed record.

### From `send` to the partition log

The application constructs its Kafka clients with serializers, broker addresses and producer or consumer settings. A consumer’s subscription does not assign partitions by itself; group participation and assignment take effect as the consumer polls. Kafka can change that assignment later in a **rebalance**, a redistribution of partitions among group members.

At runtime, `KafkaProducer.send` serializes the key and value. With default key-aware partition selection and no explicit partition, Kafka hashes the serialized key and maps it to a partition using topic metadata. The producer’s `RecordAccumulator` collects records into batches by topic and partition. Its background `Sender` sends batches to the appropriate leader. That separation lets a publisher submit multiple records without doing network I/O on the calling thread for each one; the example’s `.get()` waits for the result after submission.

An **idempotent producer** lets Kafka recognize a producer’s retry of an already accepted batch. The broker tracks producer identity, epoch and sequence information for the partition. The sequence information also lets the broker check that batches from that producer arrive in the expected order. A fresh application call to `send`, even with identical bytes, is a new submission with new sequence information. Kafka does not parse `eventId` or compare order versions.

The leader assigns offsets when appending records. With `acks: all`, it waits for the required in-sync replication acknowledgement before replying successfully. The Kafka `KafkaConsumer.poll` call returns fetched records to the application thread. Records within a partition are returned in offset order. There is no meaningful overall order across partitions in the collection returned by a poll.

### The two commits and the gap between them

`TransactionTemplate.executeWithoutResult` uses its transaction manager to begin a transaction, invoke the callback and commit or roll back. `JdbcTemplate` uses the JDBC connection bound to that transaction. If the insert finds a competing event-ID claim, it can wait for that transaction to resolve. If the other transaction commits and the event-ID conflict causes the insert to return zero rows, the follow-up `SELECT` can see the committed receipt under PostgreSQL’s default `READ COMMITTED` isolation. If the other transaction rolls back, the insert can take the claim. If both inserts pass the initial conflict check before either sees the other, the separate `UNIQUE (order_id, version)` constraint can instead raise a uniqueness error. That transaction must roll back; a fresh attempt can then check the committed receipt.

The guarded `UPDATE` checks the previous version as part of the write. It is not a Java-side read and compare followed by an unconditional update. If version `3` arrives while the row is still at version `1`, the update changes zero rows. The exception rolls back the receipt too, so version `3` remains eligible to apply after the gap is repaired.

After the database commit, `KafkaConsumer.commitSync` sends an offset commit to the group coordinator. Kafka stores the group’s offset in its internal `__consumer_offsets` topic. The group offset is the **next** position to read: after processing offset `42`, the consumer commits `43`. This operation is separate from the database transaction.

If the process stops after the database commit but before the offset commit, another consumer can receive `42` again. It finds the durable receipt, verifies the payload and advances the offset without applying the change again. A failed offset commit or an uncertain database commit response deserves the same care: do not infer from an exception that neither system kept the write. Resume from Kafka’s saved position and let the receipt resolve the ambiguity.

### See It Yourself

In a local run with a fresh tracking group and empty projection tables, publish the following input to the tracking topic. `kafka-console-producer.sh` treats a tab as the default key separator when key parsing is enabled. The second line represents a republish of the same business event, not a producer protocol retry.

```bash
printf '851\t8deb1d98-313b-4ee3-80d7-f02d3b334851|851|1|PACKED\n851\t8deb1d98-313b-4ee3-80d7-f02d3b334851|851|1|PACKED\n' |
  bin/kafka-console-producer.sh --bootstrap-server localhost:9092 \
    --topic order-tracking-events --property parse.key=true
```

Put a breakpoint on `consumer.commitSync` for the first record, after `projection.apply` has returned. Check the database and the saved group position from separate sessions. Stop the process at that breakpoint, then restart it. For a fresh consumer group, use `auto.offset.reset: earliest` so the test still reads the records if it stopped before saving any offset.

```sql
SELECT order_id, version, status
FROM order_tracking WHERE order_id = 851;

SELECT event_id, version, status
FROM processed_order_event WHERE order_id = 851 ORDER BY version;
```

```bash
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group order-tracking
```

At the breakpoint the database already has version `1`, but the group has not saved progress for that record. After restart, both deliveries can be consumed without adding another receipt or updating the projection again. The group’s saved offset advances; the applied version remains `1`.

**Key points**
- The producer batches by partition and Kafka orders appends, not business intentions.
- PostgreSQL’s unique index and version predicate enforce different invariants.
- The database commit and the group offset commit are separate operations; a crash between them explains the replay.

## Keep the Guarantees Under Load

The easiest way to lose order is to move the write off the consumer thread without preserving partition order. The easiest way to lose data is to commit a position past work that has merely been submitted. This implementation does both:

```java
package com.example.tracking;

import java.time.Duration;
import java.util.concurrent.Executor;
import org.apache.kafka.clients.consumer.Consumer;

public final class UnsafeTrackingConsumer {
    private final Consumer<String, String> consumer;
    private final OrderProjection projection;
    private final Executor workers;

    public UnsafeTrackingConsumer(Consumer<String, String> consumer,
                                  OrderProjection projection, Executor workers) {
        this.consumer = consumer;
        this.projection = projection;
        this.workers = workers;
    }

    public void pollOnce() {
        for (var record : consumer.poll(Duration.ofMillis(500))) {
            workers.execute(() -> projection.apply(OrderEvent.decode(record.value())));
        }
        consumer.commitSync(); // Commits poll progress, not completed writes.
    }
}
```

If a worker handles version `2` before version `1`, the guard rejects version `2`. But the consumer may already have committed past it. A guard that correctly detects a gap cannot repair an offset that says the work is done. The sequential consumer avoids both errors. Increase parallelism first by running more consumers in the group so different partitions can make progress independently.

```mermaid
flowchart TD
    Head["Next partition record"] --> Attempt["Try database transaction"]
    Attempt -->|"Success"| Advance["Advance saved position"]
    Attempt -->|"Transient failure and retry budget remains"| Retry["Retry same record"]
    Retry --> Attempt
    Attempt -->|"Retry budget exhausted, missing version, or bad data"| Hold["Hold and investigate"]
    Advance --> Head
```
1. Next partition record is the earliest outstanding record for that partition. Try database transaction attempts its receipt and state change together.
2. Success goes to Advance saved position. The consumer can then proceed to the next record without leaving unfinished work behind.
3. Transient failure, such as a short database outage, goes to Retry same record. A bounded retry returns to Try database transaction without letting a later record overtake it.
4. Missing version or bad data goes to Hold and investigate. Retrying unchanged data is not a repair, and advancing the saved position would skip the failed transition.

### Batch commits without committing past a hole

A synchronous offset commit for each record adds a broker round trip to each database write. You can instead commit once per successfully processed batch. Keep one next offset per partition, updating it only after `apply` succeeds. The offset map must describe a **contiguous processed prefix**: every record delivered before the saved position in that partition must be complete. A completed offset `45` cannot cover unfinished offset `44`. If the process dies before the batch commit, more records are replayed, but their receipts make the replay safe.

If you do use workers, keep Kafka consumer calls on the consumer thread. Run work in order within each partition, limit queued work, and have the consumer thread track completions. A partition can be paused to stop it from supplying more records while the consumer keeps polling. Handle partition revocation explicitly: a new owner may start while work from the old owner is still finishing. The database checks are still required; pausing and reassignment are not database locks.

### Budget for stalls and retry without overtaking

`max.poll.records` limits how many records one call to `poll` returns. `max.poll.interval.ms` limits how long the consumer can go between polls before the group can treat it as failing to make progress. Budget for the whole poll, including database lock waits, network delays and offset commits. A batch of 100 records taking three seconds each already consumes five minutes of processing before commit overhead. Tune batch size against slow-case timings, not just the average write time.

Moving a failing record to a retry topic lets later records proceed. That can work for independent records; it breaks strict order if a later transition depends on the failed one. A **dead letter topic** holds records that could not be processed. Writing a record there is useful for investigation, but it does not apply the missing transition. If version `2` physically precedes version `1` in the log, endlessly retrying version `2` at the head will never reach version `1`. Repair or rebuild from a trusted source, or design a durable holding mechanism for gaps. Do not simply skip version `2` and assume that processing version `1` will fix it.

### Treat partition changes and receipt expiry as migrations

Adding partitions changes the mapping from key hashes to partition numbers. Old records remain where they were. If new records for order `851` go to a different partition, two consumers can work on that order at the same time. The version check detects some consequences, but it cannot move the records back into sequence. For strict ordering, use a planned cutover: stop or fence old writers, drain through a known boundary, then start the new route. A **hot key** is an order ID that generates a disproportionate share of traffic. Splitting its events across partitions loses the single-partition ordering guarantee. To preserve the same business requirement, sequence those events before applying them.

Receipt deletion also changes behavior. Keep receipts for as long as your service promises to accept replays, including operator resets and backfills. A receipt deleted too early can turn a valid duplicate into a version error. Monitor duplicate receipts, version gaps and offset commit failures separately. Rising duplicates may indicate restarts; a single gap for a key can point to a publisher or routing defect. Lag alone cannot tell you which occurred.

**Key points**
- Parallelize across partitions before adding concurrency within a partition.
- Commit only contiguous completed progress, and budget poll time for slow writes and retries.
- Retry topics, partition expansion and receipt deletion can invalidate ordering or replay assumptions.

## What Ordering and Duplicates Is NOT

```mermaid
flowchart LR
    Need["Required guarantee"] --> All["Order across partitions"]
    Need --> Receipt["One database effect"]
    Need --> Latest["Latest snapshot only"]
```
1. Required guarantee is the property you need to state before choosing a design. These three branches are separate requirements, not sequential steps.
2. Order across partitions asks for a common sequence across independent logs. A Kafka partition key does not provide that sequence.
3. One database effect asks for a repeated business event to leave PostgreSQL unchanged. A durable receipt written with the state change supplies that protection.
4. Latest snapshot only asks for the newest complete state. That contract can permit skipped versions, unlike the transition history used in this lesson.

### Not a Global Order

A topic with one partition gives all its records a common append order. It also gives one consumer group only one active consumer for that partition at a time. It still cannot establish the intended business order when independent publishers race. Use a single partition for a genuine shared invariant, not to make unrelated order IDs appear serialized in a demo.

### Not an Exactly-Once Promise for Every Side Effect

Kafka producer idempotence does not deduplicate two application submissions of the same event. Kafka transactions can coordinate Kafka writes and group offsets, but they do not commit PostgreSQL with Kafka. The receipt protects the database work in this lesson. It cannot undo an email already sent before a rollback. For effects outside that transaction, record intent durably and use a stable idempotency key at the destination if it supports one.

### Not Always a Contiguous Version Check

If every message contains a complete snapshot, accepting version `5` directly after version `3` may be correct. For a read model that needs only the latest snapshot, this SQL updates an existing row only when the incoming version is newer:

```sql
PREPARE apply_tracking_snapshot (bigint, bigint, text) AS
    UPDATE order_tracking
    SET version = $2, status = $3
    WHERE order_id = $1 AND version < $2; -- Snapshots can skip versions.

EXECUTE apply_tracking_snapshot(851, 5, 'SHIPPED');
```

For transition events, the same predicate would silently skip missing work. If version `4` adds a tracking scan that the customer must see, setting the current status to `SHIPPED` at version `5` does not recover that scan. Choose the predicate based on what a record represents, not on which errors are easier to suppress.

**Key points**
- One partition supplies a common append order, not a universal business clock.
- A database inbox protects work in its transaction, not effects in another system.
- “Newest wins” fits complete snapshots only when intermediate versions are dispensable.

## Putting It All Together

For order `851`, the contract is strict transition order with safe replay. The source assigns versions and stable event IDs. The publisher routes by order ID. The consumer checks that each new transition follows its predecessor, writes the receipt and state together, and commits the Kafka offset last.

```mermaid
flowchart LR
    Assign["Assign ID and version"] --> Route["Route by order ID"]
    Route --> Verify["Check receipt and version"]
    Verify --> Save["Commit database result"]
    Save --> Commit["Commit next offset"]
    Save -->|"Crash before offset is saved; record is reachable at restart"| Replay["Replay same event"]
    Replay --> Verify
```
1. Assign ID and version happens at the source. Republish attempts keep both values.
2. Route by order ID puts the order’s events in the same partition under stable routing.
3. Check receipt and version distinguishes an exact repeat from a new transition or a conflict. Only an exact repeat or a valid next transition can proceed.
4. Commit database result makes the receipt and state durable together. A repeat finishes without changing either.
5. Commit next offset records the position the group should resume from.
6. After a crash before the offset is saved, Kafka can redeliver the record if it is still retained and the restart position is at or before it. If the group has no usable saved offset, the offset reset policy determines where it starts. On replay, the committed receipt prevents a second database effect.

Verify both failure modes before trusting the design. Stop the process between the two commits and confirm that a replay leaves one receipt and one applied transition. Then deliver version `3` while the projection is at version `1`: the database must stay at version `1`, no receipt for version `3` should survive, and the consumer must not save a position past it. Those checks prove different things. The first proves recovery from duplication; the second proves that a gap cannot quietly rewrite the history.

**Key points**
- Define the ordering scope, stable identity and sequence at the source.
- Put correctness in the database transaction and treat the Kafka offset as progress.
- Test a replay and a gap separately; passing one test says nothing about the other.
