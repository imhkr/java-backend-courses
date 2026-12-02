# Offset Commits

An order service reads `orders.created`, a Kafka topic, and writes each order to PostgreSQL. Kafka splits the topic into partitions, which are ordered logs. In partition `0`, the consumer reads an order at offset `41`. An offset is a record’s position within one partition, not an identifier for the order itself.

The consumer writes the order to PostgreSQL, then the process dies. On restart, another instance reads offset `41` again. The database write succeeded, but Kafka was never told that this application could move past the record.

The team tries saving progress as soon as records arrive. Now a crash can happen after Kafka saves progress but before PostgreSQL saves the order. On restart, the application skips the order. The missing row is harder to detect than a duplicate.

The fix is to choose which failure the application can recover from. Write the order first, make repeating that write safe, then tell Kafka where to resume. For this service, seeing offset `41` twice is acceptable. Losing it is not.

**An offset commit saves a resume point for a consumer group and partition. A consumer in that group uses the saved offset when it needs to initialize its position and the offset is still usable.**

## Read Position Versus Saved Progress

Once the consumer initializes an assigned partition’s *position*, that position is the offset from which it will next read. If there is a gap, the next record delivered can have a higher offset. A consumer group has a *committed offset* for each partition where it has saved progress. The position belongs to the running consumer; the committed offset survives it. Neither tells you whether PostgreSQL has saved a row.

Suppose a call to `poll()` returns offsets `40`, `41`, and `42` from partition `0`. The consumer can now have position `43` even though your loop has not called PostgreSQL once. If only offsets `40` and `41` are safely stored, `42` is the highest safe resume point. Saving `43` would tell a replacement consumer to skip unfinished work.

```mermaid
flowchart TD
    A["Saved offset 40"] --> B["Poll collects records at offsets 40 to 42"]
    B --> C["Poll advances position to 43, then returns the records"]
    C --> D["Database saves orders from offsets 40 and 41"]
    D --> E["Commit offset 42"]
    E --> F["Replacement starts at offset 42"]
```
1. **Saved offset 40** is where the group can resume before this batch makes any progress.
2. **Poll collects records at offsets 40 to 42** prepares three records for delivery to the application.
3. **Poll advances position to 43, then returns the records** describes the read position in this example, where the poll does not advance over any additional offsets. No database work has happened yet.
4. **Database saves orders from offsets 40 and 41** makes the first two results durable. Offset `42` is still unfinished.
5. **Commit offset 42** saves the next offset the group needs, not the last offset it finished.
6. **Replacement starts at offset 42** assumes the commit succeeded and that offset is still usable.

The cutoff is per partition. If partition `1` has safely processed a batch through offset `109`, you can commit `110` there while partition `0` stays at `42`. A slow record in partition `0` does not make `110` unsafe in partition `1`.

Within one partition, the cutoff covers a completed *prefix*: the records you have finished in the order they were delivered, without jumping over an unfinished record. If workers finish offsets `40` and `42` while `41` is still running, the safe cutoff is `41`. Kafka offsets can have gaps, so “prefix” does not mean every integer must appear. It means every delivered record before the cutoff is accounted for.

Do not confuse a restart with another `poll()` on the same consumer. Leaving a record uncommitted does not rewind the running consumer. If your loop catches a database error and simply polls again, the consumer can continue from its current position. You must retry the failed work, deliberately reset the position with `seek()` while you still own the partition, or stop and let the group resume from saved progress.

**Key points**
- `poll()` advances the read position; it does not certify that business work finished.
- Commit the next offset to read, not the last offset processed.
- Track a separate completed prefix for each partition.

## Commit After the Database Write

For this service, the database operation is a projection: a table that stores the application’s view of each order. Each event has a stable event ID, carried as the Kafka record key. Reapplying the same event should leave the table unchanged. That property is called *idempotence*. Here, a primary key and `ON CONFLICT DO NOTHING` make the insert idempotent.

```sql
CREATE TABLE order_projection (
    event_id text PRIMARY KEY,
    payload text NOT NULL
);
```

The example assumes that an event ID always refers to the same immutable event. If your producer can reuse an ID with a different payload, silently keeping the original row hides a producer error. Likewise, this insert does not make an email or a payment idempotent. Those effects need their own protection.

```java
package com.example.offsets;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.Objects;
import javax.sql.DataSource;
import org.apache.kafka.clients.consumer.ConsumerRecord;

public final class OrderProjection {
    private final DataSource dataSource;

    public OrderProjection(DataSource dataSource) {
        this.dataSource = Objects.requireNonNull(dataSource);
    }

    public void store(ConsumerRecord<String, String> record) throws SQLException {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(true);
            try (PreparedStatement statement = connection.prepareStatement("""
                    INSERT INTO order_projection (event_id, payload)
                    VALUES (?, ?)
                    ON CONFLICT (event_id) DO NOTHING
                    """)) {
                statement.setString(1, Objects.requireNonNull(record.key()));
                statement.setString(2, Objects.requireNonNull(record.value()));
                statement.executeUpdate();
            }
        }
    }
}
```

This example uses the standard JDBC `DataSource`, which is a Java SE API. The connection runs in JDBC auto-commit mode, so the insert is committed as its own database transaction. JDBC auto-commit and Kafka auto-commit are unrelated settings. If you replace this insert with several statements, return from `store()` only after the database transaction has committed, not after its statements have merely executed.

Here is the failure the service must avoid. The no-argument `commitSync()` attempts to save the consumer’s current positions for all assigned partitions with a valid position, including partitions that returned no records in this poll. The loop calls it before writing any orders. `commitSync()` waits for Kafka to acknowledge the offset commit or reports failure; it does not wait for any database work.

```java
package com.example.offsets;

import java.sql.SQLException;
import java.time.Duration;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.KafkaConsumer;

public final class EarlyCommitLoop {
    private final KafkaConsumer<String, String> consumer;
    private final OrderProjection projection;

    public EarlyCommitLoop(
            KafkaConsumer<String, String> consumer, OrderProjection projection) {
        this.consumer = consumer;
        this.projection = projection;
    }

    public void readOneBatch() throws SQLException {
        ConsumerRecords<String, String> records = consumer.poll(Duration.ofSeconds(1));
        if (!records.isEmpty()) {
            consumer.commitSync(); // Wrong: the database work has not started.
        }
        for (ConsumerRecord<String, String> record : records) {
            projection.store(record);
        }
    }
}
```

```mermaid
flowchart TD
    A["Poll returns offset 41"] --> B["Wrong order: commit 42 first"]
    A --> C["Right order: save order first"]
    B --> D["Crash before database write"]
    C --> E["Crash before offset commit"]
    D --> F["Resume at 42 and miss order"]
    E --> G["Replay 41 and keep one row"]
```
1. **Poll returns offset 41** gives both versions the same order to handle.
2. **Wrong order: commit 42 first** saves progress before the application has any durable result.
3. **Right order: save order first** inserts the row before asking Kafka to save progress.
4. **Crash before database write** leaves offset `42` committed and the order absent.
5. **Crash before offset commit** leaves the order present and offset `41` still eligible for replay.
6. **Resume at 42 and miss order** is the failure the early commit creates.
7. **Replay 41 and keep one row** is the recoverable failure: the primary key prevents a second insert.

The safer loop passes an explicit map to `commitSync()`. Each map key is a `TopicPartition`, a topic name paired with a partition number. Each value is an `OffsetAndMetadata`, which carries the next offset and can also carry a record’s leader epoch, a number identifying the period of partition leadership. Copying that epoch along with the offset gives Kafka’s client the information it can use to validate the position after leadership changes.

```java
package com.example.offsets;

import java.sql.SQLException;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.TopicPartition;

public final class DurableCommitLoop {
    private final KafkaConsumer<String, String> consumer;
    private final OrderProjection projection;

    public DurableCommitLoop(
            KafkaConsumer<String, String> consumer, OrderProjection projection) {
        this.consumer = consumer;
        this.projection = projection;
    }

    public void run() throws SQLException {
        while (true) {
            ConsumerRecords<String, String> records = consumer.poll(Duration.ofSeconds(1));
            Map<TopicPartition, OffsetAndMetadata> completed = new HashMap<>();

            for (ConsumerRecord<String, String> record : records) {
                projection.store(record); // Return only after the database write commits.
                TopicPartition partition = new TopicPartition(record.topic(), record.partition());
                completed.put(partition,
                        new OffsetAndMetadata(record.offset() + 1, record.leaderEpoch(), ""));
            }

            if (!completed.isEmpty()) {
                consumer.commitSync(completed, Duration.ofSeconds(5));
            }
        }
    }
}
```

If a database call throws, this loop does not commit any of the batch. Records whose rows were already stored may be delivered again. If the offset commit throws, the loop also exits. In either case, the caller closes the consumer and must not restart the loop with the same consumer position. This is a deliberate trade: replay more records rather than advance past a failure. A persistent bad record needs an explicit operational decision or recovery policy; restarting indefinitely cannot fix it.

The entry point below pins the *classic* consumer group protocol so the implementation trace in the next section matches the program. The group protocol determines how consumers join, receive partitions, and maintain membership. The code disables automatic offset commits, chooses a starting policy for a group with no usable saved offset, and puts a size limit on the records handed to the loop in one poll.

```java
package com.example.offsets;

import java.sql.SQLException;
import java.util.List;
import java.util.Properties;
import javax.sql.DataSource;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.serialization.StringDeserializer;

public final class OrdersConsumer {
    private final DataSource dataSource;

    public OrdersConsumer(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public void run(String bootstrapServers) throws SQLException {
        Properties config = new Properties();
        config.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers);
        config.put(ConsumerConfig.GROUP_ID_CONFIG, "orders-projection");
        config.put(ConsumerConfig.GROUP_PROTOCOL_CONFIG, "classic");
        config.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, "false");
        config.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        config.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, "100");
        config.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
        config.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);

        try (KafkaConsumer<String, String> consumer = new KafkaConsumer<>(config)) {
            consumer.subscribe(List.of("orders.created"));
            new DurableCommitLoop(consumer, new OrderProjection(dataSource)).run();
        }
    }
}
```

**Key points**
- Use `enable.auto.commit=false` when the application owns the durable-work boundary.
- Save the database result before committing that partition’s next offset.
- A durable uniqueness constraint makes replay safe for this insert.

## Under the Hood

The call to `consumer.commitSync(completed, Duration.ofSeconds(5))` starts with a Java map and ends with a broker-side update. It does not travel to the broker that happens to lead `orders.created` partition `0` unless that broker is also the group coordinator. The *group coordinator* is the broker that manages this group’s membership and saved offsets.

```mermaid
sequenceDiagram
    participant App as Order loop
    participant Client as Classic client
    participant Lookup as Broker contacted for discovery
    participant Coord as Coordinator
    participant DB as PostgreSQL
    participant Log as Offsets log
    App->>Client: Subscribe to orders
    App->>Client: Poll for records
    Note over App,Client: Startup may take multiple polls
    Client->>Lookup: FindCoordinator
    Lookup-->>Client: Return coordinator address
    Client->>Coord: JoinGroup
    Coord-->>Client: Return member ID and generation
    Client->>Coord: SyncGroup
    Coord-->>Client: Return partition assignment
    Client->>Coord: OffsetFetch
    Coord-->>Client: Return saved offsets
    Note over Client: Advance read position while collecting records
    Client-->>App: Return fetched records
    App->>DB: Insert order
    DB-->>App: Confirm database write
    App->>Client: Commit next offsets
    Client->>Coord: Send OffsetCommit
    Coord->>Log: Append offset records
    Log-->>Coord: Complete append
    Coord-->>Client: Return commit result
    Client-->>App: Return from commitSync
```
1. **Order loop** subscribes through **Classic client**, registering the topic it wants to consume.
2. **Order loop** calls `poll()`, which drives initial group setup as well as record collection. These operations may span multiple polls.
3. **Classic client** sends `FindCoordinator` to an available broker, which need not be the group coordinator. It then sends `JoinGroup` and `SyncGroup` to **Coordinator** and receives its partition assignment in the `SyncGroup` response.
4. **Classic client** requests saved offsets with `OffsetFetch`. This diagram shows the path where the saved offsets are usable.
5. **Classic client** advances its read position while collecting records, then returns them to **Order loop**. The separate record-fetch exchange with the data broker is not shown.
6. **Order loop** asks **PostgreSQL** to insert the order.
7. **PostgreSQL** confirms the database write so the application can mark that record complete.
8. **Order loop** passes the next offsets to **Classic client** and waits.
9. **Classic client** sends an `OffsetCommit` request to **Coordinator**, identifying the group and its member.
10. **Coordinator** appends records to **Offsets log**, Kafka’s internal store for group progress.
11. **Offsets log** completes the append so **Coordinator** can acknowledge the saved offsets.
12. **Coordinator** returns the commit result to **Classic client**.
13. **Classic client** returns from `commitSync()` on success. On failure it can retry within the timeout or throw; the diagram shows the success path.

### Construction and the First Poll

`KafkaConsumer` is the public API. With `group.protocol=classic`, it delegates to `ClassicKafkaConsumer`. Construction sets up client objects such as `ConsumerCoordinator` for group operations and `SubscriptionState` for subscriptions, partition assignments, and read positions. Construction does not load every partition’s committed offset. In this example, `subscribe()` records the desired subscription, and the first `poll()` drives the network work needed to join the group.

The client uses `FindCoordinator` to locate the coordinator. In the classic protocol, `JoinGroup` and `SyncGroup` establish membership and assignment. A *generation* identifies a round of group membership and assignment. Once the client has partitions but lacks their starting positions, it requests saved offsets with `OffsetFetch`. If the returned offset is usable, the client starts there. If there is no usable offset, `auto.offset.reset` determines what happens. The example’s `earliest` means the earliest retained offset, not necessarily zero.

Record fetching is a separate exchange. The consumer fetches from the brokers serving the assigned data partitions. When it collects records for `poll()` to return, it updates the positions stored in `SubscriptionState`. It does not wait for `OrderProjection.store()` to tell it whether those records finished. That separation lets the client manage reading while the application defines what counts as completed work.

### From the Map to the Coordinator

On the calling thread, `ClassicKafkaConsumer.commitSync()` hands the offset map to `ConsumerCoordinator.commitOffsetsSync()`. The coordinator builds an `OffsetCommit` request containing the group ID, the classic member ID and generation, and the offsets grouped by topic and partition. This request contains progress information, not the order payloads.

The client drives network I/O while waiting for the response. It can retry errors that permit retry, such as a coordinator moving, within the call’s time budget. A background heartbeat thread helps the classic client maintain its membership between calls, but it does not do your database work or remove the requirement to call `poll()` on time. The application still owns polling and synchronous commits on one thread.

On the broker, the group coordinator checks whether the membership information is acceptable. For the subscribed consumer in this example, a stale generation cannot simply keep committing as if it owned the partitions. The broker records accepted offsets in `__consumer_offsets`, a replicated internal topic. Offsets are stored by group, topic, and partition. The coordinator serves later offset fetches from its group state, which can be rebuilt from that internal log after coordinator ownership changes.

`__consumer_offsets` is compacted: Kafka can discard superseded records for the same key while retaining its latest value, subject to offset expiration. That fits the job of saving a resume point. It does not give you a permanent history of every position the group ever committed. Nor should you assume that a multi-partition commit behaves like a database transaction; results can differ by partition.

### See It Yourself

In a disposable Kafka cluster, use a topic and group for which offset `41` is available and is the next saved position. Run the consumer and set breakpoints after `projection.store(record)` and at `ConsumerCoordinator.commitOffsetsSync()`. At the first breakpoint you can query `order_projection` from another connection and see the row before the commit request is sent. At the second, inspect the map and verify that its entry reflects the next offset after the completed work.

From a Kafka distribution, run this command before and after letting the commit finish. Use the broker address reachable from your terminal.

```bash
bin/kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 \
  --describe \
  --group orders-projection
```

`CURRENT-OFFSET` is the group’s committed offset, not the in-process consumer position. If only offset `41` was returned and completed, a successful commit moves `CURRENT-OFFSET` to `42`. To observe the crash window, stop the process after the database write but before the offset commit, then restart it. The record can be delivered again without creating a second row. Keep debugger stops short when testing membership; a long stop can change the experiment by triggering reassignment.

**Key points**
- The initial polls drive assignment and position initialization; either can take more than one call. A commit saves progress later.
- The group coordinator stores offsets separately from the records being consumed.
- A successful `commitSync()` confirms saved offsets, not database effects.

## When the Consumer Falls Behind

Processing, not fetching, often determines how long this loop goes between polls. A slow PostgreSQL call holds the same thread that next needs to call `poll()`. Add synchronous commit latency and you can exceed `max.poll.interval.ms`, the maximum interval the group-managed consumer is allowed between polls. A heartbeat can show the process is still alive without proving that it is making progress. Kafka can reassign its work in a *rebalance*, a change to which members own which partitions.

```mermaid
flowchart TD
    A["Batch of up to 100 records"] --> B["Database writes slow down"]
    B --> C["Next poll misses its interval"]
    C --> D["Group reassigns the partition"]
    D --> E["Old member commit can fail"]
    D --> F["New member reads saved offset"]
    F --> G["Previously written orders may replay"]
```
1. **Batch of up to 100 records** is the application’s maximum work from one poll, not a promise about how fast it completes.
2. **Database writes slow down** and consume the time the loop had reserved for processing and committing.
3. **Next poll misses its interval** signals that the member is no longer polling as required.
4. **Group reassigns the partition** so a member that can poll can continue the group’s work.
5. **Old member commit can fail** because the old membership no longer authorizes that commit.
6. **New member reads saved offset** rather than the old member’s last position in memory.
7. **Previously written orders may replay** if database writes finished beyond that saved offset. The uniqueness constraint makes those replays safe here.

Choose the batch size from measured processing time, not from how many records fit in memory. For example, if you budget `200 ms` per record, a batch of `100` already consumes `20 s` before the commit. That is planning arithmetic, not a performance claim. Leave room for database connection acquisition, lock waits, commit latency, and runtime pauses. Limit database waits as well as Kafka waits. Reducing `max.poll.records` limits what each call returns to your loop; it does not set a bound on the client’s total fetched data.

```properties
enable.auto.commit=false
max.poll.records=100
max.poll.interval.ms=60000
```

These are Kafka client properties for the Java application. `60000` is an example budget, not a universal setting. Raising the interval can fit legitimately slow batches, but it also gives a stalled application more time before the group can recover from a polling stall. Measure batch processing duration and offset commit duration separately. If both increase together under load, merely polling larger batches can make the recovery problem worse.

More frequent commits reduce the amount of work you may replay, but more synchronous requests also mean more time waiting on the coordinator. Committing once per successful batch is a useful starting point. Consider `commitAsync()` only if synchronous commit time is a demonstrated cost and you can handle failures without sending stale progress. For instance, if an asynchronous commit of `42` fails and the group later successfully saves `50`, resubmitting `42` as a new request can move the saved offset backward. A delayed callback is not a reason to retry an old snapshot blindly.

A timeout does not tell you for certain that the broker failed to save the offsets. The broker might have received the request and stored the update before the response was lost. In this example the service stops on a commit failure. After restart it uses the coordinator’s saved state. If the update did not take effect, the database is ready for replay; if it did, every record covered by the update already has its database result.

If you later move database work to worker threads, keep calls to `KafkaConsumer` on the consumer thread. Workers report completions; the polling thread advances each partition’s completed prefix. Bound queued work so fetching cannot outrun processing indefinitely, and discard completion reports from a partition assignment you no longer own. Offsets alone cannot stop an old worker from finishing a database write after reassignment, so the side-effect design still matters. Unless you need that parallelism, the single-threaded loop is easier to verify.

**Key points**
- Fit processing and commit time inside the poll interval with room for slow calls.
- Batch commits trade fewer coordinator requests for a larger replay window.
- A commit timeout can leave the outcome unknown; replay-safe writes handle either result.

## What Offset Commits Are NOT

```mermaid
flowchart TD
    A["Commit offset 42"] --> B["Group resume point"]
    A --> C["Not record deletion"]
    A --> D["Not proof of a database write"]
    A --> E["Not an offset reset rule"]
```
1. **Commit offset 42** saves one group’s resume point for one partition.
2. **Group resume point** applies when a consumer for that group needs to initialize its position and the saved offset is usable.
3. **Not record deletion** means the underlying record remains subject to the topic’s own retention and cleanup rules.
4. **Not proof of a database write** means Kafka does not check PostgreSQL before accepting the offset.
5. **Not an offset reset rule** means the commit is stored progress, whereas a reset policy handles the absence of usable progress.

### Not an Acknowledgment That Deletes the Message

Some queue systems remove a message when a consumer acknowledges it. Kafka keeps records according to topic policies. Committing offset `42` does not delete offset `41` or tell Kafka that every application is done with it. A different group can start at `41` while the projection group starts at `42`, as long as that data is still retained. Conversely, retention can remove records that a slow group has not yet processed.

### Not an Exactly-Once Database Transaction

Kafka and PostgreSQL make separate decisions in this example. A crash can occur after the database commits and before the offset commits. Kafka can deliver the record again; the uniqueness constraint prevents a duplicate row. That is an idempotent database outcome, not a guarantee that the handler runs exactly once. Do not substitute “check first, then insert” for the constraint: concurrent attempts can both see no row before either inserts.

### Not a Way to Replay by Changing Reset Policy

Changing `auto.offset.reset` from `latest` to `earliest` does not move an existing, valid committed offset. The policy applies when the group lacks a usable starting offset. To replay retained data without moving production progress, use a separate group. If that replay is for inspection, also use a separate output or no writes at all. A new group ID isolates offsets, not the destination database.

**Key points**
- Kafka retention is independent of consumer group commits.
- Offset commits do not make external writes atomic with Kafka.
- `auto.offset.reset` does not override a valid committed offset.

## Putting It All Together

For `orders-projection`, the contract is straightforward: a committed offset must never pass an unfinished order in that partition. Use `poll()` to take bounded batches, write each order durably, and commit the safe next offsets. If the application cannot establish completion, stop instead of treating the consumer’s position as evidence of progress.

```mermaid
flowchart TD
    A["Poll a bounded batch"] -->|Nonempty| B["Write orders to PostgreSQL"]
    A -->|Empty| A
    B --> C{"All writes confirmed?"}
    C -->|Yes| D["Commit next offsets"]
    C -->|No| E["Close and resume from saved offsets"]
    D --> F{"Commit confirmed?"}
    F -->|Yes| A
    F -->|No| E
    E --> G["Replays leave existing rows unchanged"]
```
1. **Poll a bounded batch** limits the amount of work the application takes on before it must poll again. If no records are returned, the loop polls again without writing or committing.
2. **Write orders to PostgreSQL** gives each record a durable result protected by its event ID.
3. **All writes confirmed?** sends the loop to **Commit next offsets** only when every write in the batch returned successfully. Otherwise it sends the loop to **Close and resume from saved offsets** without claiming the batch completed.
4. **Commit next offsets** submits one resume point per partition with completed work.
5. **Commit confirmed?** returns to **Poll a bounded batch** on success. On failure it sends the loop to **Close and resume from saved offsets** rather than guessing what the broker saved.
6. **Close and resume from saved offsets** starts with a fresh consumer that reads the group’s current saved progress.
7. **Replays leave existing rows unchanged** because an already stored event ID cannot create a second row.

Verify the crash boundaries before tuning throughput. First, interrupt a test consumer before the first database write and check that the order is processed after restart. Next, interrupt it after the write but before the offset commit and check that replay leaves one row. Finally, interrupt it after a successful offset commit and check that the replacement resumes at the saved next offset. Use a disposable group and database, and inspect both the group offset and the table: either one alone can look correct while the application has lost an order.

Once those checks pass, measure how much work your group can replay without trouble. If replaying a full batch is expensive, shorten the batch or commit completed prefixes more frequently. If commit latency dominates and replay is cheap, larger batches may be worthwhile within the poll budget. The invariant stays the same: save only progress you can afford never to see again.

**Key points**
- Treat each committed offset as permission to skip everything before it in that partition.
- Verify the crash windows using both Kafka offsets and database rows.
- Tune batch size for processing time, commit cost, and acceptable replay.
