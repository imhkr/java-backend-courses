# Error Handling in Spring Kafka

Your checkout service writes an order event to `orders.in`, a Kafka topic: a named log whose entries are called records. A Spring Kafka listener, the method your application runs for each delivered record, reads the event and asks a warehouse to accept the order.

One morning, the warehouse stops answering. The listener catches the exception, logs it, and returns. Kafka delivers the next order. The worker looks busy, but the first order never reached the warehouse, and nothing tells the worker to try it again.

Removing the catch fixes that particular mistake, but it leaves another question: should an order for a discontinued item wait for the same three attempts as an order blocked by a warehouse outage? And what happens when the incoming bytes are so badly formed that the listener never gets called?

The revised worker makes those decisions explicit. It retries the warehouse failure twice, sends a discontinued order or unreadable record straight to a separate topic for investigation, and does not treat that handoff as complete until Kafka confirms the write.

**Spring Kafka error handling is the listener container’s policy for deciding whether to redeliver a failed record, hand it off for recovery, or leave it unresolved.**

## Decide What a Failure Means

The listener container owns the Kafka consumer and calls your listener. The consumer is the client that fetches records. It reads as part of a consumer group, a named set of workers that share the work. Kafka splits a topic into ordered logs called partitions. An offset is a record’s position within one partition. When the group commits an offset, it saves the **next** position it intends to read from that partition after a restart or reassignment.

That distinction changes how you read a catch block. When a listener returns normally, it tells the container the delivery is complete. It does not tell the container whether the warehouse really accepted the order. If the application catches an exception and returns anyway, the container can commit past work that never happened.

Start by asking whether another attempt at the same record can change the outcome. A warehouse timeout might clear, so retry it within a small budget. An unsupported item will not become supported because the same bytes arrive a second later. An unreadable value cannot even reach the order-processing code. Give those last two failures to **recovery**: the action that handles a record the listener cannot process. Here, recovery means publishing it to a dead-letter topic, or DLT, where it can be inspected without blocking healthy orders indefinitely.

```mermaid
flowchart TD
    I["Order record"] -->|"No deserialization failure"| L["Run listener"]
    I -->|"Deserialization failed"| D["Publish to DLT"]
    L -->|"Returns normally"| C["Commit next offset"]
    L -->|"Temporary failure"| R["Retry within budget"]
    R -->|"Attempt available"| L
    R -->|"Budget used"| D
    L -->|"Permanent failure"| D
    D -->|"Send confirmed"| C
```
1. **Order record** reaches **Run listener** if deserialization did not fail, even if the resulting value is null. If deserialization throws, the container routes the record to **Publish to DLT** without calling the listener.
2. **Run listener** leads to **Commit next offset** when the listener returns normally. The group can then resume after that record.
3. A temporary failure leads from **Run listener** to **Retry within budget**. Another available attempt loops back to **Run listener**. Once the budget is used, the record goes to **Publish to DLT**.
4. A permanent failure goes straight from **Run listener** to **Publish to DLT** because repeating the call would not help.
5. **Publish to DLT** leads to **Commit next offset** only after the send is confirmed. A failed send does not take that arrow.

This policy is for a synchronous listener that receives one record at a time and does not run in a Kafka transaction. A Kafka transaction can combine Kafka writes and offsets into a single commit. A batch listener receives several records in one call. Both change the unit of failure; the policy below does not assume either design.

**Key points**
- A committed offset is the group’s next position in a partition, not a receipt for a business operation.
- Retry only when another delivery has a reasonable chance of succeeding.
- Treat recovery as work that can fail, not as a way to make an exception disappear.

## Wire the Listener and the Error Handler

This worker uses three text fields: an event ID identifying the event across deliveries, an order ID identifying the order, and a SKU identifying the item. The example logs an acceptance rather than writing to a database. Two special SKUs make the failure paths reproducible without a warehouse service.

Use this `pom.xml` with Java 25. The Kafka starter supplies the listener infrastructure, and the Jackson dependency supplies the JSON implementation used by the Kafka serializers.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>orders-worker</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-kafka</artifactId>
        </dependency>
        <dependency>
            <groupId>tools.jackson.core</groupId>
            <artifactId>jackson-databind</artifactId>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put each public Java type in its own source file under `src/main/java/com/example/orders/`.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

```java
package com.example.orders;

public record OrderEvent(String eventId, String orderId, String sku) {
}
```

```java
package com.example.orders;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

@Service
public class OrderProcessor {
    private static final Logger log = LoggerFactory.getLogger(OrderProcessor.class);

    public void process(OrderEvent order) {
        if (order == null || blank(order.eventId())
                || blank(order.orderId()) || blank(order.sku())) {
            throw new InvalidOrderException("Order requires eventId, orderId, and sku");
        }

        log.info("Processing event {}", order.eventId());

        if ("RETIRED".equals(order.sku())) {
            throw new InvalidOrderException("Item is no longer sold");
        }
        if ("WAREHOUSE-OFFLINE".equals(order.sku())) {
            throw new WarehouseUnavailableException("Simulated warehouse outage");
        }

        log.info("Accepted event {} for order {}", order.eventId(), order.orderId());
    }

    private boolean blank(String value) {
        return value == null || value.isBlank();
    }

    public static final class InvalidOrderException extends RuntimeException {
        public InvalidOrderException(String message) {
            super(message);
        }
    }

    public static final class WarehouseUnavailableException extends RuntimeException {
        public WarehouseUnavailableException(String message) {
            super(message);
        }
    }
}
```

The listener receives a `ConsumerRecord`, Kafka’s object containing the key, value, partition, offset, and headers. Headers are metadata attached to the record. The listener needs only the value to do its work; it does not decide whether to retry or commit.

```java
package com.example.orders;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
public class OrdersListener {
    private final OrderProcessor processor;

    public OrdersListener(OrderProcessor processor) {
        this.processor = processor;
    }

    @KafkaListener(id = "orders-input", topics = "orders.in", groupId = "orders-worker")
    public void onOrder(ConsumerRecord<String, OrderEvent> record) {
        processor.process(record.value()); // Let the container see a failed delivery.
    }
}
```

Put the consumer settings in `src/main/resources/application.yml`. A deserializer turns Kafka’s bytes into a Java value. `ErrorHandlingDeserializer` wraps the JSON deserializer so that a failed conversion can reach the container with the record’s metadata and original bytes. The configured target is always `OrderEvent`; producer type headers do not get to choose the Java class.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    consumer:
      enable-auto-commit: false
      auto-offset-reset: earliest
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
        "[spring.json.value.default.type]": com.example.orders.OrderEvent
        "[spring.json.use.type.headers]": "false"
    listener:
      ack-mode: record
      concurrency: 1
```

`enable-auto-commit: false` leaves commit decisions to the container. `ack-mode: record` tells it to commit at record granularity. `earliest` is where the consumer starts only when it has no valid committed position; it does not rewind an existing group on every restart.

`DefaultErrorHandler` is the container’s error policy. `FixedBackOff` supplies a fixed delay between attempts: `2` means two retries after the first delivery, not two deliveries total. `DeadLetterPublishingRecoverer` is the recovery action. It uses `KafkaTemplate`, Spring’s producer API, to publish to the selected DLT partition. Boot associates the error-handler bean with its auto-configured listener container factory.

```java
package com.example.orders;

import java.util.Map;

import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.ByteArraySerializer;
import org.apache.kafka.common.serialization.Serializer;
import org.apache.kafka.common.serialization.StringSerializer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.kafka.core.DefaultKafkaProducerFactory;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.core.ProducerFactory;
import org.springframework.kafka.listener.DeadLetterPublishingRecoverer;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.kafka.support.serializer.DelegatingByTypeSerializer;
import org.springframework.kafka.support.serializer.JacksonJsonSerializer;
import org.springframework.util.backoff.FixedBackOff;

@Configuration(proxyBeanMethods = false)
public class OrdersKafkaConfiguration {
    @Bean
    ProducerFactory<String, Object> deadLetterProducerFactory(
            @Value("${spring.kafka.bootstrap-servers}") String bootstrapServers) {
        Map<String, Object> properties = Map.of(
                ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers,
                ProducerConfig.ACKS_CONFIG, "all");
        Map<Class<?>, Serializer<?>> serializers = Map.of(
                OrderEvent.class, new JacksonJsonSerializer<OrderEvent>(),
                byte[].class, new ByteArraySerializer()); // Preserve unreadable input bytes.
        return new DefaultKafkaProducerFactory<>(
                properties, new StringSerializer(), new DelegatingByTypeSerializer(serializers));
    }

    @Bean
    KafkaTemplate<String, Object> deadLetterTemplate(
            ProducerFactory<String, Object> deadLetterProducerFactory) {
        return new KafkaTemplate<>(deadLetterProducerFactory);
    }

    @Bean
    DefaultErrorHandler ordersErrorHandler(KafkaTemplate<String, Object> deadLetterTemplate) {
        var recoverer = new DeadLetterPublishingRecoverer(deadLetterTemplate,
                (record, failure) -> new TopicPartition("orders.in.DLT", record.partition()));
        recoverer.setVerifyPartition(false); // Require the destination partition we selected.
        recoverer.setFailIfSendResultIsError(true); // Do not recover on a failed send.

        var handler = new DefaultErrorHandler(recoverer, new FixedBackOff(1_000L, 2L));
        handler.addNotRetryableExceptions(OrderProcessor.InvalidOrderException.class);
        handler.setSeekAfterError(true);
        handler.setAckAfterHandle(true);
        return handler;
    }
}
```

```mermaid
flowchart LR
    I["orders.in"] --> E["ErrorHandlingDeserializer"]
    E -->|"OrderEvent or null without a failure header"| L["OrdersListener"]
    E -->|"Failure header"| H["DefaultErrorHandler"]
    L -->|"Processing exception"| H
    H -->|"Recovery needed"| S["DLT serializer"]
    S -->|"JSON, original bytes, or null"| D["orders.in.DLT"]
```
1. **orders.in** supplies the value to **ErrorHandlingDeserializer**, which delegates to the JSON deserializer.
2. With no deserialization failure, the container delivers the `ConsumerRecord` to **OrdersListener**, even if its value is null. If deserialization fails, the container reads the failure header and invokes **DefaultErrorHandler** instead.
3. If **OrdersListener** throws a processing exception, the container also invokes **DefaultErrorHandler**. Both failure paths meet there, even though only one reached your code.
4. When **DefaultErrorHandler** decides recovery is needed, the producer uses the **DLT serializer**. `DelegatingByTypeSerializer` selects JSON for an `OrderEvent` and a byte-array serializer for unreadable input. A null value without a deserialization failure stays null.
5. In **orders.in.DLT**, a decoded order is serialized again, an unreadable value keeps its original bytes, and an ordinary null value remains null.

A JSON-only DLT producer would leave a gap: recovery has to handle both Java orders and original byte arrays. The explicit mapping is what makes both paths work. Also provision the same partition numbers on `orders.in.DLT` as on `orders.in`. This configuration does not fall back to a different destination partition when the requested one is missing.

**Key points**
- Keep business processing in the listener and put retry and recovery decisions in the container’s handler.
- `FixedBackOff(1_000L, 2L)` allows three total deliveries for a retryable failure under normal operation.
- Configure the DLT producer for both decoded values and original bytes, and require confirmation of the send.

## Under the Hood

### What startup builds

`KafkaListenerAnnotationBeanPostProcessor` finds `@KafkaListener` on `OrdersListener`. It creates a `MethodKafkaListenerEndpoint` for the annotated method. An endpoint describes which listener method to invoke and which topic and group to use. The endpoint is registered through `KafkaListenerEndpointRegistrar` with `KafkaListenerEndpointRegistry`, which manages the resulting listener container. This sets up the invocation path once rather than discovering it for every record.

`ConcurrentKafkaListenerContainerFactory` builds a `ConcurrentMessageListenerContainer`. The concurrent container uses child `KafkaMessageListenerContainer` instances to do the consuming. The example asks for concurrency `1`, so there is one child and one consumer loop for this listener. At startup the container is configured with the listener adapter, consumer factory, and error handler. Individual failures and their retry state do not exist yet.

### What one failed delivery does

The child container’s `ListenerConsumer` runs the loop. It calls `Consumer.poll`, which returns `ConsumerRecords`, a collection grouped by topic and partition. For the synchronous listener in this lesson, the consumer thread also invokes the listener and handles its exception. A slow listener or recovery action therefore occupies the same thread that needs to poll again.

During polling, `ErrorHandlingDeserializer` calls its delegate. If the delegate throws, the wrapper records a `DeserializationException` in a header and returns a null value in this configuration. The exception carries the original bytes. The container recognizes the failure header and calls the error handler rather than passing that null into `OrdersListener`. This differs from an ordinary null value without the failure header.

For a decoded record, `RecordMessagingMessageListenerAdapter` invokes the annotated method with the `ConsumerRecord`. Suppose partition `1` supplies offsets `41`, `42`, and `43`, and the same poll also includes an as-yet-undelivered record at offset `9` in partition `2`. The listener succeeds at `41`: the next committed position for partition `1` can become `42`. It then throws at `42`.

```mermaid
sequenceDiagram
    participant K as KafkaConsumer
    participant C as ListenerConsumer
    participant L as OrdersListener
    participant H as DefaultErrorHandler
    participant D as DLT recoverer
    C->>K: Poll
    K-->>C: Return records
    C->>L: Deliver offset 42
    L-->>C: Throw processing exception
    C->>H: Handle failed and remaining records
    alt Retry available
        H->>K: Seek to unprocessed offsets
        H-->>C: Signal retry needed
    else Recover now
        H->>D: Publish failed record
        D-->>H: Confirm send
        H->>K: Seek remaining records
        H-->>C: Return normally
        C->>K: Commit next offset 43
    end
```
1. **ListenerConsumer** asks **KafkaConsumer** to poll. **KafkaConsumer** returns records to the loop, including records that may not yet have been passed to the listener.
2. **ListenerConsumer** delivers partition `1`, offset `42` to **OrdersListener** through the listener adapter. **OrdersListener** throws; the exception reaches the container instead of being mistaken for success.
3. **ListenerConsumer** invokes **DefaultErrorHandler** with the failed record and the undispatched remainder of the poll. The remainder matters because polling may already have advanced the consumer’s in-memory position.
4. If a retry is available, **DefaultErrorHandler** seeks **KafkaConsumer** back to the first unprocessed offset in each affected partition: `42` in partition `1` and `9` in partition `2` in this example. It signals retry to **ListenerConsumer**, which polls again without acknowledging `42`.
5. If the record should be recovered, **DefaultErrorHandler** invokes the **DLT recoverer**, `DeadLetterPublishingRecoverer`. The recoverer returns successfully only after the producer confirms the send in this configuration. If it throws, the successful recovery path in the diagram does not run.
6. After successful recovery, **DefaultErrorHandler** seeks **KafkaConsumer** to the first remaining unprocessed record in each affected partition, excluding the recovered record. If `43` and partition `2`’s `9` remain in this poll, those are the seek targets.
7. **DefaultErrorHandler** returns normally to **ListenerConsumer**. With `ackAfterHandle` enabled and record acknowledgment mode, the container commits partition `1`’s next offset, `43`. It does not commit partition `2`’s `9` merely because that record was fetched.

A **seek** changes where the current consumer reads next. A **commit** saves the group’s position in Kafka. They are separate operations. With this seek-based policy, the container calls `DefaultErrorHandler.handleRemaining`, which uses `SeekUtils` to seek the consumer after deciding what to do with the failed record. Seeking during a retry does not overwrite the group’s previously committed position.

`FailedRecordTracker` keeps retry state in memory by consumer thread and topic partition. It tracks the failed offset and progress through a `BackOffExecution`, the object that supplies the next delay or indicates that the budget is exhausted. It does not persist an attempt count to Kafka. A restart or partition reassignment can therefore give the same source record a fresh budget. `DeserializationException` is already classified as not retryable; the example adds `InvalidOrderException` to that category.

On recovery, `DeadLetterPublishingRecoverer` builds a `ProducerRecord` with the destination and with headers describing the source and the failure. The Kafka producer performs network sending on its sender thread. The consumer thread waits for the result in this configuration. Acknowledging a DLT write and committing the source offset are still two separate operations.

### See It Yourself

Add this top-level setting to `application.yml` for a local run:

```yaml
logging:
  level:
    org.springframework.kafka.listener: DEBUG
```

Set breakpoints in `DefaultErrorHandler.handleRemaining` and `DeadLetterPublishingRecoverer.accept`. Send the simulated outage and watch the same source offset return to the handler before `accept` runs. Send malformed JSON and add a breakpoint in `ErrorHandlingDeserializer.deserialize`: the deserializer and recovery breakpoints are useful here, while `OrdersListener.onOrder` is never reached for that record. Pause only a local worker; a long debugger stop can itself cause Kafka to reassign its partitions.

**Key points**
- Startup builds the endpoint and container; the consumer loop handles deliveries, retries, and recovery at run time.
- The handler must account for records already fetched but not yet delivered.
- A seek changes the current read position; a commit changes where the group can resume.
- The retry count is local state, not a lifetime guarantee for a source record.

## Plan for Failure Under Load

A one-second retry delay costs more than one second of latency for the failed order. With the default blocking backoff used here, the consumer thread waits. Other records assigned to that thread cannot call the listener during the wait, including records from other partitions. More consumers can spread that cost across partitions, but they cannot make the next record in the failed partition run ahead under this policy.

Kafka’s `max.poll.interval.ms` limits the gap between consumer polls before the group can reassign work. Count all the time spent between polls: listener calls, blocking waits, a slow DLT send, and commit work. For example, if a poll returns 100 records and each synchronous warehouse call takes four seconds, listener work alone takes 400 seconds. A 300-second poll allowance is already too small without a single retry. Start by bounding warehouse call time and using `max.poll.records` to limit how many records each `poll()` returns. The consumer can still fetch and buffer more records internally. Increasing the poll interval alone lets a stuck worker hold work longer.

Recovery also introduces a second dependency: the worker must be able to write to the DLT. Missing write permission, a missing destination partition, or an unavailable broker can block progress. Requiring send confirmation makes this failure visible instead of letting the worker commit past a record it could not hand off.

```mermaid
flowchart TD
    R["Recovery starts"] --> S["Send to DLT"]
    S -->|"Failure or timeout"| U["Source offset unresolved"]
    S -->|"Send confirmed"| C["Try source commit"]
    C -->|"Commit succeeds"| N["Group resumes after record"]
    C -->|"Crash before commit"| D["Source can be redelivered"]
```
1. **Recovery starts** when the handler classifies a failure as permanent or exhausts its retry budget. It proceeds to **Send to DLT** so that bypassing the record does not discard the evidence.
2. A failed or timed-out **Send to DLT** leaves **Source offset unresolved**. The handler cannot mark it recovered. A timeout is not proof that Kafka wrote nothing, so another recovery attempt may produce a duplicate DLT record.
3. A confirmed **Send to DLT** leads to **Try source commit**. This is a separate operation, even when both topics are on the same Kafka cluster.
4. If **Try source commit** succeeds, **Group resumes after record** describes where a new consumer can start. If the worker crashes before the commit, **Source can be redelivered**, even though the DLT already has a copy.

The two retries limit listener attempts within one retry cycle. They do not cap the time a failed DLT or repeated reassignment can cost you. Alert on recovery publication failures as well as source **lag**, the gap between the group’s committed position and the end of a partition. A quiet DLT does not prove there were no bad records: combined with growing lag and publication errors, it can mean the worker cannot write to it.

Use this blocking policy for short delays when preserving order during retries is worth holding the partition. If the warehouse commonly needs minutes to recover, keeping unrelated work behind it is usually the wrong trade. A separate retry path can let source consumption continue, but then a later order event can pass the failed one. Decide whether the business can tolerate that before changing where the wait happens.

**Key points**
- Blocking retries and recovery waits consume time on a consumer thread, not just on one order.
- A failed or uncertain DLT send is different from a successful recovery.
- A confirmed DLT write and a source commit can be separated by a crash.
- Watch source lag and recovery-send failures together.

## What Spring Kafka Error Handling Is NOT

```mermaid
flowchart LR
    A["Listener returns normally"] --> B["Source offset can advance"]
    C["Database write commits"] --> D["Kafka offset commits separately"]
    E["DLT gets a record"] --> F["Owner decides what to repair"]
```
1. **Listener returns normally** leads to **Source offset can advance** because the container interprets a normal return as completion, even if your code caught an exception.
2. **Database write commits** and **Kafka offset commits separately** describe two operations. The database may have accepted the event while Kafka still considers it eligible for delivery.
3. **DLT gets a record** leads to **Owner decides what to repair**. The copy preserves the failure for investigation; publishing it does not fix the input or the dependency.

### Not a catch block that returns normally

This counterexample is deliberately not registered as a listener. Catching an exception is not itself the problem. Returning from the catch as though processing completed is the problem.

```java
package com.example.orders;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class SwallowingOrdersListener {
    private static final Logger log = LoggerFactory.getLogger(SwallowingOrdersListener.class);
    private final OrderProcessor processor;

    public SwallowingOrdersListener(OrderProcessor processor) {
        this.processor = processor;
    }

    public void onOrder(ConsumerRecord<String, OrderEvent> record) {
        try {
            processor.process(record.value());
        } catch (RuntimeException failure) {
            log.warn("Could not process order at offset {}", record.offset(), failure);
            return; // Wrong: the container would see a successful delivery.
        }
    }
}
```

Compare it with `OrdersListener`, which calls `processor.process` without catching the failure. If you do catch an exception to add business context, propagate a failure whose type or cause preserves the distinction your handler needs. Wrapping `InvalidOrderException` in a generic `RuntimeException` and dropping its cause hides the non-retryable exception type, so this handler can retry the invalid order.

### Not an atomic database write

If the listener saves an acceptance to PostgreSQL and the process dies before committing the Kafka offset, the record can arrive again. Design the database effect to be **idempotent**: applying the same event twice has the same lasting effect as applying it once. Here the acceptance row is the entire effect, and the producer assigns a stable `eventId` to each logical event.

```sql
CREATE TABLE order_acceptance (
    event_id text PRIMARY KEY,
    order_id text NOT NULL,
    sku text NOT NULL
);
```

These are alternative statements for writing the acceptance. The plain insert can succeed on the first delivery and throw a duplicate-key error on the second.

```sql
INSERT INTO order_acceptance (event_id, order_id, sku)
VALUES ('evt-4', 'order-42', 'BOOK-1'); -- Wrong: redelivery raises a duplicate-key error.
```

```sql
INSERT INTO order_acceptance (event_id, order_id, sku)
VALUES ('evt-4', 'order-42', 'BOOK-1')
ON CONFLICT (event_id) DO NOTHING; -- Right: the same event leaves the acceptance unchanged.
```

If your real effect modifies more tables, the duplicate check and those modifications belong in the same database transaction. The database safeguard does not make an external warehouse call idempotent. That service needs its own way to recognize the same operation, such as accepting the event ID as a request identifier.

### Not a repair queue that runs itself

A DLT may contain customer data, unreadable bytes, and exception details. Give it an owner, restrict access, and choose how long to keep it. The owning team should be able to distinguish a record that needs a data fix from one that needs a service restored. Decide what to do before replaying, meaning publishing the corrected or previously failed event back to the input topic.

Do not automatically send every DLT record back to `orders.in`. An unchanged retired-item event will just return to the DLT, wasting consumer and producer capacity. A repaired event may also arrive after later events for the same order. Preserve its event ID when replaying the same logical event, and check whether applying it at that later point is still valid.

**Key points**
- Let failed deliveries reach the error handler rather than returning normally.
- Make business writes safe to repeat; an offset commit is not part of your database transaction.
- Give the DLT an owner and an explicit replay policy.

## Putting It All Together

Use a local Kafka broker at `localhost:9092` and run the commands from a Kafka distribution. Start with empty topics and a fresh `orders-worker` group for the expected observations below. The lab uses one partition per topic so that even records sent without keys appear in input order.

```bash
for topic in orders.in orders.in.DLT; do
  bin/kafka-topics.sh \
    --bootstrap-server localhost:9092 \
    --create \
    --topic "$topic" \
    --partitions 1 \
    --replication-factor 1
done
```

From the worker project, start the application with `mvn spring-boot:run`. Then submit two healthy orders with three different failures between them.

```bash
printf '%s\n' \
  '{"eventId":"evt-1","orderId":"order-42","sku":"BOOK-1"}' \
  '{"eventId":"evt-2","orderId":"order-42","sku":"WAREHOUSE-OFFLINE"}' \
  '{"eventId":"evt-3","orderId":"order-42","sku":"RETIRED"}' \
  '{not-json' \
  '{"eventId":"evt-4","orderId":"order-42","sku":"BOOK-1"}' |
  bin/kafka-console-producer.sh \
    --bootstrap-server localhost:9092 \
    --topic orders.in
```

```mermaid
flowchart LR
    A["Healthy evt-1"] --> B["Outage evt-2"]
    B --> C["Retired evt-3"]
    C --> D["Malformed value"]
    D --> E["Healthy evt-4"]
```
1. **Healthy evt-1** is accepted on its first delivery. The worker advances to **Outage evt-2**.
2. **Outage evt-2** reaches `OrderProcessor` three times: the initial delivery and two retries. The worker publishes it to the DLT before moving to **Retired evt-3**.
3. **Retired evt-3** reaches `OrderProcessor` once. The non-retryable exception sends it to the DLT, and the worker advances to **Malformed value**.
4. **Malformed value** fails before `OrdersListener` runs. Its original bytes go to the DLT, after which the worker reaches **Healthy evt-4**.
5. **Healthy evt-4** is accepted. The worker has passed both kinds of listener failure and a failure that occurred before the listener.

Read the DLT to check the handoff. On the clean run, expect two JSON orders and the original malformed text. The console consumer keeps waiting for more records; stop it after inspecting the three.

```bash
bin/kafka-console-consumer.sh \
  --bootstrap-server localhost:9092 \
  --topic orders.in.DLT \
  --from-beginning
```

Finally, inspect the worker group. After the last healthy record finishes, the current committed position and the end position for `orders.in` should match. Check this separately from the DLT contents: the DLT shows what was handed off, while the group position shows whether the worker finished advancing past it.

```bash
bin/kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 \
  --group orders-worker \
  --describe
```

**Key points**
- Verify all three paths: retries exhausted, immediate recovery, and failure before listener invocation.
- Check both the DLT contents and the source group’s committed position.
- Confirm a healthy record after the failures completes; a DLT entry alone does not prove the worker can move on.
