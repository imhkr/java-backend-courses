# Idempotent Producers and Transactions

An order service publishes `OrderAccepted` for order `ord-42`. Kafka stores the record, but the acknowledgment never reaches the service. The producer sees a timeout, not a verdict. If it retries the send, can the same record end up in the log twice?

Downstream, a worker reads `OrderAccepted` and publishes `InvoiceRequested`. It then records its progress by committing an offset, the position from which its consumer group should resume. If the worker crashes after publishing but before committing, its replacement reads `OrderAccepted` again and publishes another invoice request.

Those failures look alike in a billing dashboard, but they start at different boundaries. In the first, one producer retries one send. In the second, a worker runs its business logic again. A broker that can recognize a retry of the first send cannot infer that two separate invoice requests represent one business decision.

The fix comes in two layers. Enable producer idempotence, which lets Kafka recognize a repeated write from the same producer session. Then, where a worker reads from Kafka and writes back to Kafka, use a transaction to make its output and its input progress share one commit decision.

**An idempotent Kafka producer prevents duplicate appends from its own send retries, while a Kafka transaction makes participating Kafka writes and consumer offset updates commit or abort as one unit.**

## Two Failures, Two Boundaries

A topic is a named stream of records. A partition is one ordered log within a topic, and an offset is a position in that log. A consumer group is a named set of consumers that divide the work of reading partitions. A committed group offset is the **next** position to read after a restart or a change in partition ownership.

Start with the question you need to answer: *Which operation was repeated?* An internal producer retry resends a batch, a group of records assembled for one partition. A second call to `send` creates a new write, even when its key and value match the first. Kafka keys help route records to partitions; they are not uniqueness constraints.

```mermaid
flowchart TD
    A["Repeated operation"] --> B["Producer retries a batch"]
    A --> C["Application calls send again"]
    A --> D["Worker reprocesses an input"]
    B --> E["Producer idempotence"]
    C --> F["Business event identity"]
    D --> G["Kafka transaction with offsets"]
```
1. **Repeated operation** asks what actually ran twice. The answer determines where you can prevent a duplicate.
2. **Producer retries a batch** refers to an internal retry of the same sequenced batch. **Producer idempotence** lets the partition leader acknowledge a recognized retry without appending the batch again.
3. **Application calls send again** creates a distinct write. **Business event identity** is a stable identifier, such as `evt-42`, that lets your application recognize that both writes represent the same event.
4. **Worker reprocesses an input** means a consumer runs the transformation again because its earlier progress did not commit. A **Kafka transaction with offsets** ties the first attempt’s output to that progress, so a failed attempt does not leave visible output for consumers that read only committed transactions.

You do not need a transaction just to publish one event reliably. An idempotent producer suffices if the only duplicate you are trying to prevent is a retry of its own send. A transaction is worth the extra coordination when several Kafka writes must share one outcome, or when Kafka output and Kafka input progress must agree after a crash.

The invoice example has a narrow contract: for each input record this worker successfully processes, publish one invoice request and advance the group offset. If two copies of `OrderAccepted` are already stored at different offsets, that is two inputs. A successful transaction for each can still produce two invoice requests.

**Key points**
- Producer idempotence deduplicates retries of a write, not matching keys or payloads.
- Commit the next offset, not the offset of the last record you processed.
- Use transactions when Kafka output and Kafka progress must share an outcome.

## Write the Producer and the Worker

Use the Apache Kafka 4.4 Java client, `org.apache.kafka:kafka-clients`, for these examples. The direct client API makes the transaction boundary explicit. The examples assume a reachable broker at `localhost:9092` and provisioned `orders.accepted` and `invoices.requested` topics. Give both topics an appropriate replication configuration in production.

### Publish a Single Event

Idempotence requires `acks=all`, positive retries, and at most five in-flight requests per connection. An in-flight request has been sent but has not finished. With `acks=all`, the partition leader waits for the current in-sync replicas to acknowledge the write. In-sync replicas are replicas that have kept up sufficiently to participate in that acknowledgment. Idempotence is enabled by default when there are no conflicting settings; enabling it explicitly makes incompatible settings fail instead of quietly disabling it.

```mermaid
flowchart LR
    A["Order publisher"] --> B["orders.accepted"]
    B --> C["Invoice worker"]
    C --> D["invoices.requested"]
    C --> E["invoice-worker group offset"]
    D --> F["One Kafka commit decision"]
    E --> F
```
1. **Order publisher** writes an order event to **orders.accepted** using an idempotent producer. This individual publish does not need a transaction.
2. **Invoice worker** polls **orders.accepted**, transforms the input, and stages the result in **invoices.requested**.
3. **Invoice worker** also stages the next **invoice-worker group offset** so a replacement worker can resume at the right position.
4. Both **invoices.requested** and the **invoice-worker group offset** participate in **One Kafka commit decision**. The input publish itself is outside the worker’s transaction.

```java
package com.example.reliability;

import java.util.Properties;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.serialization.StringSerializer;

public final class OrderPublisher {
    public static void main(String[] args) throws Exception {
        var config = new Properties();
        config.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092");
        config.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);
        config.put(ProducerConfig.ACKS_CONFIG, "all");

        try (var producer = new KafkaProducer<String, String>(config)) {
            RecordMetadata metadata = producer.send(new ProducerRecord<>(
                    "orders.accepted", "ord-42", "evt-42")).get();
            System.out.printf("%s-%d offset %d%n",
                    metadata.topic(), metadata.partition(), metadata.offset());
        }
    }
}
```

`send` queues an asynchronous write and returns a `Future`; `get` waits for its result. Waiting makes sense for a one-record command-line example. On a busy publishing path, waiting after every send sacrifices batching and adds a broker round trip to every caller’s work. Starting the command twice also publishes twice: each execution calls `send` anew.

### Commit Output and Input Progress Together

A transactional ID names a logical producer across sessions. Give each live worker its own ID, but reuse that ID when a replacement takes over the same worker slot. This lets Kafka fence the old producer: it invalidates the old producer’s right to continue writing under that identity. The transactional ID is not the consumer group ID; several workers can share a group, but they must not share a transactional ID concurrently.

This bounded worker processes one poll and exits. If a Kafka operation fails, it stops rather than continuing with a consumer whose local position may already have advanced. The input value in this toy example is the event ID; the output carries it forward so a later billing service can identify the same event.

```java
package com.example.reliability;

import java.time.Duration;
import java.util.HashMap;
import java.util.Properties;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

public final class InvoiceWorker {
    public static void main(String[] args) {
        if (args.length != 1 || args[0].isBlank()) {
            throw new IllegalArgumentException("Supply a stable worker slot");
        }

        var producerConfig = new Properties();
        producerConfig.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092");
        producerConfig.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        producerConfig.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        producerConfig.put(ProducerConfig.TRANSACTIONAL_ID_CONFIG, "invoice-worker-" + args[0]);

        var consumerConfig = new Properties();
        consumerConfig.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092");
        consumerConfig.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
        consumerConfig.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
        consumerConfig.put(ConsumerConfig.GROUP_ID_CONFIG, "invoice-worker");
        consumerConfig.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);
        consumerConfig.put(ConsumerConfig.ISOLATION_LEVEL_CONFIG, "read_committed");
        consumerConfig.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, 50);

        try (var producer = new KafkaProducer<String, String>(producerConfig);
             var consumer = new KafkaConsumer<String, String>(consumerConfig)) {
            producer.initTransactions();
            consumer.subscribe(java.util.List.of("orders.accepted"));

            var records = consumer.poll(Duration.ofSeconds(5));
            if (records.isEmpty()) {
                return;
            }

            var offsets = new HashMap<TopicPartition, OffsetAndMetadata>();
            producer.beginTransaction();

            for (var record : records) {
                producer.send(new ProducerRecord<>("invoices.requested",
                        record.key(), "InvoiceRequested:" + record.value()));
                var partition = new TopicPartition(record.topic(), record.partition());
                offsets.put(partition, new OffsetAndMetadata(record.offset() + 1));
            }

            producer.sendOffsetsToTransaction(offsets, consumer.groupMetadata()); // Stage progress.
            producer.commitTransaction();
        }
    }
}
```

Transactional producers require idempotence, which is on by default. If `transactional.id` is set alongside a setting that conflicts with idempotence, the producer fails configuration validation and is not created. `enable.auto.commit=false` prevents the consumer from recording progress independently. `read_committed` tells the worker not to process input from an aborted or still-open transaction. Set the same isolation level on consumers of `invoices.requested` if they must honor the worker’s transaction outcome.

`commitTransaction()` flushes outstanding sends and reports irrecoverable send failures for the transaction. This is why the worker can queue the output without calling `get()` for each record. It saves the next offset for each partition, not one offset for the entire poll. For this example, add `consumerConfig.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");` before constructing the consumer. This lets a fresh group read retained input, including after a failed first attempt that left no committed offset. If the single poll returns empty, the worker exits; rerun it rather than assuming there was no input.

**Key points**
- Enable idempotence explicitly for an ordinary publisher.
- Use a transactional ID unique to a live worker and stable across replacement.
- Disable consumer auto-commit and stage offsets with `consumer.groupMetadata()`.
- Read transactional input and output with `read_committed` when aborted writes must stay hidden.

## Under the Hood

### From `send` to a Partition Append

`KafkaProducer.send` obtains topic metadata, serializes the key and value, and hands the record to `RecordAccumulator`. If built-in routing has not already selected a partition, as with an unkeyed record using the default partitioner, the accumulator selects it during append. The accumulator holds batches by topic and partition. The application thread does this work; it can wait for metadata or buffer space, but it does not normally wait for the append. A background `Sender` drains batches and sends requests to partition leaders. This separation lets several calls to `send` share the cost of a single request.

The idempotent producer writes a producer ID, producer epoch, and base sequence number into a batch. A producer ID identifies the producer to Kafka. An epoch is a version of that identity; an older epoch can be rejected after a newer one takes over. Sequence numbers advance independently per partition. The broker tracks recent batch information for each producer on that partition, not a set of every event key it has ever seen.

Suppose a leader appends a batch, but the reply is lost. `Sender` retries using the same producer identity, epoch, and sequence range for that batch. If the leader recognizes the range as an already appended batch, it can acknowledge the retry without adding new records. It also checks sequence continuity rather than blindly accepting gaps. Kafka preserves the relevant producer state through the log and producer-state snapshots so a leader change does not reduce that check to what the old leader had in memory.

### From `initTransactions` to a Commit Marker

A transaction coordinator is a broker responsible for the state of a transactional ID. A group coordinator is a broker responsible for consumer group state and offsets. These are roles; one broker can serve both. Kafka persists transaction state in `__transaction_state` and group offsets in `__consumer_offsets`, both internal Kafka topics.

Constructing `KafkaProducer` starts its client machinery, including `Sender`. It does not start a transaction. In the worker, `initTransactions()` contacts the transaction coordinator before processing input. It obtains a producer identity and epoch for the transactional ID, fences an older session as needed, and resolves unfinished work from the previous session. `beginTransaction()` then changes the local state maintained by the producer’s `TransactionManager`. An empty transaction does not need to announce its existence just because the application called `beginTransaction()`.

```mermaid
sequenceDiagram
    participant W as Worker
    participant P as Producer
    participant D as Data leader
    participant G as Group coord / offsets partition leader
    participant T as Txn coord
    W->>P: Initialize identity
    P->>T: InitProducerId
    T-->>P: Producer ID and epoch
    W->>P: Begin transaction and queue output
    par Deliver output
        P->>D: Produce transactional batch
        D-->>P: Acknowledge append
    and Stage offsets and call commit
        W->>P: sendOffsetsToTransaction
        P->>G: TxnOffsetCommit
        G-->>P: Acknowledge staged offsets
        P-->>W: Offset staging returns
        W->>P: commitTransaction
    end
    P->>T: EndTxn commit after pending sends complete
    par Mark output partition
        T->>D: WriteTxnMarkers (COMMIT)
    and Mark offsets partition
        T->>G: WriteTxnMarkers (COMMIT)
    end
```
1. **Worker** asks **Producer** to initialize the transactional identity. **Producer** sends `InitProducerId` to **Txn coord**, which returns the producer ID and epoch after establishing the session.
2. **Worker** begins the transaction and queues output in **Producer**. **Producer** sends a transactional batch to **Data leader**. The append acknowledgment does not commit the transaction, and the worker does not wait for it before asking to stage offsets.
3. **Worker** supplies the next offsets and current group metadata to **Producer**. **Producer** sends `TxnOffsetCommit` to **Group coord**, which checks group metadata and acknowledges staged offsets. The staging call returns, but the offsets are not yet committed.
4. **Worker** calls `commitTransaction()` after offset staging returns. On the successful path, **Producer** completes pending sends before sending `EndTxn` to **Txn coord**, which records the commit decision.
5. **Txn coord** sends `WriteTxnMarkers` requests to the leaders of the output partition and the corresponding `__consumer_offsets` partition. Both carry the same `COMMIT` outcome; neither marker has to arrive before the other.

The diagram follows the calls from the worker, not every network request. The coordinator needs to know which partitions participate so it can send markers to them. With the newer transaction protocol, when enabled by the cluster and supported by the participants, partition enrollment can happen on the server as transactional requests arrive. Older protocol paths explicitly enroll partitions before the transactional writes. Either way, the output partitions and the group’s offset partition must receive the outcome.

An append acknowledgment and a successful commit call are also different signals. The transaction coordinator durably records the commit decision before it finishes distributing markers. A successful `commitTransaction()` is not a promise that every output partition has already exposed its data to readers. Kafka is coordinating one outcome across partition logs, not giving readers a simultaneous snapshot of those logs.

### What Readers Can See

A commit or abort marker is a control record, not an application event. On a partition with an open transaction, a `read_committed` consumer can read only up to the last stable offset, the boundary before the earliest unresolved transaction in the readable log. It does not return aborted records. Those records still occupy offsets, which is one reason an application can observe gaps between returned records.

A consequence matters under load: if transaction A is still open at offset 120, a later nontransactional record on the same partition can be held back too. Kafka cannot deliver that later record to a `read_committed` consumer and then go backward to offset 120 if A commits. One slow transaction can therefore delay unrelated work on the same partition.

### See It Yourself

On a development cluster, run the worker with a debugger. Break on the call to `commitTransaction()` and temporarily wait for the output acknowledgment with `get()` inside the worker’s send loop. Pause after the acknowledgment but before commit. You now know the record has been appended while the transaction is still open. Use fresh topics or a distinctive event ID so older output does not confuse the comparison.

```bash
bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic invoices.requested --from-beginning --isolation-level read_uncommitted

bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic invoices.requested --from-beginning --isolation-level read_committed
```

Run those commands in separate terminals. The first consumer can return the new record while the worker is paused. The second cannot return it until the commit marker arrives. Resume before the transaction expires. In a separate run, stop the worker before commit and restart the same slot so Kafka resolves the old transaction. The committed reader does not return the abandoned attempt; if the replacement processes and commits the input, it can return that replacement’s output.

**Key points**
- The application thread queues records; `Sender` runs the produce network path.
- Producer identity, epoch, and per-partition sequence numbers identify a retried batch.
- A transaction’s decision is durable before all its markers necessarily arrive.
- An open transaction can hold back later records on the same partition.

## Keep the Failure Path Bounded

### Do Not Split the Commit

The following method is wrong for a read-transform-write worker even when its producer is idempotent. It waits for Kafka to store the output and then commits a specific next offset. Both operations are individually sensible. It is the gap between them that causes the duplicate.

```java
package com.example.reliability;

import java.util.Map;
import java.util.concurrent.ExecutionException;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.TopicPartition;

public final class SplitCommitWorker {
    public void process(KafkaProducer<String, String> producer,
                        KafkaConsumer<String, String> consumer,
                        ConsumerRecord<String, String> input)
            throws InterruptedException, ExecutionException {
        producer.send(new ProducerRecord<>("invoices.requested",
                input.key(), "InvoiceRequested:" + input.value())).get();
        var partition = new TopicPartition(input.topic(), input.partition());
        consumer.commitSync(Map.of(partition,
                new OffsetAndMetadata(input.offset() + 1))); // Separate commit.
    }
}
```

A crash on the marked line can leave visible output and an unchanged group offset. The replacement calls `send` with a new batch, so producer idempotence does not help. Reversing the calls trades duplication for loss: a crash after committing the offset can skip the output entirely. `InvoiceWorker` closes the gap by putting both operations into one transaction.

```mermaid
flowchart TD
    A["Commit attempt"] --> B["Commit succeeds"]
    A --> C["Abortable failure"]
    A --> D["Fenced producer"]
    A --> E["Commit result unknown"]
    B --> F["Continue from next position"]
    C --> G["Abort and reset or restart"]
    D --> H["Close and verify ownership"]
    E --> I["Resolve the same transaction"]
```
1. **Commit attempt** is the point where the worker asks Kafka to decide the outcome of its staged writes and offsets.
2. **Commit succeeds** leads to **Continue from next position**. The worker does not issue a separate consumer offset commit.
3. **Abortable failure** leads to **Abort and reset or restart**. Aborting does not undo positions already advanced in the local consumer by `poll`. Rejoin or reset each still-assigned partition to the correct restart position before processing again.
4. **Fenced producer** leads to **Close and verify ownership**. That producer cannot recover its right to write; look for another live instance configured with the same transactional ID before restarting.
5. **Commit result unknown** leads to **Resolve the same transaction**. A timeout is not proof of an abort. Retry the same commit on the same producer if the API permits it, or stop and let a replacement with the same transactional ID initialize before reading committed progress.

### Keep Transactions Short

Bound the amount of work between `beginTransaction()` and `commitTransaction()`. `max.poll.records` caps the count returned by one call to `poll`, but it does not cap how long those records take to process. A 50-record poll is still a bad transaction if each record waits on a slow dependency. `transaction.timeout.ms` bounds how long a transaction may remain open before the coordinator can abort it, subject to the broker’s `transaction.max.timeout.ms`. Expiry is a recovery mechanism, not a normal way to finish a batch.

`max.poll.interval.ms` is a separate consumer budget: it bounds the time between calls to `poll` before the member loses its right to keep processing as an active group member. A transaction that fits its producer timeout can still outlive the consumer’s group membership. If the group moves a partition to another worker, stale group metadata can cause the transactional offset operation to fail. Do not process the next batch as if the failed commit happened.

Use distinct transactional IDs for distinct slots and alert on unexpected fencing. A restart that reuses the same ID is useful; two live instances repeatedly taking it from each other are not. If commit times or aborted transactions rise, investigate before raising timeouts. Longer timeouts can increase the period during which a stalled transaction holds back `read_committed` readers.

Test on a cluster that matches the production durability model. For a disposable one-broker development cluster, broker settings such as the following let the internal topics be created on that one broker. Set them before those topics are created. Do not carry this configuration into production: a single replica provides no failover, regardless of `acks=all`.

```properties
transaction.state.log.replication.factor=1
transaction.state.log.min.isr=1
offsets.topic.replication.factor=1
```

In production, replication is the number of copies of a partition, and `min.insync.replicas` defines how many in-sync replicas a partition needs to accept writes with `acks=all`. If too few replicas remain in sync, writes can fail even when a leader is still running. That is a durability choice, not an idempotence bug. Track transaction duration, aborts, fencing, and consumer delay; an increase in reader delay without a corresponding fall in producer throughput is a reason to look for open transactions as well as slow consumers.

**Key points**
- A separate publish and offset commit leave a crash window in either order.
- An abort does not rewind the consumer’s local position.
- Do not treat a commit timeout as proof that nothing committed.
- Bound processing under both the transaction timeout and the poll interval.

## What Kafka Transactions Are NOT

```mermaid
flowchart TD
    A["Kafka transaction"] --> B["Kafka records and offsets"]
    A -->|Does not deduplicate| C["Repeated business event"]
    A -->|Does not commit| D["Database update"]
    A -->|Does not synchronize| E["Cross-partition reads"]
```
1. **Kafka transaction** can commit or abort **Kafka records and offsets** together. That is the boundary the following three cases test.
2. **Repeated business event** is outside the deduplication boundary. Kafka can commit two batches that carry the same event ID if the application sent both.
3. **Database update** is outside the commit boundary. A Kafka transaction cannot commit or roll back a PostgreSQL transaction.
4. **Cross-partition reads** are outside the visibility boundary. A shared transaction outcome does not make consumers see records from different partitions in one read or at the same time.

### Not a Business Deduplication Key

A browser resubmission or an application restart can cause a second valid `send` for `evt-42`. Carry a stable event ID across those attempts when they represent the same business action. A service that owns the invoice database can then make repeated delivery safe by enforcing that ID at the point where it writes the invoice.

```sql
CREATE TABLE invoice_request (
    event_id text PRIMARY KEY,
    order_id text NOT NULL
);

INSERT INTO invoice_request (event_id, order_id)
VALUES ('evt-42', 'ord-42')
ON CONFLICT (event_id) DO NOTHING;
```

Here the database enforces the identity even when requests arrive concurrently. If the same ID arriving with different business data indicates a bug, detect that conflict rather than treating the SQL statement as permission to discard inconsistent input silently.

### Not a Database Transaction

The SQL insert is safe to repeat, but no Kafka commit controls whether it happens. For a Kafka-to-database consumer, a practical design is to commit the idempotent database change first and then commit Kafka progress. If the process stops in between, redelivery repeats the database attempt and the unique key handles it. If the database change touches several tables, put those changes in the same database transaction. The cost is that the application still needs a replay policy and a durable way to recognize repeats.

### Not a Cross-Partition Snapshot

If a transaction writes an invoice request and an audit record to different partitions, `read_committed` readers can observe the invoice request before the audit record. Polling schedules and marker arrival differ by partition. Both records share the commit decision; they do not share a delivery instant or establish a total order across partitions. If a downstream decision requires both pieces of information together, consider carrying them in one record rather than making the receiver infer completeness from arrival order.

**Key points**
- Preserve a stable business event ID when application-level repeats are possible.
- Make external side effects safe to repeat at the system that owns them.
- Atomic commit does not imply simultaneous observation across partitions.

## Putting It All Together

Choose the narrowest guarantee that addresses the failure you expect. The order publisher needs protection against a lost acknowledgment. The invoice worker needs output and progress to agree after a crash. The database writer needs to recognize the same business event even after Kafka has correctly delivered it again.

```mermaid
flowchart LR
    A["Order publisher"] --> B["orders.accepted"]
    B --> C["Invoice worker"]
    C --> D["invoices.requested"]
    C --> E["Group progress"]
    D -->|"read_committed: committed or nontransactional records"| F["Billing consumer"]
    F --> G["Unique event ID in PostgreSQL"]
```
1. **Order publisher** writes to **orders.accepted**. Producer idempotence suppresses duplicate appends if the client retries the same batch after losing an acknowledgment.
2. **Invoice worker** reads **orders.accepted** and stages output in **invoices.requested**. It also stages **Group progress**, the next input offset, in that same Kafka transaction.
3. **Billing consumer** reads **invoices.requested** with `read_committed`, so it sees the worker’s transactional output only if the transaction commits. Nontransactional records on the topic can also be delivered.
4. **Billing consumer** writes the request using a **Unique event ID in PostgreSQL**. That final boundary handles a database retry or a second stored event representing the same business action.

Before shipping, test the crash positions separately. Interrupt the invoice worker after an output append but before commit: the committed reader must not see that attempt, and a replacement must be able to process the input. Stop the worker after commit, then restart the group: it should resume from the committed next offset, not publish that input again. Publish the same event ID twice as two separate records: Kafka is allowed to deliver both, and the billing database must still store one request. These tests exercise three different guarantees rather than treating “exactly once” as an end-to-end property.

**Key points**
- Use idempotence for producer retries and transactions for Kafka output plus input progress.
- Test a crash before commit, a restart after commit, and a replay of the same business event separately.
- Make the guarantee explicit at each boundary instead of promising that the entire system runs once.
