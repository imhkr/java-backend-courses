# Retries and Dead Letter Topics

At 09:00, the `billing.invoice-issued` topic carries an event for invoice `INV-1042`. The invoice service has done its job: the invoice exists. The billing consumer, a Java process that reads those events, cannot record the invoice in its ledger because PostgreSQL is temporarily unavailable.

The first implementation logs the exception and keeps reading. The consumer later commits a position beyond `INV-1042`, telling Kafka where to resume. When PostgreSQL comes back, Kafka still holds the event, but the billing consumer does not go back for it. The invoice is missing from the ledger.

The second implementation refuses to move on until the write succeeds. That protects `INV-1042` during a short outage, but the next invoice, `INV-1043`, is missing a currency. Repeating that write will never supply the missing value. Now every later event on the same partition—one ordered log within the topic—waits behind a record that cannot succeed.

The production design gives temporary failures a bounded number of attempts. It sends invalid records to a separate topic for investigation. If it cannot confirm that transfer, it does not deliberately advance past the failed record. And if the database write succeeds twice, a stable event ID keeps the ledger from getting two entries.

**A retry repeats failed processing under a bounded policy, while a dead letter topic (DLT) holds records that cannot be processed under that policy so they can be investigated and, when safe, replayed.**

## Choose Who Waits

Kafka does not see your ledger transaction. It sees stored records and the positions committed by a consumer group, which is a set of consumers sharing work under one group ID. An offset identifies a record's position within a partition. A committed offset identifies the next position from which that group should resume. Retrying is an application decision about what to do before advancing that position.

A **blocking retry** keeps the failed record on the original processing path. The listener—the method Spring calls for each record—throws, and the consumer container arranges another delivery of that record before delivering later records from the same partition. The retry blocks progress on that partition. With the configuration in this lesson, waiting also occupies the consumer thread that may own other partitions.

A **retry topic** is a different path: publish the record to another topic with enough information to decide when it is due, then let the source partition move on after the publication is confirmed. A separate consumer processes the retry topic. Kafka makes records available after publication; it does not schedule their delivery for a future time. Your retry infrastructure must enforce that schedule. This approach trades ordering on the original processing path for isolation from longer waits.

```mermaid
flowchart TD
    A["Invoice processing fails"] --> B["Classify the failure"]
    B -->|Invalid record| C["Publish to DLT"]
    B -->|Short temporary failure| D["Retry on source"]
    B -->|Long wait and reordering allowed| E["Publish to retry topic"]
    D -->|Budget exhausted| C
    E --> F["Retry when due"]
    F -->|Budget exhausted| C
```
1. **Invoice processing fails → Classify the failure:** Decide whether a later attempt could succeed. The answer depends on what failed, not just on the fact that an exception was thrown.
2. **Classify the failure → Publish to DLT:** A record with no currency does not improve by waiting. Preserve it for investigation without spending the retry budget.
3. **Classify the failure → Retry on source:** A brief connection interruption can justify another attempt on the original processing path.
4. **Classify the failure → Publish to retry topic → Retry when due:** For a longer wait, use a separate processing path only if the business permits later source records to finish first.
5. **Retry on source → Publish to DLT** and **Retry when due → Publish to DLT:** Either path needs a stopping rule. Exhausting the budget routes the unresolved record to the DLT rather than creating an endless loop.

Ask an ordering question before choosing: can `INV-1043` finish while `INV-1042` is unresolved? If each invoice is independent, usually yes. If two events represent successive changes to the same invoice, a retry topic can let the later change land first. A common partition key keeps those records together on the source topic; it does not keep their processing ordered after one record takes a different path. Even a blocking retry allows later records to proceed once the failed one goes to the DLT. If a missing event makes subsequent changes unsafe, stop that processing path and repair the gap instead.

The example uses blocking retries: an initial attempt and two retries, 500 milliseconds apart. That is one second of scheduled waiting, not a one-second deadline. Time spent on database calls and dead-letter publication is additional. For a widespread database outage, neither fast retry nor mass dead-lettering repairs the dependency. An operator may need to stop the consumer and let work accumulate in the source topic.

**Key points**
- Choose a retry strategy based on ordering requirements and who can afford to wait.
- Reject known invalid data without retrying it.
- A retry count limits attempts, not the duration of an individual call.

## Build a Bounded Consumer

This example uses Spring Kafka and Spring JDBC in a Spring Boot application with a PostgreSQL data source. The event value is a JSON string; the listener converts it into an `InvoiceIssued` record. Keeping JSON decoding inside the listener means the error handler can recover the original string even when decoding fails. The producer contract requires a stable `eventId` across all attempts to deliver the same event.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    consumer:
      enable-auto-commit: false
      auto-offset-reset: earliest
      max-poll-records: 10
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      properties:
        max.poll.interval.ms: 60000
    producer:
      acks: all
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
      properties:
        delivery.timeout.ms: 15000
        request.timeout.ms: 5000
        max.block.ms: 5000
```

A deserializer turns Kafka record bytes into the key and value types the listener receives. The string deserializers do not validate JSON. `enable-auto-commit: false` leaves offset commits to the container. `auto-offset-reset: earliest` selects the earliest retained position when the group has no usable committed offset; it does not rewind a group that already has one. The producer settings bound parts of the DLT send path. With `acks: all`, the broker acknowledges a write after all replicas currently in sync have acknowledged it. How many replicas that represents depends on topic and broker configuration.

The following commands target a three-broker cluster. Each topic has six partitions and three copies of each partition. The DLT uses the same partition count because the example sends dead letters to the partition number of the original record. `min.insync.replicas=2` means a producer using `acks=all` cannot get a successful acknowledgment for a write when fewer than two replicas are in sync.

```bash
kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic billing.invoice-issued --partitions 6 --replication-factor 3 \
  --config min.insync.replicas=2

kafka-topics.sh --bootstrap-server localhost:9092 --create \
  --topic billing.invoice-issued.DLT --partitions 6 --replication-factor 3 \
  --config min.insync.replicas=2 --config retention.ms=604800000
```

```sql
CREATE TABLE invoice_ledger (
    event_id text PRIMARY KEY,
    invoice_id text NOT NULL,
    currency text NOT NULL
);
```

The database primary key is the duplicate check. The `INSERT` and the check happen in one statement: two consumers trying the same event ID cannot both add a row. The listener treats a duplicate as success because the intended write already exists. That is safe only if reusing an event ID means sending the same business event. This example is a single ledger insert; if one event changes several tables, make the duplicate check and all database changes part of the same transaction.

```java
package com.example.billing;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.ObjectMapper;

@Component
public class InvoiceLedgerListener {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;

    public InvoiceLedgerListener(JdbcTemplate jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    @KafkaListener(
            topics = "billing.invoice-issued",
            groupId = "billing-ledger",
            containerFactory = "invoiceKafkaListenerContainerFactory")
    public void onInvoice(ConsumerRecord<String, String> record) {
        if (record.value() == null) {
            throw new InvalidInvoiceEvent("Invoice value is missing", null);
        }

        InvoiceIssued invoice;
        try {
            invoice = json.readValue(record.value(), InvoiceIssued.class);
        } catch (JacksonException exception) {
            throw new InvalidInvoiceEvent("Invoice value is not valid JSON for this event", exception);
        }

        if (invoice == null || missing(invoice.eventId()) || missing(invoice.invoiceId())
                || missing(invoice.currency())) {
            throw new InvalidInvoiceEvent("Invoice identity or currency is missing", null);
        }

        // A repeated delivery of the same event leaves the existing row unchanged.
        jdbc.update("""
                INSERT INTO invoice_ledger (event_id, invoice_id, currency)
                VALUES (?, ?, ?)
                ON CONFLICT (event_id) DO NOTHING
                """, invoice.eventId(), invoice.invoiceId(), invoice.currency());
    }

    private static boolean missing(String value) {
        return value == null || value.isBlank();
    }

    public record InvoiceIssued(String eventId, String invoiceId, String currency) {
    }

    public static final class InvalidInvoiceEvent extends RuntimeException {
        public InvalidInvoiceEvent(String message, Throwable cause) {
            super(message, cause);
        }
    }
}
```

The container factory builds and configures listener containers. This one uses `AckMode.RECORD`, meaning normal processing makes each record eligible for a commit when its listener returns successfully. Its `DefaultErrorHandler` handles a thrown exception. A **recoverer** is the handler's terminal action for a failed record; here it is a `DeadLetterPublishingRecoverer`, which publishes the failed record using `KafkaTemplate`.

```java
package com.example.billing;

import org.apache.kafka.common.TopicPartition;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.kafka.config.ConcurrentKafkaListenerContainerFactory;
import org.springframework.kafka.core.ConsumerFactory;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.listener.ContainerProperties;
import org.springframework.kafka.listener.DeadLetterPublishingRecoverer;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.util.backoff.FixedBackOff;

@Configuration(proxyBeanMethods = false)
public class InvoiceKafkaConfiguration {
    @Bean
    public ConcurrentKafkaListenerContainerFactory<String, String>
            invoiceKafkaListenerContainerFactory(
                    ConsumerFactory<String, String> consumerFactory,
                    KafkaTemplate<String, String> template) {
        var recoverer = new DeadLetterPublishingRecoverer(
                template,
                (record, exception) ->
                        new TopicPartition(record.topic() + ".DLT", record.partition()));
        // A failed publication must fail recovery, not count as a handled record.
        recoverer.setFailIfSendResultIsError(true);

        var handler = new DefaultErrorHandler(recoverer, new FixedBackOff(500L, 2L));
        handler.addNotRetryableExceptions(InvoiceLedgerListener.InvalidInvoiceEvent.class);
        handler.setAckAfterHandle(true);

        var factory = new ConcurrentKafkaListenerContainerFactory<String, String>();
        factory.setConsumerFactory(consumerFactory);
        factory.getContainerProperties().setAckMode(ContainerProperties.AckMode.RECORD);
        factory.setCommonErrorHandler(handler);
        return factory;
    }
}
```

```mermaid
flowchart TD
    A["InvoiceLedgerListener"] -->|Insert statement succeeds, including a duplicate no-op| B["Source offset can be committed"]
    A -->|Throws| C["DefaultErrorHandler"]
    C -->|Retryable and budget remains| F["Back off, seek, then poll again"]
    F --> A
    C -->|Non-retryable or budget exhausted| D["DeadLetterPublishingRecoverer"]
    D -->|Send confirmed| B
    D -->|Send fails or is unconfirmed| E["Recovery fails"]
```
1. **InvoiceLedgerListener → Source offset can be committed:** A new row or a duplicate of an already applied event satisfies the ledger operation, so the listener returns normally.
2. **InvoiceLedgerListener → DefaultErrorHandler:** An exception keeps the failed record from taking the normal success path.
3. **DefaultErrorHandler → Back off, seek, then poll again → InvoiceLedgerListener:** If the failure is eligible and an attempt remains, the container delivers the record again after the scheduled wait.
4. **DefaultErrorHandler → DeadLetterPublishingRecoverer:** A known invalid record bypasses retries. A retryable failure reaches the recoverer when the attempts run out.
5. **DeadLetterPublishingRecoverer → Source offset can be committed:** Confirmed publication makes the failed source record eligible to be skipped on resume.
6. **DeadLetterPublishingRecoverer → Recovery fails:** An unsuccessful or unconfirmed send does not give the container permission to advance past the failed record.

The tempting alternative is to catch and log the exception in the listener. The difference is visible in the method's return, not in the log level.

```java
package com.example.billing;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.dao.DataAccessException;

public final class SwallowingInvoiceListener {
    private static final System.Logger LOG =
            System.getLogger(SwallowingInvoiceListener.class.getName());

    private final InvoiceLedgerListener delegate;

    public SwallowingInvoiceListener(InvoiceLedgerListener delegate) {
        this.delegate = delegate;
    }

    public void onInvoice(ConsumerRecord<String, String> record) {
        try {
            delegate.onInvoice(record);
        } catch (DataAccessException failure) {
            LOG.log(System.Logger.Level.ERROR, "Ledger unavailable", failure);
            // Wrong: a container calling this method sees a successful return.
        }
    }
}
```

Do not register that wrapper as a listener. Use `InvoiceLedgerListener` directly, as in the configuration above. Letting a database exception escape gives the container the information it needs to retry or recover. It also keeps database failures distinct from invalid event data.

**Key points**
- Put the duplicate check and the ledger insert in the same database operation.
- `FixedBackOff(500L, 2L)` allows two retries after the initial attempt.
- Require the DLT send result before treating recovery as successful.
- An exception you log and swallow cannot trigger container retries.

## Under the Hood

At startup, `KafkaListenerAnnotationBeanPostProcessor` discovers `@KafkaListener` and registers a listener endpoint. An endpoint describes what to subscribe to and which method should receive records. `KafkaListenerEndpointRegistry` manages the `ConcurrentMessageListenerContainer` created by the named factory. Registering the endpoint and creating its container do not process records. When the registry starts the container, it starts one child `KafkaMessageListenerContainer` at the default concurrency of one. That child's consumer thread can begin processing while the application is still starting.

At runtime, the child container's consumer thread calls `KafkaConsumer.poll`. A poll returns `ConsumerRecords`, a collection of records organized by topic and partition. The container passes one record to `RecordMessagingMessageListenerAdapter`, which invokes `onInvoice` on that same thread. The JDBC call is synchronous: the consumer thread waits for PostgreSQL to answer before returning to the poll loop. The following trace shows an invoice missing its currency, so the retry classifier sends it straight to recovery.

```mermaid
sequenceDiagram
    participant C as Container
    participant K as KafkaConsumer
    participant L as Listener
    participant H as Handler
    participant R as Recoverer
    C->>K: Poll for records
    K-->>C: Return ConsumerRecords containing the invoice
    C->>L: Invoke onInvoice
    L-->>C: Throw invalid event
    C->>H: Handle failed record
    H->>R: Recover without retry
    R->>R: Send to DLT and wait
    R-->>H: Publication confirmed
    H-->>C: Return handled
    C->>K: Commit next offset
```
1. **Container → KafkaConsumer → Container:** The container polls, and the consumer returns a `ConsumerRecords` batch containing the invoice record. That individual record carries its topic, partition and offset. In this configuration, polling updates the consumer's local position without committing the group's position.
2. **Container → Listener → Container:** The container uses the listener adapter to invoke `onInvoice`. The listener detects the missing currency and throws `InvalidInvoiceEvent`. No ledger write runs.
3. **Container → Handler → Recoverer:** `DefaultErrorHandler` classifies the exception as not retryable and invokes `DeadLetterPublishingRecoverer` without a scheduled delay.
4. **Recoverer → Recoverer:** The recoverer builds a producer record using the configured DLT destination and includes headers describing the original location and failure. It calls `KafkaTemplate.send` and waits for the result. The producer's sender thread performs the broker exchange; the consumer thread waits for confirmation.
5. **Recoverer → Handler → Container:** The confirmed send lets recovery return successfully. The handler tells the container, by returning normally with `ackAfterHandle` enabled, that the failure has been handled.
6. **Container → KafkaConsumer:** With record acknowledgment, the container can commit the position after the recovered record. If that record was at offset `42`, the next position is `43`. The commit belongs to `billing-ledger`; it neither deletes the source record nor moves another group's position.

A retryable exception takes a different route through step 3. `DefaultErrorHandler` tracks failure state per consumer thread and topic-partition. That state stores the failed offset and its backoff progress. A different offset starts a new sequence, and a change in exception type can restart it under the default settings. Its backoff state is the in-memory position in the delay schedule. With the default seek behavior, it waits for the next backoff interval and repositions the consumer with `KafkaConsumer.seek`. Seeking changes where that consumer will read next; it does not commit an offset. The seek includes the failed record and accounts for other unprocessed records from the poll, so records already fetched but not yet invoked are not skipped.

On a subsequent poll the same record is delivered again. When the backoff has no next interval, the handler attempts recovery. If the recoverer throws, the record remains unresolved and eligible for redelivery. The two-retry count is not stored in Kafka. Restarting the consumer, assigning the partition to another instance, or starting another recovery cycle can result in more deliveries than that configuration suggests. Treat the count as a limit for a local retry sequence, not a lifetime guarantee for an event.

The DLT publication and the source offset commit are separate operations here. A process can die after Kafka accepts the DLT record but before the source commit succeeds. On restart, another attempt can write another DLT record for the same source location. The database has a similar gap: a crash after the ledger insert but before the offset commit causes redelivery, which `ON CONFLICT` handles. These are different duplicate problems and need different identifiers: use `eventId` for ledger writes and the original topic, partition and offset to recognize repeated dead letters from one source record.

### See It Yourself

In a development cluster, send an event with no currency and then a valid event using the same key. Set breakpoints in `InvoiceLedgerListener.onInvoice`, `DefaultErrorHandler.handleRemaining` and `DeadLetterPublishingRecoverer.accept`. Observe the listener throw, recovery run, and the valid event reach its listener. For a second run, allow the insert to fail on the first attempt by stopping the test database, then restore it before recovery if you want to observe a successful retry. Avoid long breakpoint pauses when testing consumer timing; the debugger also stops the poll loop.

Use a DLT consumer and a group description to check both sides. `--from-beginning` lets the console consumer inspect retained dead letters; the group description shows the source processing position, not the DLT consumer's position.

```bash
kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic billing.invoice-issued.DLT --from-beginning \
  --property print.partition=true --property print.offset=true \
  --property print.headers=true

kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group billing-ledger
```

**Key points**
- Startup builds the endpoint and container; a consumer thread does the record processing at runtime.
- A retry seek changes local read position, not the group's committed offset.
- The retry count is local state and can reset across deliveries.
- A confirmed DLT send and a committed source offset are two separate events.

## Budget for Failure Under Load

Kafka uses `max.poll.interval.ms` to limit how long a group member can go between polls before it is considered no longer making progress. A **rebalance** is a reassignment of partitions among group members. A consumer that spends too long processing may lose its assignment, and a later commit can fail. Its successor can receive the unresolved record again. Increasing the poll interval gives the consumer more time, but it also gives a stuck processing loop longer before this mechanism detects it.

Budget the entire interval between polls. A poll with up to ten records can involve ten listener invocations before the next poll. As a planning example, if each database call can genuinely take up to two seconds, ten calls consume up to 20 seconds before allowing for offset commits, retries or DLT sends. The sample YAML caps the number of records returned by a poll, but does not set the JDBC deadline. Set and verify bounds for connection acquisition and SQL execution in your deployment. A low `max-poll-records` does not make a single stuck query safe.

```mermaid
flowchart TD
    A["Poll returns records"] --> B["Consumer thread processes records"]
    B -->|Listener work and any retry backoff or DLT send| C["Time until next poll grows"]
    C -->|Poll resumes within interval| D["Consumer continues processing"]
    C -->|Poll interval exceeded| E["Assignment can be lost"]
    E -->|Partition is assigned again| F["Assigned consumer resumes"]
```
1. **Poll returns records → Consumer thread processes records:** The top-level poll call has returned, but the thread still has listener work to do before it calls poll again.
2. **Consumer thread processes records → Time until next poll grows:** Count database waits and commit overhead. If processing fails, the same interval can also include either a retry backoff or a DLT send wait. A retry invocation follows another poll.
3. **Time until next poll grows → Consumer continues processing:** When the loop polls again within the interval and the assignment is otherwise unchanged, it can continue processing normally.
4. **Time until next poll grows → Assignment can be lost:** Exceeding the interval makes the consumer subject to losing its assignment even if its process is still alive.
5. **Assignment can be lost → Assigned consumer resumes:** If the partition is assigned again, another group member may take it over, or the original consumer may regain it. The assigned consumer resumes at the group's usable committed position or follows the offset reset policy if none exists. Work completed but not covered by a commit may run again.

A dependency outage changes the economics of retries. Each retry can contend for a database connection and, if it obtains one, send more work to PostgreSQL. A fixed 500-millisecond delay across many instances can synchronize the next wave. Use bounded waits, consider jitter—a small random variation in delay—when designing a custom retry policy, and decide when operations should stop the listener rather than multiply the load. If Kafka itself cannot accept DLT writes, expect source lag to build instead of assuming recovery is still making progress.

The DLT is also a production data store. The example sets a seven-day time threshold for segment deletion, not an exact lifetime for each record. Configure retention for the time your team actually needs to detect, diagnose and repair a failure. Restrict access because the payload and exception headers can expose customer data and implementation details. Alert on DLT arrivals, failed recoveries and growing source lag, which is the distance between the group's committed position and the end of the log. Lag alone misses a stream that is moving only because failed business events are being sent to the DLT.

**Key points**
- Bound database waits and broker waits as well as retry delays.
- A slow consumer can lose its partitions and repeat work after reassignment.
- A systemic outage may call for stopping consumption, not filling the DLT.
- Monitor successful business processing separately from offset progress.

## What a Dead Letter Topic Is NOT

```mermaid
flowchart LR
    A["Dead letter topic"] --> B["Evidence, not a timer"]
    A --> C["Recoverable copy, not no duplicates"]
    A --> D["Quarantine, not automatic replay"]
```
1. **Dead letter topic → Evidence, not a timer:** A dead letter makes an unresolved failure inspectable. Its arrival does not schedule another attempt.
2. **Dead letter topic → Recoverable copy, not no duplicates:** A source record can generate multiple dead letters across a failed commit or an uncertain send outcome.
3. **Dead letter topic → Quarantine, not automatic replay:** Putting records back into normal processing is a separate operational decision.

### Not a Delay Queue

A delay queue makes work eligible after a specified time. Kafka exposes records according to read position, not a scheduled timestamp. Adding a timestamp header to a DLT record does not defer consumption. For a delayed retry path, use a consumer that respects the due time; keep its scheduling and retry limit separate from terminal quarantine.

### Not an Exactly-Once Guarantee

An acknowledgment confirms an operation; it does not merge PostgreSQL, DLT publication and the source offset commit into one operation. Producer idempotence—the producer's ability to suppress duplicates from certain send retries—does not suppress a new application-level send made when a source record is redelivered. Kafka transactions can join Kafka output writes with Kafka offset commits, but they do not make the independent ledger insert part of that transaction. Keep the database duplicate check even if you later adopt a transactional Kafka path.

### Not an Automatic Replay Feed

Replay means deliberately submitting an unresolved event for processing again. A job that republishes every DLT record to its source without checking what changed can create an endless loop. It may also apply an old business change after a newer one. First repair the underlying bug, restore the dependency, or obtain corrected data. Then confirm that the event is still safe to apply. Preserve the event ID for another attempt at the same business event; if the operation is a new correction, give it an identity that reflects that instead.

**Key points**
- The DLT preserves evidence; it does not schedule retries.
- Keep duplicate protection even when the Kafka producer handles its own send retries.
- Replay only after you know why the next attempt should succeed.

## Putting It All Together

The ledger consumer now has a path for each of the two opening failures. A short PostgreSQL interruption gets up to two retries without advancing past `INV-1042` while those retries are pending. The missing currency on `INV-1043` gets no retry; it is copied to `billing.invoice-issued.DLT`, and the source position can advance after the send is confirmed. If the DLT cannot accept the record, failure remains visible on the source path instead of being converted into a successful return.

```mermaid
flowchart TD
    A["Dead letter arrives"] --> B["Inspect origin and failure"]
    B --> C["Fix cause and check current state"]
    C -->|Safe to replay| D["Republish selected event"]
    C -->|Unsafe or unnecessary| E["Record disposition"]
    D --> F["Verify ledger and source progress"]
    F -->|Verified| E
    F -->|Fails again| B
```
1. **Dead letter arrives → Inspect origin and failure:** Use the original topic, partition and offset to find the delivery. Read the error and payload to distinguish a bad record from a dependency problem.
2. **Inspect origin and failure → Fix cause and check current state:** Establish what has changed since the failure. Check the ledger for the event ID, and inspect any newer state that makes replay unsafe.
3. **Fix cause and check current state → Republish selected event:** For a safe replay, keep the original key and the stable event ID when retrying the same business operation. Republishing creates a new source offset; it does not insert the record back into its old position.
4. **Fix cause and check current state → Record disposition:** If the event is already applied, superseded, or needs a different correction, record that outcome without blindly returning it to the source.
5. **Republish selected event → Verify ledger and source progress → Record disposition:** Confirm the intended ledger result as well as consumer progress. A successful publish is not proof that billing processed the record.
6. **Verify ledger and source progress → Inspect origin and failure:** If the replay fails, investigate the new error. Keep that decision with the operator or a bounded recovery workflow, not an unconditional republisher.

Before deploying, exercise four cases: a transient write failure that clears, invalid JSON that goes straight to the DLT, an unavailable DLT that prevents advancement past the failed record, and a duplicate delivery that leaves the ledger unchanged. Check database rows and committed offsets as well as logs. Those checks establish the behavior you care about: an invoice is applied, put somewhere you can investigate, or still pending—not silently skipped.

**Key points**
- Verify business writes, dead-letter publication and committed offsets independently.
- Preserve the key and event ID when replaying the same business event.
- A replay creates a new offset; it cannot restore original processing order.
- If recovery cannot be confirmed, leave the source record unresolved.
