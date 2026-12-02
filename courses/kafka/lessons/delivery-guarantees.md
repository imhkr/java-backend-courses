# Delivery Guarantees

At 09:14, a Java consumer reads a `capture-42` event and adds 4,200 cents to an invoice's paid total in PostgreSQL. It then crashes before recording its Kafka progress. The replacement consumer reads the same event and adds another 4,200 cents. The incident report says “Kafka delivered a duplicate.” The customer sees an invoice paid twice.

The first fix moves the progress update ahead of the database write. The next crash lands between those two steps. This time the replacement consumer skips `capture-42`, even though the invoice never changed. The same design now loses work instead of repeating it.

The second fix puts an event receipt and the invoice update in one database transaction, a unit of work that commits or rolls back as a whole. When the replacement consumer reads `capture-42`, it finds the receipt and leaves the invoice alone. It can then safely record its Kafka progress.

Another team reads the same events but only writes new records to Kafka. They can put their output and their input progress in one Kafka transaction. Both teams want one observable result per event, but the right design depends on where that result lives.

**A delivery guarantee specifies whether a message-driven operation can be lost, repeated, or applied exactly once at a named boundary under stated failure conditions.**

## Start With the Effect

A Kafka partition is an ordered log within a topic. An offset identifies a position in that partition. A consumer group is a named set of consumers that divides the partitions among its members. For each partition, the group can commit a resume position: after handling a record at offset 17, the consumer commits 18, the next offset to read. That commit says where to resume. It does not say whether an invoice changed.

Before choosing a guarantee, name the effect you care about. “The handler ran” is not the same effect as “the paid total increased.” A handler can run twice and produce one database change. It can also run once, catch an error, and produce no change. Count the result at the boundary that matters to the business.

```mermaid
flowchart TD
    A["Read offset 17"] --> B["Commit 18 first"]
    A --> C["Apply effect first"]
    A --> D["Use one transaction"]
    B --> E["Crash can lose effect"]
    C --> F["Crash can repeat effect"]
    D --> G["Commit or roll back together"]
```
1. **Read offset 17** gives the consumer a record to handle. The group's committed position has not yet moved.
2. **Commit 18 first** tells a replacement consumer to resume after 17. If the process dies before applying the effect, **Crash can lose effect** is the outcome. This is *at most once* processing: zero or one application, assuming the producer did not create separate copies of the event.
3. **Apply effect first** leaves 17 eligible for reprocessing until the progress commit succeeds. If the process dies after the effect, **Crash can repeat effect** is the outcome. This is *at least once* processing, assuming the source record remains available and processing eventually succeeds.
4. **Use one transaction** is possible when the effect and progress can join the same atomic operation. **Commit or roll back together** closes the gap between those two writes. Kafka can do this when both writes belong to the same Kafka cluster.

When Kafka and PostgreSQL are separate boundaries, you can leave Kafka delivery at least once and make the PostgreSQL operation *idempotent*: repeating the same event has no further effect. The database does not need to participate in Kafka's progress commit. It needs to recognize an event that it already applied.

The identity used for that check matters. A topic, partition, and offset identify one stored record. They do not identify a business event that a publisher accidentally sends twice at different offsets. In this lesson, `capture-42` identifies one immutable capture event. Its publisher must reuse that ID when it retries the same event and must not reuse it for a different capture.

**Key points**
- Name the effect and its boundary before claiming a guarantee.
- Committing offset 18 means resume at 18, not that the effect at 17 succeeded.
- Use a stable business event ID when separate Kafka records can represent the same event.

## Make the Invoice Update Safe to Repeat

The example processes Kafka records whose key is an invoice ID and whose value is `eventId,amountCents`. The text format keeps the example focused on delivery. Invoice 42 starts with a paid total of zero. The consumer uses the Apache Kafka Java client and a JDBC `DataSource`, a factory for database connections. Its Kafka consumer must have automatic offset commits disabled so the code decides when to record progress.

```sql
CREATE TABLE invoices (
    invoice_id bigint PRIMARY KEY,
    paid_cents bigint NOT NULL CHECK (paid_cents >= 0)
);

CREATE TABLE applied_capture (
    event_id text PRIMARY KEY
);

INSERT INTO invoices (invoice_id, paid_cents) VALUES (42, 0);
```

### The Wrong Way: Move the Commit Earlier

The following handler commits first to avoid repeating the database update after an ordinary consumer restart. It instead creates a window in which the capture can disappear from normal consumption. Even a transient database error after `commitSync` is enough; the process does not have to crash.

```java
package com.example.delivery;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.Map;
import javax.sql.DataSource;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.TopicPartition;

public final class CommitFirstCaptureHandler {
    private final DataSource dataSource;

    public CommitFirstCaptureHandler(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public void handle(
            KafkaConsumer<String, String> consumer,
            ConsumerRecord<String, String> record) throws SQLException {
        long invoiceId = Long.parseLong(record.key());
        long amountCents = CaptureEvent.from(record).amountCents();
        var partition = new TopicPartition(record.topic(), record.partition());

        consumer.commitSync(Map.of(partition,
                new OffsetAndMetadata(record.offset() + 1))); // The effect can still fail.

        try (Connection connection = dataSource.getConnection();
             PreparedStatement update = connection.prepareStatement(
                     "UPDATE invoices SET paid_cents = paid_cents + ? WHERE invoice_id = ?")) {
            connection.setAutoCommit(true);
            update.setLong(1, amountCents);
            update.setLong(2, invoiceId);
            if (update.executeUpdate() != 1) {
                throw new SQLException("Invoice does not exist: " + invoiceId);
            }
        }
    }
}
```

### The Right Way: Commit the Receipt With the Effect

A *receipt* is a durable row that records which event the database has applied. A primary key lets PostgreSQL enforce one receipt per event ID, even if two consumers are trying to apply the same event. Neither consumer needs to read first to decide whether it is safe to write.

```mermaid
flowchart TD
    A["Begin database transaction"] --> B["Insert event receipt"]
    B -->|"New event"| C["Update invoice"]
    B -->|"Existing receipt"| D["Skip invoice update"]
    C --> E["Commit database transaction"]
    D --> E
    C -->|"Update fails"| F["Roll back database transaction"]
    E --> G["Commit next Kafka offset"]
```
1. **Begin database transaction** puts the receipt and any invoice update in the same unit of work.
2. **Insert event receipt** asks PostgreSQL to insert the event ID if no row already owns that key.
3. On **New event**, **Update invoice** adds the capture amount. If the **Update fails**, **Roll back database transaction** removes the uncommitted receipt as well, so a retry can still apply the capture.
4. On **Existing receipt**, **Skip invoice update** leaves the invoice alone. Under this design a committed receipt means the update already committed with it.
5. **Commit database transaction** finishes either successful path. Only then does **Commit next Kafka offset** tell the group it can resume after the record.

```java
package com.example.delivery;

import org.apache.kafka.clients.consumer.ConsumerRecord;

public record CaptureEvent(String eventId, long invoiceId, long amountCents) {
    public CaptureEvent {
        if (eventId.isBlank() || invoiceId <= 0 || amountCents <= 0) {
            throw new IllegalArgumentException("Invalid capture event");
        }
    }

    public static CaptureEvent from(ConsumerRecord<String, String> record) {
        String[] fields = record.value().split(",", -1);
        if (fields.length != 2) {
            throw new IllegalArgumentException("Expected eventId,amountCents");
        }
        return new CaptureEvent(
                fields[0], Long.parseLong(record.key()), Long.parseLong(fields[1]));
    }
}
```

```java
package com.example.delivery;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.util.Map;
import javax.sql.DataSource;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.TopicPartition;

public final class ReceiptCaptureHandler {
    private final DataSource dataSource;

    public ReceiptCaptureHandler(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public void handle(
            KafkaConsumer<String, String> consumer,
            ConsumerRecord<String, String> record) throws SQLException {
        CaptureEvent event = CaptureEvent.from(record);
        applyInPostgres(event);

        var partition = new TopicPartition(record.topic(), record.partition());
        consumer.commitSync(Map.of(partition,
                new OffsetAndMetadata(record.offset() + 1)));
    }

    private void applyInPostgres(CaptureEvent event) throws SQLException {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                if (insertReceipt(connection, event.eventId())) {
                    updateInvoice(connection, event);
                }
                connection.commit(); // The receipt and paid total become durable together.
            } catch (SQLException | RuntimeException failure) {
                try {
                    connection.rollback();
                } catch (SQLException rollbackFailure) {
                    failure.addSuppressed(rollbackFailure);
                }
                throw failure;
            }
        }
    }

    private boolean insertReceipt(Connection connection, String eventId) throws SQLException {
        try (PreparedStatement insert = connection.prepareStatement("""
                INSERT INTO applied_capture (event_id) VALUES (?)
                ON CONFLICT (event_id) DO NOTHING
                """)) {
            insert.setString(1, eventId);
            return insert.executeUpdate() == 1;
        }
    }

    private void updateInvoice(Connection connection, CaptureEvent event) throws SQLException {
        try (PreparedStatement update = connection.prepareStatement("""
                UPDATE invoices SET paid_cents = paid_cents + ? WHERE invoice_id = ?
                """)) {
            update.setLong(1, event.amountCents());
            update.setLong(2, event.invoiceId());
            if (update.executeUpdate() != 1) {
                throw new SQLException("Invoice does not exist: " + event.invoiceId());
            }
        }
    }
}
```

`DataSource` is `javax.sql.DataSource` because JDBC is part of Java SE, not Jakarta EE. Run the handler on the consumer's polling thread and process records in order within each partition. If handling throws, do not catch the error and carry on to later records in that partition. `poll()` has already advanced the in-memory position, and committing a later offset would skip the failed record on restart. A minimal worker closes its consumer and lets its supervisor restart it from committed positions. That is a safe starting point for failure handling, not a complete retry policy.

**Key points**
- The receipt and invoice update must commit in the same database transaction.
- Use a database uniqueness constraint, not a read-before-write check, to choose the winning attempt.
- Commit the next offset only after the database transaction succeeds.
- Never commit past an unresolved failure in the same partition.

## Under the Hood

### PostgreSQL: Two Commits With a Safe Gap

When the Java client polls, it can return records already fetched into client-side buffers. The consumer's current position advances as it hands records to the application; the group's durable resume position does not. In this example the polling thread calls `ReceiptCaptureHandler.handle` and waits for JDBC before asking Kafka to commit anything.

`Connection.setAutoCommit(false)` tells the JDBC driver to keep the SQL statements in one database transaction instead of committing each separately. PostgreSQL uses the unique index behind the receipt's primary key to arbitrate competing inserts. At the usual `READ COMMITTED` isolation level, an insert can wait for a conflicting uncommitted insert. If the other attempt commits, `ON CONFLICT DO NOTHING` returns an update count of zero. If the other attempt rolls back, the waiting attempt can insert and apply the capture. That wait is necessary: two workers must not independently decide they both own the event.

After `Connection.commit()` succeeds, `KafkaConsumer.commitSync` sends an offset commit to the group's coordinator, the broker responsible for the consumer group's progress. Committed offsets are stored in Kafka's internal `__consumer_offsets` topic. The coordinator can reject a stale member's commit after a *rebalance*, a change in the assignment of partitions to group members. PostgreSQL does not undo its commit when Kafka rejects that request. The new owner may read the record again, and the receipt makes that safe.

A lost response is not evidence that the server rolled back. PostgreSQL can commit and lose the connection before the client receives confirmation. Kafka can accept an offset commit whose response never reaches the consumer. In either case, the worker stops rather than guessing. On restart it either resumes after the record or sees it again and consults the database.

### Kafka: Put Output and Progress in the Same Transaction

For a pipeline with no external effect, the producer can stage output and consumer offsets in one Kafka transaction. The following class reads a capture record and writes a normalized copy to `capture-audit`. Its caller supplies a group-managed consumer and a producer configured with a `transactional.id`. That ID identifies a logical producer across restarts; concurrently active producers must not share it. The caller invokes `initialize()` once before handling records, disables consumer auto-commit, and closes both clients on failure rather than continuing with the same batch.

```java
package com.example.delivery;

import java.util.Map;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.TopicPartition;

public final class TransactionalCaptureAudit {
    private final KafkaProducer<String, String> producer;

    public TransactionalCaptureAudit(KafkaProducer<String, String> producer) {
        this.producer = producer;
    }

    public void initialize() {
        producer.initTransactions();
    }

    public void handle(
            KafkaConsumer<String, String> consumer,
            ConsumerRecord<String, String> record) {
        CaptureEvent event = CaptureEvent.from(record);
        var partition = new TopicPartition(record.topic(), record.partition());

        producer.beginTransaction();
        producer.send(new ProducerRecord<>("capture-audit", record.key(),
                event.eventId() + "," + event.amountCents()));
        producer.sendOffsetsToTransaction(
                Map.of(partition, new OffsetAndMetadata(record.offset() + 1)),
                consumer.groupMetadata()); // Stage progress in the output transaction.
        producer.commitTransaction();
    }
}
```

```mermaid
sequenceDiagram
    participant W as Worker
    participant P as Producer
    participant T as Txn coordinator
    participant O as Output leader
    participant G as Group coordinator
    W->>P: initTransactions
    P->>T: InitProducerId
    T-->>P: Producer ID and epoch
    W->>P: beginTransaction
    W->>P: send (enqueue output)
    par Background output send
        P->>O: Produce transactional batch
    and Offset staging
        W->>P: sendOffsetsToTransaction
        P->>G: TxnOffsetCommit
    end
    W->>P: commitTransaction
    P->>T: EndTxn
    T->>O: Write commit marker
    T->>G: Write commit marker
```
1. **Worker** calls `initTransactions` on **Producer** during initialization. **Producer** sends `InitProducerId` to **Txn coordinator**, the broker managing this transaction identity.
2. **Txn coordinator** returns a *producer ID*, Kafka's identifier for the producer, and an *epoch*, a generation number that lets Kafka reject a superseded producer. This rejection is called *fencing*. Initialization also resolves unfinished transaction work from a previous instance of the same identity before the new instance proceeds.
3. **Worker** calls `beginTransaction` and `send`. The first changes producer state locally. The second queues data by partition in the producer's `RecordAccumulator`. The producer's `Sender` thread drains batches and sends a transactional produce request to **Output leader**, which appends the batch. The worker need not wait for that request or append before calling `sendOffsetsToTransaction`.
4. **Worker** calls `sendOffsetsToTransaction`. **Producer** sends `TxnOffsetCommit` to **Group coordinator**, where the next offset is staged in `__consumer_offsets`. It is not an ordinary, immediately effective offset commit. The consumer group metadata allows the broker to check which group member is making the request.
5. **Worker** calls `commitTransaction`. **Producer** flushes outstanding sends and sends `EndTxn` to **Txn coordinator**. The coordinator persists the commit decision in the internal `__transaction_state` topic.
6. **Txn coordinator** drives completion by writing a commit marker to **Output leader** and to the offsets partition on **Group coordinator**. A marker is a control record recording the transaction outcome. The output becomes eligible for committed reads, and the staged offset becomes effective as completion is applied. The arrows show the two destinations, not a required order of marker arrival.

If the transaction aborts instead, the output can still occupy space in its log, but readers configured with `isolation.level=read_committed` do not receive those records. The group's staged progress does not take effect. On restart, the worker can read the input again and produce a fresh result in a new transaction. A `read_uncommitted` reader can see records from transactions that will later abort.

The broker also tracks the *last stable offset*: a boundary that prevents a committed reader from moving past an unresolved transaction in a partition. A slow or abandoned transaction can therefore delay later records in that partition, even if those later records belong to other producers. This is one reason to keep transaction batches bounded.

### See It Yourself

Put a breakpoint on `consumer.commitSync` in `ReceiptCaptureHandler`. Process a test record with key `42` and value `capture-42,4200`. Once the breakpoint is hit, the database commit has returned. Inspect the database before letting the consumer commit, then terminate the worker and restart it with the same group ID. Use a dedicated test group with `auto.offset.reset=earliest` and no existing committed offset for that partition, or establish a valid committed offset at or before the test record before starting. On restart with the same group, the worker reads the test record again. The same queries should still show a paid total of 4,200 and one receipt for `capture-42`.

```sql
SELECT paid_cents FROM invoices WHERE invoice_id = 42;
SELECT count(*) FROM applied_capture WHERE event_id = 'capture-42';
```

To watch the Kafka-only case in a test cluster, put a breakpoint on `producer.commitTransaction()` and let the broker receive the send before inspecting the topic. Pause only briefly enough to stay within the transaction timeout. Run these readers in separate terminals against a fresh `capture-audit` topic. The uncommitted reader can show the new record while the committed reader still waits; let the transaction finish to see the latter receive it.

```bash
bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic capture-audit --from-beginning \
  --consumer-property isolation.level=read_uncommitted

bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic capture-audit --from-beginning \
  --consumer-property isolation.level=read_committed
```

**Key points**
- Consumer position, committed group offset, and business effect are separate state.
- PostgreSQL uniqueness resolves concurrent attempts before the invoice can be changed twice.
- Kafka transactions stage output and offsets, then resolve them through a coordinator and log markers.
- Committed readers can wait behind an open transaction even when later records already exist.

## Design for Load and Failure

A design that passes one crash test can still fall behind under steady traffic. The receipt handler makes a database round trip to claim the event, another for the invoice, a database commit, and a Kafka offset commit. The example pays that cost for each record because the failure boundaries are easy to see. For a higher-volume worker, a bounded batch can share commits, but each partition's committed offset must cover only a contiguous run of successful work. If offsets 17 and 19 succeed while 18 is unresolved, committing 20 is wrong.

```mermaid
flowchart TD
    A["Worker falls behind"] --> B["Check processing time"]
    B -->|"Database waits grow"| C["Find contended rows"]
    B -->|"Poll gap grows"| D["Shrink work per poll"]
    B -->|"Output visibility stalls"| E["Check open transactions"]
    C --> F["Measure lag and oldest event age"]
    D --> F
    E --> F
```
1. **Worker falls behind** means its durable progress trails the relevant log boundary. A sustained increase in that gap can indicate that records are arriving faster than the worker is making progress. **Check processing time** splits the delay into database work, time between polls, and time waiting for committed output.
2. If **Database waits grow**, **Find contended rows**. Separate invoice IDs can proceed independently, but updates for invoice 42 need the same row lock. More consumers cannot make that row accept concurrent updates.
3. If the **Poll gap grows**, **Shrink work per poll** so the worker can return to polling before exceeding its allowed interval. This reduces the chance of losing its partition assignment while work is still in flight.
4. If **Output visibility stalls**, **Check open transactions**. A committed reader can be waiting on an unresolved transaction rather than a slow Java handler.
5. After each investigation, **Measure lag and oldest event age**. Lag is the offset distance to a chosen log boundary. Event age is elapsed time since an unhandled event was produced, assuming its timestamp represents that moment. Both help distinguish a caught-up worker from one that merely got faster.

For a Spring Boot application that constructs these raw Kafka clients with the configured Kafka properties, the following `application.yml` gives the consumer an explicit starting point. Set `read_committed` when upstream writers use Kafka transactions and aborted records must not reach the handler. The numbers are example settings, not sizing recommendations. `max.poll.records` bounds the records returned by one poll, not the amount of data fetched from brokers. `max.poll.interval.ms` bounds the allowed interval between polls for group-managed processing.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    consumer:
      group-id: invoice-capture
      enable-auto-commit: false
      isolation-level: read_committed
      properties:
        "[max.poll.records]": 25
        "[max.poll.interval.ms]": 60000
```

Measure the whole processing time of a poll under load, including lock waits and offset commits. If an overloaded database pushes the worker past the poll interval, a replacement can start on the same partition while the original worker is still finishing SQL. The uniqueness constraint protects the effect, but the extra attempts consume database connections and can worsen the overload. Change the amount of work admitted per poll and bound database waits before treating a longer poll interval as the fix.

For the Kafka transaction path, start a transaction after polling, do only the work needed to produce its output, and finish it promptly. Do not hold it open while waiting on a remote HTTP service. If a transactional operation throws, distinguish a recoverable abort from a fatal condition such as fencing before deciding how to proceed. The example takes the conservative path: stop the worker and reinitialize the same logical producer on restart rather than assuming that a failed `commitTransaction()` call means nothing committed.

Receipt storage grows with the number of distinct event IDs. Keep receipts for as long as those events can be replayed, including deliberate replays from archives or offset resets. Deleting a receipt while its event can still return turns an old duplicate into a fresh invoice update. A point-in-time database restore creates a related risk: if Kafka group offsets are ahead of the restored database, resetting them to a recovery point and replaying is part of restoring the service, not an optional cleanup.

**Key points**
- Batch only across work you can safely acknowledge; never jump over a failed offset.
- Size polls for the time work takes under contention, not just on an idle machine.
- Keep Kafka transactions short so committed readers do not stall behind them.
- Align receipt retention and database recovery with the oldest event you may replay.

## What Delivery Guarantees Are NOT

```mermaid
flowchart TD
    A["Name the protected effect"] --> B["Producer resend"]
    A --> C["Database update"]
    A --> D["Cross-partition order"]
    B --> E["Producer idempotence"]
    C --> F["Receipt in database transaction"]
    D --> G["Separate ordering design"]
```
1. **Name the protected effect** before deciding which mechanism is relevant.
2. For a **Producer resend**, **Producer idempotence** addresses the producer retrying the same send after an uncertain response.
3. For a **Database update**, **Receipt in database transaction** prevents the same business event from applying the change twice.
4. For **Cross-partition order**, **Separate ordering design** is needed. Choosing a delivery guarantee does not tell independent partitions how to coordinate their order.

### Not a Promise That Your Handler Runs Once

Kafka producer idempotence deduplicates producer retries at the broker using producer identity and sequence numbers. It does not equate two separate application calls to `send` just because both payloads contain `capture-42`. On the consumer side, an aborted Kafka transaction can cause the same Java handler to run again. What the Kafka-only pattern protects is the committed Kafka result of processing a stored input record, not the number of invocations of the Java method and not uniqueness across separate input records.

### Not a Transaction Across Kafka and PostgreSQL

Calling `producer.beginTransaction()` does not enlist a JDBC connection. If PostgreSQL commits and the Kafka transaction aborts, the database write remains. If Kafka commits first and PostgreSQL fails, a committed output record can describe an effect that never happened. Use the receipt for the database effect. If changing the invoice must also cause an event to be published, consider a *transactional outbox*: an outgoing event row written in the same database transaction as the invoice, then published by a separate process. The relay still needs a strategy for publication retries.

### Not an Ordering Contract

Two effects can each happen once and still happen in the wrong order. For example, the same invoice can receive a capture and a reversal. Using the invoice ID as a key helps route its events to the same partition, where the log supplies an order. It does not repair a reversal published before its capture or a worker that processes records from that partition out of order. If the business cares about causal order, define the expected sequence or state transition and check it where the effect is applied.

**Key points**
- Producer retry deduplication does not deduplicate separate business sends.
- A Kafka transaction cannot roll back PostgreSQL or a remote service call.
- Applying a result once and applying results in the right order are separate requirements.

## Putting It All Together

Write the guarantee as something an on-call engineer could verify. For the invoice consumer: “For each immutable capture event ID, PostgreSQL increments the invoice paid total once if processing succeeds. Kafka may redeliver the record. A committed receipt and the matching invoice change either both exist or neither exists.” Add the assumptions: the publisher preserves event IDs, the source remains available until handled, receipts survive the replay window, and failed work is eventually retried or repaired.

For the audit pipeline: “For each successfully processed input record, the worker commits the audit output and the group's input progress in one transaction on the same Kafka cluster. Downstream consumers read with `read_committed`.” This statement does not promise one audit row per business event ID if the same ID appears in two distinct input records.

```mermaid
flowchart TD
    A["List required effects"] -->|"Kafka output only"| B["Use Kafka transaction"]
    A -->|"PostgreSQL update"| C["Use database receipt"]
    A -->|"Database and outgoing event"| D["Consider database outbox"]
    B --> E["Test crash and restart"]
    C --> E
    D --> E
    E --> F["Verify durable results"]
```
1. **List required effects** names everything that must remain true after a crash, not just the action that starts the work.
2. For **Kafka output only**, **Use Kafka transaction** if the output and progress are on the same cluster and must succeed together.
3. For a **PostgreSQL update**, **Use database receipt** to make redelivery safe without trying to join the database to a Kafka offset commit.
4. For **Database and outgoing event**, **Consider database outbox** to make the event's publication intent durable with the database update. Verify the relay separately.
5. On every path, **Test crash and restart** at the boundary between the writes, or while the single transaction is unresolved. Reuse the group and logical producer identities that a real restart would use.
6. **Verify durable results** by checking invoice totals, receipt counts, committed output, and group progress. A handler log line does not establish any of those outcomes.

Start with three failure tests. Kill the database worker before its commit and verify that neither the receipt nor the update survives. Kill it after the database commit but before the offset commit and verify that replay does not change the total. For the audit test, ensure the input group will resume at or before the test record if no transactional offset commits—for example, use a fresh group with `auto.offset.reset=earliest` on a dedicated input topic. Stop the worker after output is appended but before the Kafka transaction is committed. Restart with the same group and logical producer identity, then verify that a committed reader gets only the successful attempt. Add a duplicate at a different source offset to check that the database receipt protects business identity, not just Kafka position.

Use the simplest mechanism that protects the required result. For a disposable sampling pipeline, missing an occasional sample may be acceptable. For an invoice, a skipped or repeated capture is a financial data error. For a Kafka-only transform, a Kafka transaction can protect both output and progress without adding a second datastore. The decision follows from what must still be true after the worker dies.

**Key points**
- State the guarantee in terms of observable results and explicit failure assumptions.
- Match the atomic boundary to the systems that own the effect and progress.
- Test both lost work and repeated work; verify state after restart, not just logs.
