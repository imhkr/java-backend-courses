# Why Messaging

A customer places order `4815`. The checkout service saves it, then calls the receipt service. When the receipt service stops responding, checkout times out. The customer sees an error even though the order exists.

The team moves receipt sending to a background thread. Checkout now returns promptly, but a deployment stops the process after it saves the order and before the thread sends the receipt. The order survives; the work does not.

What checkout needs is a handoff that outlives its process. A *message* is a record one program sends for another program to read. A *broker* is a service that accepts and stores messages so the programs do not have to be available at the same time.

With Apache Kafka as the broker, checkout publishes an order-placed message. The receipt service can read it after it comes back online. That changes what checkout can promise: the order was placed and the handoff was accepted, not that the receipt arrived.

**Messaging is a way for programs to hand off information or work through records that receivers can process independently of the sender's request.**

## Choose What Must Happen Now

An operation is *synchronous* from the caller's point of view when the caller waits for its result before continuing. If checkout calls the receipt service and waits, the receipt service is on checkout's *critical path*: the chain of operations that must finish before checkout can respond. A timeout bounds that wait; it does not tell checkout whether the receipt service did nothing or sent the receipt and lost the response.

An operation is *asynchronous* from the caller's point of view when the caller can continue before the work finishes. With Kafka, checkout can still wait for an *acknowledgment*, the broker's confirmation that it accepted a write under the configured rules. The receipt service's work is asynchronous relative to checkout even if the handoff to Kafka is synchronous. The question is not “Did we eliminate waiting?” It is “Whose result must we wait for?”

```mermaid
flowchart LR
    Q["Checkout request"] --> S["Synchronous design"]
    S --> R["Wait for receipt service"]
    R --> A["Checkout response"]
    Q --> M["Messaging design"]
    M --> P["Send OrderPlaced to Kafka"]
    P --> K["Wait for Kafka acknowledgment"]
    K -->|Success| B["Checkout response"]
    P --> T["Record becomes available to fetch"]
    T --> C["Receipt service reads when ready"]
```
1. **Checkout request** enters one of two alternative designs, **Synchronous design** or **Messaging design**.
2. **Synchronous design** leads to **Wait for receipt service**. Checkout needs a result from the receipt service before it can continue.
3. **Wait for receipt service** leads to **Checkout response**. A slow receipt service delays the response; a failed call can turn it into an error.
4. In the **Messaging design**, checkout sends `OrderPlaced` and waits for Kafka’s acknowledgment, not for the receipt service to act.
5. A successful acknowledgment lets checkout respond. The response makes no claim about whether a receipt has been sent.
6. Once the record is available to fetch, the receipt service can read it. It does not have to wait for checkout to observe the acknowledgment or send its HTTP response.

A sending program is a *producer*; a reading program is a *consumer*. A message that describes something that already happened is an *event*. `OrderPlaced` is an event: it describes a fact the receipt service and an analytics service can each use. `SendReceipt` would be a *command*: a request for a particular action. That distinction matters when a new consumer arrives. Analytics can count orders from `OrderPlaced` without asking the receipt service for permission or pretending it was asked to send mail.

Kafka stores records in *topics*, named streams of records. Separate applications can read the same topic independently. Adding analytics does not add another remote call to checkout, and analytics being offline does not prevent the receipt service from reading. Both applications still depend on the meaning of the event and on Kafka keeping it long enough to read.

Pick the boundary from the user promise. If checkout must confirm a payment before it says “Order placed,” it needs the payment outcome before giving that response. A Kafka acknowledgment cannot take its place. If checkout instead promises “We received your order request,” payment can happen later, but the caller now needs a way to learn whether the order was accepted or declined. Sending a receipt is a good first candidate for messaging because its completion rarely changes the order outcome.

**Key points**
- Move work off the request path only when its outcome is not needed for the response.
- A Kafka acknowledgment confirms a write under the configured rules, not completed consumer work.
- An event states a fact; a command asks someone to do something.

## Make the Handoff Concrete

The example starts with an order that already exists. It publishes the fact, then reads it using a separate Java process. Starting at that boundary makes it possible to isolate what Kafka provides. It also leaves a question for the production design: what happens if the order is saved but the event is never published?

Run the Kafka 4.4 image locally with Docker. The *bootstrap address* is an initial address a client uses to discover the cluster. This example uses `localhost:9092` because both Java programs run on the host. The single broker stores its data in the container, which Docker removes when you stop it. This setup is for observation, not for keeping business records.

```bash
docker run --rm -d --name messaging-kafka -p 9092:9092 apache/kafka:4.4.0

docker exec messaging-kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 --list

docker exec messaging-kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 --create \
  --topic orders.placed --partitions 1 --replication-factor 1
```

Run the `--list` command again if the broker is still starting, then create the topic once it answers. A *partition* is one ordered log within a topic; a *log* here is a sequence of records to which writes are appended. One partition is enough to see the handoff. A replication factor of one means this topic has just one copy of its partition, so it cannot demonstrate survival of broker or disk loss.

Use a Maven project with the following `pom.xml`. The example uses the Kafka client directly so you can see the difference between asking the client to send and observing the broker result.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>why-messaging</artifactId>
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
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
            <plugin>
                <groupId>org.codehaus.mojo</groupId>
                <artifactId>exec-maven-plugin</artifactId>
                <version>3.5.0</version>
            </plugin>
        </plugins>
    </build>
</project>
```

Put each Java type in its own file under `src/main/java/com/example/messaging/`. `OrderPlacedPublisher` takes its dependencies in the constructor so it can reuse a producer owned by the application. The record's *key* is a separate value the producer can use to select a partition. Here it identifies the order. The *value* is the event data. For this demo it is a plain string containing the order ID, not a production event format.

```java
package com.example.messaging;

import java.util.Properties;
import java.util.concurrent.ExecutionException;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.serialization.StringSerializer;

public final class OrderPlacedPublisher {
    private final Producer<String, String> producer;
    private final String topic;

    public OrderPlacedPublisher(Producer<String, String> producer, String topic) {
        this.producer = producer;
        this.topic = topic;
    }

    public RecordMetadata publish(String orderId)
            throws InterruptedException, ExecutionException {
        var record = new ProducerRecord<>(topic, orderId, orderId);
        return producer.send(record).get(); // Wait for the broker result.
    }

    public static void main(String[] args)
            throws InterruptedException, ExecutionException {
        var config = new Properties();
        config.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092");
        config.put(ProducerConfig.ACKS_CONFIG, "all");
        config.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);

        try (var producer = new KafkaProducer<String, String>(config)) {
            var publisher = new OrderPlacedPublisher(producer, "orders.placed");
            var result = publisher.publish("4815");
            System.out.printf("Accepted by Kafka: %s partition=%d offset=%d%n",
                    result.topic(), result.partition(), result.offset());
        }
    }
}
```

`send` returns a `Future`, an object through which the caller can observe a result that may not yet be ready. Calling `get()` waits for that result. The result includes an *offset*, the record's position in its partition. The next version shows the mistake: it reports success without observing whether Kafka accepted the write.

```java
package com.example.messaging;

import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerRecord;

public final class PrematureOrderPlacedPublisher {
    private final Producer<String, String> producer;
    private final String topic;

    public PrematureOrderPlacedPublisher(Producer<String, String> producer, String topic) {
        this.producer = producer;
        this.topic = topic;
    }

    public String publish(String orderId) {
        producer.send(new ProducerRecord<>(topic, orderId, orderId)); // Drops the result.
        return "Accepted by Kafka";
    }
}
```

Ignoring the future does not make `send` nonblocking in all cases: it can wait for routing information or buffer space. It does mean the method can return success and then miss a failure reported through the future. Waiting with `get()` makes the demo's success condition clear. An application that cannot block its request thread can arrange to finish the response when the result arrives; it still needs to account for failure.

The reader belongs to a *consumer group*, a set of consumers that share the work of reading a topic. A *committed offset* records where that group should resume in a partition. For the demo, turn off automatic commits and commit after the print step. The print stands in for the receipt action; no email is sent.

```java
package com.example.messaging;

import java.time.Duration;
import java.util.List;
import java.util.Properties;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.serialization.StringDeserializer;

public final class ReceiptReader {
    public static void main(String[] args) {
        var config = new Properties();
        config.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092");
        config.put(ConsumerConfig.GROUP_ID_CONFIG, "receipt-demo");
        config.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        config.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);
        config.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
        config.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);

        try (var consumer = new KafkaConsumer<String, String>(config)) {
            consumer.subscribe(List.of("orders.placed"));

            while (true) {
                var records = consumer.poll(Duration.ofSeconds(1));
                for (var record : records) {
                    System.out.printf("Receipt requested for order %s at offset %d%n",
                            record.value(), record.offset());
                }
                if (!records.isEmpty()) {
                    consumer.commitSync(); // Record progress after handling the batch.
                    return;
                }
            }
        }
    }
}
```

```bash
mvn compile
mvn exec:java -Dexec.mainClass=com.example.messaging.OrderPlacedPublisher
mvn exec:java -Dexec.mainClass=com.example.messaging.ReceiptReader
```

```mermaid
flowchart LR
    P["OrderPlacedPublisher exits"] --> T["Record stays in orders.placed"]
    T --> R["ReceiptReader starts later"]
    R --> H["Print order 4815"]
    H --> C["Commit receipt-demo progress"]
```
1. **OrderPlacedPublisher exits** after it observes the successful write. No `ReceiptReader` process has to be running.
2. **Record stays in orders.placed** means Kafka keeps the stored record according to its storage policy, independently of the producer process.
3. **ReceiptReader starts later** and, for a new `receipt-demo` group with no saved offset, starts at the earliest available position because of `earliest`.
4. **Print order 4815** is the demonstration's work. It runs only after the reader obtains the record, even though the publisher has already exited.
5. **Commit receipt-demo progress** saves the group's next read position after the print. It does not delete the record. If the reader starts again with the same group and no new records, it waits for new work rather than reading that record again.

**Key points**
- Test independence by running the producer to completion before starting the consumer.
- Observe the result of `send` before reporting that Kafka accepted the record.
- A group commits its read position; it does not remove the record from the topic.

## Under the Hood

At startup, `new KafkaProducer<>(config)` builds a client with serializers, a `RecordAccumulator` that holds records waiting to be sent, and a `Sender` running on the producer's background I/O thread. A *serializer* converts an application value into bytes. The constructor does not need to fetch all possible topics or contact the receipt reader. The producer learns routing information for the topic when it needs to send to it.

At run time, `OrderPlacedPublisher.publish("4815")` creates a `ProducerRecord`. That object holds the topic, key, and value in the Java process; its construction changes nothing on the broker. `KafkaProducer.send` can wait for enough topic *metadata* to select a partition. It can enqueue the record before the partition's *leader*, the broker responsible for writes to that partition, is known. The background sender needs a known leader to send the Produce request.

```mermaid
sequenceDiagram
    participant App as App
    participant Prod as Producer
    participant IO as Sender
    participant K as Broker
    participant R as Reader
    App->>Prod: send record
    Prod-->>IO: need topic partition metadata
    IO->>K: Metadata request
    K-->>IO: partition metadata and any known leaders
    IO-->>Prod: metadata update lets caller continue
    Prod->>Prod: serialize and buffer
    Prod-->>App: return future
    App->>App: wait on future
    IO->>K: Produce request once leader is known
    K->>K: append and meet ack rules
    K-->>IO: Produce response
    IO-->>App: complete future
    R->>K: Fetch request later
    K-->>R: stored record
    R->>R: print order
    R->>K: OffsetCommit request
    K-->>R: commit response
```
1. **App** calls `send` on **Producer**. This diagram follows a first send with no cached partition metadata for the topic; **App** and the call into **Producer** are on the same thread.
2. **Producer** signals **Sender** that it needs topic metadata. The calling thread can wait for the partition information it needs to enqueue the record.
3. The network client on the **Sender** thread sends a Metadata request to **Broker**. It uses a bootstrap address for initial cluster discovery; if it already discovered brokers, it can use one of those.
4. **Broker** returns partition metadata and any known leaders. The network client updates the shared metadata. Once the caller has enough partition information, it can continue even if the sender still needs to discover the leader.
5. **Producer** uses `StringSerializer` to convert the key and value to bytes and adds the record to a partition's batch in `RecordAccumulator`. A *batch* is a set of records grouped for sending. In the demo only one partition is available.
6. **Producer** returns a future to **App**. Buffering a record is not yet confirmation that it survived outside the Java process.
7. **App** waits on the future in this example. **Sender** can work independently; the network send can race with the calling thread reaching `get()`.
8. **Sender** sends a Produce request to the partition leader at **Broker**. Grouping records in requests avoids paying for a separate network exchange per record when traffic fills batches.
9. **Broker** appends the batch to the partition log and applies the acknowledgment rules. With `acks=all`, a successful write must satisfy the in-sync replica requirements. An *in-sync replica* is a copy Kafka considers sufficiently caught up; with the demo's single copy, there is no second broker to confirm the write.
10. **Broker** sends a Produce response to **Sender**. The successful result carries the information the client needs to report the assigned offset.
11. **Sender** completes the future observed by **App**. `get()` returns `RecordMetadata`, and **App** prints the result without waiting for **Reader**.
12. **Reader** issues a Fetch request to **Broker** later, after the consumer group has assigned it a partition and established its starting offset. It asks for data; **Broker** does not call the Java receipt code.
13. **Broker** returns stored records from the requested partition and position. The reader's client turns the bytes back into strings.
14. **Reader** prints the order on its application thread. Printing is not part of Kafka's write or fetch protocol.
15. **Reader** sends an OffsetCommit request to **Broker**, acting here as the *group coordinator*, the broker responsible for that group's membership and progress. In a larger cluster the coordinator need not be the partition leader.
16. **Broker** returns the commit result. A successful `commitSync()` lets **Reader** exit knowing Kafka accepted its progress update. A successful commit does not prove that any real receipt was sent.

The producer holds pending batches in client memory, while the broker stores accepted records in its partition log. Those are different failure boundaries. A JVM crash destroys the former; it does not itself remove the latter. A successful acknowledgment is not a promise that every broker forced those bytes to physical storage at that instant. Replication, broker failures, and storage policy still affect whether an accepted record remains available.

On the read side, `KafkaConsumer.subscribe` declares interest in the topic. `poll` drives the work needed to obtain an assignment and records; it returns `ConsumerRecords` for the application's loop to handle. A *position* is the client's next read offset, which can advance as records are handed to the application. A committed offset is saved progress that survives a reader restart. Keeping those ideas separate explains why the application can see a record again if it crashes after printing but before Kafka accepts the commit.

### See It Yourself

Set breakpoints in `KafkaProducer.send`, `Sender.run`, and at `ReceiptReader`'s `commitSync()` call. Use a debugger setting that suspends only the thread that hits the breakpoint so a paused application thread does not also stop the producer I/O thread. For a quick check without a debugger, publish a new record, then compare the two commands after the reader exits:

```bash
docker exec messaging-kafka /opt/kafka/bin/kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 --describe --group receipt-demo

docker exec messaging-kafka /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server localhost:9092 --topic orders.placed \
  --from-beginning --max-messages 1
```

The first command shows saved group progress. The second reads the stored topic using a different group from `receipt-demo`. Seeing the record there after the receipt group committed is direct evidence that a progress update is not a deletion.

**Key points**
- The calling thread enqueues records; the producer's `Sender` thread performs network I/O.
- The broker's partition log and the producer's in-memory buffer are different places with different failure modes.
- A reader fetches by position and separately commits how far it has processed.

## Design for the Gaps

The first production gap is between saving order `4815` and publishing `OrderPlaced`. If checkout commits the order to PostgreSQL and crashes before publishing, the order exists with no event. Reversing the writes creates the opposite gap: the receipt service could see an order event for a database transaction that later rolls back. These are two independent writes, often called a *dual write*. Waiting longer for Kafka does not make them atomic, meaning all-or-nothing.

```sql
BEGIN;
INSERT INTO orders (id, status) VALUES (4815, 'PLACED');
COMMIT;
-- Wrong: the process can stop here before it publishes OrderPlaced.
```

A *transactional outbox* is a database table that stores messages to publish, written in the same database transaction as the business change. A transaction commits both writes or neither. Here `orders.id` is the order identifier, and `order_outbox.event_id` is a unique event identifier. An independent process called a *relay* reads unpublished rows, publishes them to Kafka, and marks them as published only after successful acknowledgment.

```sql
BEGIN;
INSERT INTO orders (id, status) VALUES (4815, 'PLACED');
INSERT INTO order_outbox (event_id, order_id, event_type)
VALUES ('order-4815-placed', 4815, 'OrderPlaced'); -- Same transaction as the order.
COMMIT;
```

```mermaid
flowchart LR
    D["Commit order and outbox row"] --> P["Relay publishes row"]
    P --> A{"Kafka ack observed?"}
    A -->|No| U["Leave row pending"]
    U --> P
    A -->|Yes| M["Mark row published"]
    M --> C["Published state saved"]
```
1. **Commit order and outbox row** makes both rows durable together, giving **Relay publishes row** work it can recover after a checkout restart.
2. **Relay publishes row** sends the event to Kafka and reaches **Kafka ack observed?** when it checks the result.
3. The **No** branch leads to **Leave row pending**. A send can fail or have an unknown result, so the relay does not mark the row as published.
4. **Leave row pending** leads back to **Relay publishes row** on a later attempt. That attempt can publish the same event again if Kafka accepted the first send but the relay did not observe the result.
5. The **Yes** branch leads to **Mark row published**. This is a separate database write, so the relay can also crash after acknowledgment and before this write succeeds.
6. **Mark row published** leads to **Published state saved** when the database commits the update. A restart no longer selects that row as pending.

The outbox changes the response boundary. Checkout can confirm the order and its database-backed intent to publish after the database commit, even if Kafka is temporarily unavailable. It cannot claim Kafka already accepted the event. You have traded a Kafka dependency on the request path for a relay to operate, an outbox to monitor and clean up, and a duplicate window to handle.

The second gap is between the consumer's action and its progress commit. Committing first can skip work: if the receipt service commits and then crashes before sending, it resumes after that record. Processing first, as in `ReceiptReader`, avoids that specific loss but can repeat work: if it sends and then crashes before the commit, it can send the same receipt again on restart. A commit after a batch can repeat more than one record if the failure happens partway through the batch.

An operation is *idempotent* if applying it again has the same intended effect as applying it once. If the consumer's effect is to create a receipt job in PostgreSQL, a unique key on `event_id` can make repeated applications harmless. That does not make sending the email itself idempotent. For the external send you need a guarantee at the service that performs it, such as a receipt provider that actually honors a stable idempotency key.

```sql
INSERT INTO receipt_jobs (event_id, order_id)
VALUES ('order-4815-placed', 4815)
ON CONFLICT (event_id) DO NOTHING; -- Requires a matching unique index on event_id.
```

The load gap is easier to miss on a healthy demo. A *backlog* is accumulated work that has not yet been completed. It grows when new work arrives faster than existing work is completed. If checkout publishes 200 events per second and receipts finish 150 per second, the backlog grows by 50 per second while those rates hold. One minute adds 3,000 outstanding events. Kafka gives you time to recover from a temporary mismatch; it does not supply the missing capacity. A reader that becomes healthy but can still only handle 150 per second will never catch up while arrivals remain at 200.

*Committed-offset lag* is the difference between a partition's reported end offset and the group's committed offset. Client-side lag metrics can instead measure from the consumer's current position. Watch it alongside the age of the oldest pending event: offset lag can grow when work is slow or when commits are delayed, and what a customer experiences is time. *Retention* is Kafka's policy for how long or how much topic data it keeps. It does not wait for a slow group to catch up. If a group falls behind the earliest offset still stored, some work is no longer recoverable from that topic.

On the write side, a sustained broker slowdown can fill producer buffers and make calls wait or fail. If you wait for acknowledgments in HTTP request threads, those waits occupy request capacity. On the outbox path, the same slowdown grows the table instead. Set limits and alerts at the boundary you chose: monitor publish failures and response time on the direct path, or pending row age and count on the outbox path. Neither path should silently accept work forever.

**Key points**
- An outbox closes the gap between saving business state and saving the intent to publish, not the duplicate window.
- Handle effects before committing progress, and make repeated effects safe at the system that owns them.
- A backlog buys recovery time only if capacity returns before retained data runs out.

## What Messaging Is NOT

```mermaid
flowchart TD
    Q["What outcome do you need?"] --> N["Answer during this request"]
    Q --> D["Exactly one external effect"]
    Q --> B["More capacity than arrivals"]
    N --> S["Wait for the required result"]
    D --> I["Ensure completion without duplicates"]
    B --> C["Increase capacity or limit intake"]
```
1. **What outcome do you need?** separates three problems that sending a message does not solve by itself.
2. **Answer during this request** leads to **Wait for the required result**. If checkout must know that payment succeeded, it must obtain the payment result before confirming the order.
3. **Exactly one external effect** leads to **Ensure completion without duplicates**. Deduplication alone does not ensure the effect happened. The handler needs a way to complete unfinished work without repeating a completed effect, such as retrying with a key the provider honors or reliably resolving the prior outcome before retrying.
4. **More capacity than arrivals** leads to **Increase capacity or limit intake**. Keeping events in Kafka can absorb a burst, but only processing work faster than it arrives can drain the resulting backlog.

### Not a replacement for a synchronous answer

When an inventory adjustment screen asks “How many units are available right now?”, sending the query to Kafka and polling for a reply adds another service path and two messages without removing the need to wait. A direct call is simpler when the answer must be available now and the caller cannot usefully proceed without it. Keep that call; publish an event for other services that need to react after a change.

### Not proof that work happened exactly once

The publisher can report a successful write while the receipt service is still offline. After the service recovers, it can do the work and crash before committing. Neither the acknowledgment nor the committed offset is a receipt from the email provider. If there is no way to detect or prevent a duplicate external action, Kafka cannot add that guarantee on the provider's behalf.

### Not free capacity or free independence

Checkout no longer calls the receipt service directly, but the services still share an event contract: an agreement about what the bytes mean. If checkout changes the value from an order ID to a differently structured value, the printer might keep running while a real receipt consumer misreads it or fails. Compatibility and operating the broker cost time. If a single process owns the work, one database can store it safely, and nobody needs to read the events independently, a database-backed job table may be the simpler design.

**Key points**
- Keep synchronous calls for results the user needs before the response.
- A successful broker write says nothing about the success or uniqueness of an external effect.
- Choose a broker for independent processing and retention, not just to call code on another thread.

## Putting It All Together

Start by writing the response promise: “Order `4815` was placed; its receipt is pending.” That sentence lets you separate order placement from receipt delivery without hiding a payment or inventory decision the customer needs. The demo puts Kafka directly on the handoff path so you can observe its acknowledgment. For an order created in PostgreSQL, use the outbox when the order and intent to publish must survive together.

```mermaid
flowchart TD
    S["Checkout validates order"] --> D["Commit order and outbox row"]
    D --> H["Respond order placed"]
    D --> R["Relay publishes OrderPlaced"]
    R --> K["Kafka stores event"]
    K --> C["Receipt group reads event"]
    C --> J["Create receipt job once"]
    J --> O["Commit read progress"]
```
1. **Checkout validates order** before it reaches **Commit order and outbox row**. Validation includes any decision checkout must know before it can honestly confirm an order.
2. **Commit order and outbox row** leads to **Respond order placed**. Both database rows exist; no claim about the receipt or Kafka is needed for this response.
3. **Commit order and outbox row** also leads to **Relay publishes OrderPlaced**. The relay can find the row after a process restart and run independently of the HTTP response.
4. **Relay publishes OrderPlaced** leads to **Kafka stores event** on a successful write. The relay observes the write result before it records the row as published.
5. **Kafka stores event** leads to **Receipt group reads event** when that group polls. Checkout does not wake up the consumer or wait for its progress.
6. **Receipt group reads event** leads to **Create receipt job once**. The unique event ID makes duplicate deliveries converge on the same database job; actual email delivery is separate.
7. **Create receipt job once** leads to **Commit read progress** only after the database job is durable or already exists. If the consumer crashes before the commit, it can handle the same event again without creating a second job.

Use the local run to check the claim that work can outlive the producer. Publish while no reader is running, start the reader later, and compare the saved group offset with the record a different reader can still fetch. To observe the duplicate window, stop the reader after the print but before `commitSync()` on a new record, then restart it with the same group. The second print is the behavior the unique receipt-job key is meant to handle.

In production, make the two delays distinguishable. An old pending outbox row points toward the relay or the write to Kafka. A healthy outbox with growing receipt lag points toward the consumer or a dependency it calls. Test both cases before rollout: stop the relay and verify that saved orders still have pending events; stop the receipt service and verify that it catches up within the retention window after it returns.

**Key points**
- Define the response promise before deciding where checkout stops waiting.
- Store the order and its intent to publish together when neither may be lost independently.
- Verify restart behavior and monitor both the publishing delay and the processing delay.
