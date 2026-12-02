# Testing Kafka Consumers

A warehouse service publishes reservation `reservation-42` for `SKU-7`. The producer, the client that writes to Kafka, reports success. But the inventory screen still shows no reservation. Kafka accepted the record, the unit of data sent by the producer; nobody checked what the receiving application did with it.

The first test waits 500 milliseconds and checks the inventory view. It passes on a laptop and fails in CI. The consumer, the client that reads records, sometimes spends that half-second getting ready to read. The delay measures time, not progress.

Then the warehouse sees a worse incident: a replacement consumer applies a reservation the old process already handled. The old process changed the inventory but stopped before Kafka saved its checkpoint, the position from which the replacement should resume. A test that checks only the inventory view cannot tell those two operations apart.

Replace the delay with evidence. Send records to a real broker, the Kafka server that stores and serves them. Check the inventory view, check the saved position, and verify that one invalid record does not stop a valid one behind it. Each assertion answers a different question.

**A Kafka consumer integration test sends records through a real broker and verifies what the receiving application applies, where it resumes, or how it handles a record it cannot process.**

## What a Real Broker Proves

A *topic* is a named stream. Kafka splits a topic into *partitions*, each an ordered log. Within a partition, an *offset* identifies a position. A record also has a *key*: in this lesson it is `SKU-7`. Producers can use the key to choose a partition; the test specifies partition `0` explicitly so the ordering under test is unambiguous.

A *consumer group* is a set of consumers that share the work of reading a topic. Kafka coordinates which member owns each partition and stores a committed offset for each group and partition. The committed offset is the **next** position to read on a normal restart. To checkpoint through offset `17` and no further, commit `18`, not `17`. A later commit can cover additional processed records.

The application builds an *inventory projection*: a view derived from the records it has processed. Its three observable outcomes are a reservation in that view, a saved group offset, and a copy of an invalid record in a *dead-letter topic*. A dead-letter topic holds records the consumer has set aside for investigation. The producer’s send result proves none of those three outcomes.

```mermaid
flowchart LR
    P["Producer"] -->|Produce| K["Source partition"]
    K -->|Read record| C["Listener container"]
    C -->|Invoke| L["Inventory listener"]
    L -->|Valid: update| V["Inventory projection"]
    L -->|Return or throw| C
    C -->|Validation retries exhausted| R["Dead-letter recoverer"]
    R -->|Publish copy| D["Dead-letter topic"]
    R -->|Report recovery success| C
    C -->|Commit after normal return or successful recovery| G["Group checkpoint"]
```
1. The **Producer** sends a record to the **Source partition**. With `acks=all`, a successful send confirms the broker acknowledged the append, not that the listener processed it.
2. The **Listener container** reads the record and calls the **Inventory listener**.
3. For a valid record, the **Inventory listener** updates the **Inventory projection** and returns. The **Listener container** can then advance the **Group checkpoint**.
4. If the validation retries are exhausted, the **Dead-letter recoverer** publishes a copy to the **Dead-letter topic**. In this configuration, successful recovery lets the **Listener container** advance the **Group checkpoint** without adding a reservation.

Use a real broker when a defect could live between those steps: the wrong group ID, an unexpected starting position, unsuitable serialization, or a recovery policy that prevents later records from being read. If the question is only whether a blank reservation ID is valid, use a smaller test. Starting a broker for that rule buys you little.

**Key points**
- A producer send, an application effect, and a committed offset are separate observations.
- Record order and group checkpoints are scoped to a partition.
- Test with a real broker when the behavior depends on the broker or listener container.

## Build the Consumer Test

Use Testcontainers, a library that starts containers for tests, to run one Apache Kafka 4.4 broker for the test class. Each method creates a fresh source topic, dead-letter topic, and group ID. Sharing the broker saves startup time; sharing the topics or group would also share history. The restart test is the one place where reusing the group is intentional.

```mermaid
flowchart LR
    A["Start test broker"] --> B["Create two topics"]
    B --> C["Append test records"]
    C --> D["Start inventory application"]
    D --> E["Inspect effects and checkpoints"]
```
1. **Start test broker** launches the Kafka container and gives the test a bootstrap address, the first address a Kafka client contacts.
2. **Create two topics** provisions a source and dead-letter topic with one partition each, using fresh names.
3. **Append test records** writes a known sequence before the listener starts. The test knows the actual offsets assigned by the broker.
4. **Start inventory application** points the Spring application at those topics and its designated group. A restart uses the same group on purpose.
5. **Inspect effects and checkpoints** checks the applicable outcomes through the projection, Kafka’s administrative client, and an independent dead-letter reader.

Use this `pom.xml` with Java 25. The Boot parent manages dependency versions. The application configures its Kafka listener explicitly so the acknowledgment and recovery choices are visible in one place.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>inventory-consumer</artifactId>
    <version>1.0.0-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.kafka</groupId>
            <artifactId>spring-kafka</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.awaitility</groupId>
            <artifactId>awaitility</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.testcontainers</groupId>
            <artifactId>testcontainers-kafka</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.testcontainers</groupId>
            <artifactId>testcontainers-junit-jupiter</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

Set the defaults in `src/main/resources/application.yml`. The test overrides all three settings when it starts the application. In a deployed environment, provision the source topic and its `.dlt` counterpart before running the listener. The sample sends dead letters to the same partition number as the source, so the destination needs the corresponding partitions.

```yaml
spring:
  kafka:
    bootstrap-servers: "${KAFKA_BOOTSTRAP_SERVERS:localhost:9092}"
inventory:
  topic: "inventory.reserved"
  group: "inventory-projection"
```

Put the application classes in `src/main/java/com/example/inventory`. Enable Spring Kafka’s listener support at startup.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.kafka.annotation.EnableKafka;

@EnableKafka
@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

The inventory view stores distinct reservation IDs per SKU. Reapplying the same reservation leaves the view unchanged; that property is called *idempotency*. The map and its sets support concurrent access because the listener thread writes the view while the test thread reads it. This view is deliberately in memory: it lets the test observe what each application instance read, not what survives a crash.

```java
package com.example.inventory;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.stereotype.Component;

@Component
public class InventoryProjection {
    private final ConcurrentMap<String, Set<String>> reservations =
            new ConcurrentHashMap<>();

    public void reserve(String sku, String reservationId) {
        reservations.computeIfAbsent(sku, ignored -> ConcurrentHashMap.newKeySet())
                .add(reservationId); // An existing reservation ID does not add another reservation.
    }

    public Set<String> reservationsFor(String sku) {
        var ids = reservations.get(sku);
        return ids == null ? Set.of() : Set.copyOf(ids);
    }
}
```

The wire format is intentionally small: the record key is the SKU and the value is the reservation ID, both encoded as strings. An empty value is readable by the Kafka client but invalid to the application. That distinction matters: this test exercises a failure **inside** the listener, not a failure to decode the record before the method runs.

```java
package com.example.inventory;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
class InventoryListener {
    private final InventoryProjection projection;

    InventoryListener(InventoryProjection projection) {
        this.projection = projection;
    }

    @KafkaListener(
            id = "inventory-listener",
            topics = "${inventory.topic}",
            groupId = "${inventory.group}")
    public void onReservation(ConsumerRecord<String, String> record) {
        if (record.key() == null || record.key().isBlank()
                || record.value() == null || record.value().isBlank()) {
            throw new IllegalArgumentException("Expected an SKU and a reservation ID");
        }
        projection.reserve(record.key(), record.value());
    }
}
```

Turn off automatic offset commits and let Spring’s listener container save the offset after handling a record. For the persistent validation failure in this example, the error handler allows two retries after the initial call, with no intentional delay. If it cannot publish the dead letter successfully, recovery must not report success. The zero delay keeps this test focused on the recovery path; it is not a production recommendation.

```java
package com.example.inventory;

import java.util.Map;

import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.kafka.config.ConcurrentKafkaListenerContainerFactory;
import org.springframework.kafka.core.DefaultKafkaConsumerFactory;
import org.springframework.kafka.core.DefaultKafkaProducerFactory;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.listener.ContainerProperties;
import org.springframework.kafka.listener.DeadLetterPublishingRecoverer;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.util.backoff.FixedBackOff;

@Configuration(proxyBeanMethods = false)
class InventoryKafkaConfiguration {
    @Bean
    DefaultKafkaConsumerFactory<String, String> inventoryConsumerFactory(
            @Value("${spring.kafka.bootstrap-servers}") String bootstrapServers) {
        return new DefaultKafkaConsumerFactory<>(Map.of(
                ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers,
                ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class,
                ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class,
                ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false,
                ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest"));
    }

    @Bean
    DefaultKafkaProducerFactory<String, String> inventoryProducerFactory(
            @Value("${spring.kafka.bootstrap-servers}") String bootstrapServers) {
        return new DefaultKafkaProducerFactory<>(Map.of(
                ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers,
                ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class,
                ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class,
                ProducerConfig.ACKS_CONFIG, "all"));
    }

    @Bean
    KafkaTemplate<String, String> inventoryKafkaTemplate(
            DefaultKafkaProducerFactory<String, String> producerFactory) {
        return new KafkaTemplate<>(producerFactory);
    }

    @Bean
    ConcurrentKafkaListenerContainerFactory<String, String> kafkaListenerContainerFactory(
            DefaultKafkaConsumerFactory<String, String> consumerFactory,
            KafkaTemplate<String, String> kafkaTemplate) {
        var factory = new ConcurrentKafkaListenerContainerFactory<String, String>();
        factory.setConsumerFactory(consumerFactory);
        factory.getContainerProperties().setAckMode(ContainerProperties.AckMode.RECORD);
        factory.getContainerProperties().setSyncCommits(true);

        var recoverer = new DeadLetterPublishingRecoverer(kafkaTemplate,
                (record, failure) -> new TopicPartition(record.topic() + ".dlt", record.partition()));
        recoverer.setFailIfSendResultIsError(true); // A failed send is not successful recovery.
        var errorHandler = new DefaultErrorHandler(recoverer, new FixedBackOff(0L, 2L));
        errorHandler.setAckAfterHandle(true);
        factory.setCommonErrorHandler(errorHandler);
        return factory;
    }
}
```

Put `InventoryConsumerTest` in `src/test/java/com/example/inventory`. Its producer is separate from the application’s dead-letter producer. Awaitility, a library for polling assertions up to a deadline, waits for the group offset to reach the last published record plus one. Because no other writer or consumer group member participates in these tests, equality is a meaningful assertion. The group offset gives the test a point after which it can inspect the outcome without guessing how long processing took.

```java
package com.example.inventory;

import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.AdminClientConfig;
import org.apache.kafka.clients.admin.NewTopic;
import org.apache.kafka.clients.admin.OffsetSpec;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;
import org.junit.jupiter.api.Test;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.kafka.support.KafkaHeaders;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.kafka.KafkaContainer;
import org.testcontainers.utility.DockerImageName;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

@Testcontainers
class InventoryConsumerTest {
    private static final String SKU = "SKU-7";
    private static final Duration WAIT = Duration.ofSeconds(30);

    @Container
    static final KafkaContainer KAFKA =
            new KafkaContainer(DockerImageName.parse("apache/kafka:4.4.0"));

    @Test
    void duplicatePublicationDoesNotAddAnotherReservation() throws Exception {
        try (var admin = admin(); var producer = producer()) {
            var names = createTopics(admin);
            var original = send(producer, names, "reservation-42");
            var duplicate = send(producer, names, "reservation-42");
            var following = send(producer, names, "reservation-43");
            assertThat(duplicate.offset()).isGreaterThan(original.offset());

            try (var application = start(names)) {
                awaitCommit(admin, names, following);
                assertThat(reservations(application))
                        .containsExactlyInAnyOrder("reservation-42", "reservation-43");

                var deadLetterPartition = new TopicPartition(names.deadLetterTopic(), 0);
                var logEnd = admin.listOffsets(Map.of(deadLetterPartition, OffsetSpec.latest()))
                        .partitionResult(deadLetterPartition).get(5, TimeUnit.SECONDS);
                assertThat(logEnd.offset()).isZero(); // The duplicate was not sent to recovery.
            }
        }
    }

    @Test
    void invalidRecordIsRoutedAndTheNextRecordIsApplied() throws Exception {
        try (var admin = admin(); var producer = producer()) {
            var names = createTopics(admin);
            var rejected = send(producer, names, "");
            var following = send(producer, names, "reservation-44");

            try (var application = start(names)) {
                awaitCommit(admin, names, following);
                assertThat(reservations(application)).containsExactly("reservation-44");

                var deadLetter = readDeadLetter(names);
                assertThat(deadLetter.key()).isEqualTo(SKU);
                assertThat(deadLetter.value()).isEmpty();
                var sourceOffset = deadLetter.headers().lastHeader(KafkaHeaders.DLT_ORIGINAL_OFFSET);
                assertThat(sourceOffset).isNotNull();
                assertThat(ByteBuffer.wrap(sourceOffset.value()).getLong())
                        .isEqualTo(rejected.offset());
            }
        }
    }

    @Test
    void replacementResumesFromTheGroupsCheckpoint() throws Exception {
        try (var admin = admin(); var producer = producer()) {
            var names = createTopics(admin);
            var beforeRestart = send(producer, names, "reservation-42");

            try (var first = start(names)) {
                awaitCommit(admin, names, beforeRestart);
                assertThat(reservations(first)).containsExactly("reservation-42");
            }

            var afterRestart = send(producer, names, "reservation-43");
            try (var replacement = start(names)) { // Same group, fresh application state.
                awaitCommit(admin, names, afterRestart);
                assertThat(reservations(replacement)).containsExactly("reservation-43");
            }
        }
    }

    private static TestNames createTopics(Admin admin) throws Exception {
        var suffix = UUID.randomUUID().toString();
        var names = new TestNames("inventory.reserved." + suffix, "inventory-" + suffix);
        admin.createTopics(List.of(
                new NewTopic(names.topic(), 1, (short) 1),
                new NewTopic(names.deadLetterTopic(), 1, (short) 1)))
                .all().get(15, TimeUnit.SECONDS);
        return names;
    }

    private static ConfigurableApplicationContext start(TestNames names) {
        return new SpringApplicationBuilder(InventoryApplication.class)
                .web(WebApplicationType.NONE)
                .run("--spring.kafka.bootstrap-servers=" + KAFKA.getBootstrapServers(),
                        "--inventory.topic=" + names.topic(),
                        "--inventory.group=" + names.group());
    }

    private static Admin admin() {
        return Admin.create(Map.of(
                AdminClientConfig.BOOTSTRAP_SERVERS_CONFIG, KAFKA.getBootstrapServers()));
    }

    private static KafkaProducer<String, String> producer() {
        return new KafkaProducer<>(Map.of(
                ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, KAFKA.getBootstrapServers(),
                ProducerConfig.ACKS_CONFIG, "all"),
                new StringSerializer(), new StringSerializer());
    }

    private static RecordMetadata send(KafkaProducer<String, String> producer,
            TestNames names, String reservationId) throws Exception {
        return producer.send(new ProducerRecord<>(names.topic(), 0, SKU, reservationId))
                .get(10, TimeUnit.SECONDS);
    }

    private static Set<String> reservations(ConfigurableApplicationContext application) {
        return application.getBean(InventoryProjection.class).reservationsFor(SKU);
    }

    private static void awaitCommit(Admin admin, TestNames names, RecordMetadata last) {
        var partition = new TopicPartition(last.topic(), last.partition());
        await().alias("checkpoint for " + names.group() + " on " + partition)
                .atMost(WAIT).untilAsserted(() -> {
                    var offsets = admin.listConsumerGroupOffsets(names.group())
                            .partitionsToOffsetAndMetadata().get(5, TimeUnit.SECONDS);
                    assertThat(offsets).containsKey(partition);
                    assertThat(offsets.get(partition).offset()).isEqualTo(last.offset() + 1);
                });
    }

    private static ConsumerRecord<String, String> readDeadLetter(TestNames names) {
        var partition = new TopicPartition(names.deadLetterTopic(), 0);
        try (var reader = new KafkaConsumer<>(Map.of(
                ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, KAFKA.getBootstrapServers(),
                ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false),
                new StringDeserializer(), new StringDeserializer())) {
            reader.assign(List.of(partition)); // Inspect without joining the application group.
            reader.seekToBeginning(List.of(partition));
            long deadline = System.nanoTime() + WAIT.toNanos();
            while (System.nanoTime() - deadline < 0) {
                var records = reader.poll(Duration.ofMillis(250)).records(partition);
                if (!records.isEmpty()) {
                    return records.getFirst();
                }
            }
        }
        throw new AssertionError("No dead letter on " + partition);
    }

    private record TestNames(String topic, String group) {
        String deadLetterTopic() {
            return topic + ".dlt";
        }
    }
}
```

The duplicate test proves that two distinct source records with the same reservation identity do not create two reservations. It does not recreate a crash. The recovery test proves routing and subsequent progress, not the exact number of listener calls. The restart test proves resume behavior after a **confirmed** commit. Publishing `reservation-43` while the application is down makes the last case discriminating: starting from the beginning would show both IDs, while starting at the end would miss the new one.

**Key points**
- Share broker startup cost, not topic and group history.
- Preload records when startup position is part of the test.
- Check both the recovered record and the valid record that followed it.

## Under the Hood

At application startup, `@EnableKafka` installs the infrastructure that reads `@KafkaListener`. `KafkaListenerAnnotationBeanPostProcessor` inspects initialized beans for annotated methods. For `InventoryListener.onReservation`, it creates a `MethodKafkaListenerEndpoint`: a description of the method, the resolved topic and group, and how to invoke the target. The annotation describes a subscription; it does not open a connection or read a record.

Spring registers the endpoint with `KafkaListenerEndpointRegistry`. The registry uses `ConcurrentKafkaListenerContainerFactory` to create a `ConcurrentMessageListenerContainer`. With one consumer, that container has one `KafkaMessageListenerContainer` doing the reading. As the registry starts its containers during the application lifecycle, `DefaultKafkaConsumerFactory` supplies the Kafka client. The child container runs its poll loop on a listener thread. Returning from `SpringApplicationBuilder.run` is not a promise that the group already has an assignment.

The successful path for one preloaded reservation looks like this:

```mermaid
sequenceDiagram
    participant T as Test
    participant P as Producer
    participant B as Broker
    participant C as Container
    participant L as Listener
    T->>P: Send reservation
    P->>B: Produce to partition 0
    B-->>P: Return append result
    P-->>T: Complete send future
    T->>C: Start application
    C->>B: Join consumer group
    B-->>C: Return partition assignment
    C->>B: Fetch partition 0
    B-->>C: Return record batch
    C->>L: Invoke with record
    L-->>C: Return after updating view
    C->>B: Commit next offset
    B-->>C: Confirm commit
    T->>B: Read checkpoint via Admin
    B-->>T: Return committed offset
```
1. **Test** calls `KafkaProducer.send` on **Producer**. The producer serializes the key and value and queues the record for its sender thread.
2. **Producer** sends a produce request to **Broker** for partition `0`. **Broker** appends the record and returns the append result. **Producer** completes the future, giving **Test** the offset.
3. **Test** starts the application, which starts **Container**. Its client finds the group coordinator, the **Broker** role that manages the group, and obtains a partition assignment through it. This exchange takes multiple protocol operations; starting the container is not the assignment.
4. **Container** reads through `KafkaConsumer.poll`. The client fetches from **Broker** and hands batches of available records to the poll loop. Assignment determines what the client can fetch; the starting offset determines where it begins.
5. **Container** dispatches a record from the batch to **Listener**. Spring’s `RecordMessagingMessageListenerAdapter` bridges the Kafka record and the annotated method. **Listener** updates the view and returns on the listener thread.
6. **Container** commits the next offset to **Broker** using `KafkaConsumer.commitSync` in this configuration. **Broker** confirms the commit. This is a group checkpoint, not a confirmation from the inventory store.
7. **Test** uses `Admin` to ask **Broker** for the checkpoint. The diagram shows the successful observation; an earlier query can see no commit or an older offset and must not pass the assertion.

Two positions matter here. The consumer’s *position* is where its next read proceeds; polling can move it ahead when records have already been handed to the container but are still waiting for their callbacks. The *committed offset* is the broker-side checkpoint. The broker stores group offsets in the internal `__consumer_offsets` topic, keyed by group, topic, and partition. The test reads that saved checkpoint, not the client’s local position.

For an assigned partition, a usable committed offset wins over `auto.offset.reset`. The `earliest` policy applies when there is no valid checkpoint, for example when the group is new or the old position no longer exists in the retained log. That is why the first application reads the preloaded record and the replacement does not reread it. The test does not call `seek` on the application’s consumer to manufacture either result.

A thrown exception takes a different path. The container calls `DefaultErrorHandler` instead of treating the callback as successful. For this record listener, the default seek-based handling lets the consumer read failed and unprocessed records again as appropriate. When the backoff is exhausted, `DeadLetterPublishingRecoverer` sends through `KafkaTemplate` and includes the original offset in a header. With send-result checking enabled, a failed publication can fail recovery rather than being treated as a handled record. With successful recovery and acknowledgment after handling enabled, the container can progress past the failed record. Recovery publication and source offset commit are still two separate operations.

### See It Yourself

Temporarily add the following to `src/main/resources/application.yml`. Set a breakpoint at `InventoryListener.onReservation` and another just after `awaitCommit` in the test. At the first, inspect the record’s partition and offset. At the second, suspend only the test thread so the live consumer can keep polling while you query its group.

```yaml
logging:
  level:
    org.springframework.kafka.listener: DEBUG
```

From a Kafka distribution on the host, set `KAFKA_BOOTSTRAP_SERVERS` to the test container’s bootstrap address and `KAFKA_GROUP` to the current `names.group()` value. Then run:

```bash
bin/kafka-consumer-groups.sh \
  --bootstrap-server "$KAFKA_BOOTSTRAP_SERVERS" \
  --describe --group "$KAFKA_GROUP"
```

Read `CURRENT-OFFSET` as the group checkpoint and `LOG-END-OFFSET` as the partition’s end position. In this isolated test, after the tail record commits, the two match. That says the group caught up, not that the reservations are correct. The projection assertion is still necessary.

**Key points**
- Startup builds and starts the container; polling obtains assignments and records.
- The listener thread processes records, while the broker stores the committed group checkpoint.
- `earliest` is a fallback for a missing or unusable checkpoint, not a rewind.

## Failure Windows and Flaky Tests

Never use elapsed time as proof that another thread reached a line of code. A bounded polling wait succeeds on the first check that observes the effect and times out if no check observes it by the deadline. A bounded wait on a commit answers a different question: whether the group saved its place. Choose the condition that matches the claim.

```java
package com.example.inventory;

import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;

final class InventoryTimingExamples {
    static void wrong(InventoryProjection projection) throws InterruptedException {
        Thread.sleep(500); // This waits for time, not for the listener.
        assertThat(projection.reservationsFor("SKU-7")).contains("reservation-42");
    }

    static void right(InventoryProjection projection) {
        await().alias("reservation-42 applied").atMost(Duration.ofSeconds(30))
                .untilAsserted(() -> assertThat(projection.reservationsFor("SKU-7"))
                        .contains("reservation-42")); // Wait for the claimed effect.
    }
}
```

In production, replace the in-memory set with a durable write. The difficult window opens after that write succeeds but before Kafka saves the group offset. This is one source of *at-least-once processing*: a record that already produced an effect can be delivered again. Committing first merely reverses the risk. If the process stops after the commit but before the write, the replacement can skip a reservation that was never applied.

Assume the record remains retained, the same group has a usable checkpoint at or before the record, and no other consumer advances that checkpoint.

```mermaid
flowchart TD
    A["Listener receives reservation"] --> B["Database commits reservation"]
    B --> C{"Checkpoint advanced past the record?"}
    C -->|Yes| D["Replacement resumes after record"]
    C -->|No: process stops first| E["Replacement resumes at old checkpoint and rereads record"]
    E -->|Deduplicated database write| F["Database keeps one reservation"]
```
1. The listener writes the reservation and the database commits it.
2. The Kafka checkpoint advances separately from the database commit.
3. If the checkpoint advances past the record, the replacement resumes after it using the same group.
4. If the process stops first, the replacement resumes from the old checkpoint and rereads the retained record. Without a usable checkpoint, the reset policy determines where the replacement starts.
5. On replay, the database keeps one reservation if the write makes the projection update conditional on inserting a new reservation identity.

For a durable projection that counts reservations, update the count only when a new reservation ID is inserted. An unconditional write such as `UPDATE inventory_projection SET reservation_count = reservation_count + 1 WHERE sku = 'SKU-7';` increments again on replay. Use a unique key on the identity and make the count change depend on that insert in the same statement:

```sql
CREATE TABLE inventory_projection (
    sku text PRIMARY KEY,
    reservation_count bigint NOT NULL
);

CREATE TABLE applied_inventory_reservations (
    sku text NOT NULL,
    reservation_id text NOT NULL,
    PRIMARY KEY (sku, reservation_id)
);

WITH new_reservation AS (
    INSERT INTO applied_inventory_reservations (sku, reservation_id)
    VALUES ('SKU-7', 'reservation-42')
    ON CONFLICT (sku, reservation_id) DO NOTHING -- A replay yields no row.
    RETURNING sku
)
INSERT INTO inventory_projection (sku, reservation_count)
SELECT sku, 1 FROM new_reservation
ON CONFLICT (sku) DO UPDATE
SET reservation_count = inventory_projection.reservation_count + 1;
```

Run the write twice for the same identity and assert that the count remains `1`. To test the actual crash window, use a persistent store and a controlled stop after the database commit but before the listener returns. Restart with the same topic and group, observe the same source offset being delivered again, and verify the count and new checkpoint. Publishing the same identity twice is cheaper and useful, but exercises two source offsets rather than redelivery of one offset.

Under load, the listener thread may spend time on database writes, retry delays, dead-letter publication, and synchronous offset commits before it can poll again. A large batch of individually reasonable calls can exhaust `max.poll.interval.ms`, the allowed interval between polls. The group can then reassign work, leaving another member to resume from the last committed position. When investigating this failure, look at the time to process a polled batch, not only the latency of one record. Reducing `max.poll.records` can limit work between polls; it does not fix a single callback that waits indefinitely.

**Key points**
- Wait on an observable outcome, never a fixed sleep.
- A durable write before an offset commit creates a replay window.
- Slow processing and recovery both consume time between polls.

## What Kafka Consumer Testing Is NOT

```mermaid
flowchart LR
    A["Passing consumer suite"] --> B["Broker and listener work together"]
    A --> C["Separate questions remain"]
    C --> D["Listener decision coverage"]
    C --> E["Replica failover"]
    C --> F["Crash-safe external writes"]
```
1. A **Passing consumer suite** shows that **Broker and listener work together** for the tested inputs and configuration.
2. **Separate questions remain** because the fixture cannot isolate every rule or reproduce every infrastructure failure.
3. **Listener decision coverage** asks whether the application handles its domain inputs correctly, independent of Kafka.
4. **Replica failover** asks whether the topic stays available or retains acknowledged records when a broker is lost.
5. **Crash-safe external writes** asks whether storage effects remain correct when the process stops partway through handling a record.

### Not a Listener Unit Test

Call the domain code directly to cover invalid input, identity collisions, and other business rules. These cases do not each need Docker. Keep one broker-backed invalid record because it crosses a different boundary: it verifies that a thrown exception reaches the configured recovery path, that Kafka receives the dead letter, and that a later valid record still applies.

### Not a Cluster Failover Test

This fixture has one broker and one copy of each partition. `acks=all` asks for acknowledgment from the replicas currently in sync; in this fixture there is just one. A passing test does not show how a replicated partition behaves when its leader is lost. Use replicated partitions on multiple brokers to test failover. Kafka guarantees order within a partition, not across partitions; if the application imposes a global order, test that application mechanism separately.

### Not an Exactly-Once Guarantee

*Exactly-once* must name the boundary where the effect occurs. A Kafka transaction can make Kafka output records and consumed offsets commit together; it does not make a separate PostgreSQL write part of that commit. Nor does this sample prove that only one dead letter can ever be published: a crash after publishing the copy but before committing the source offset can repeat recovery. Treat the original topic, partition, and offset as useful identifiers when investigating repeated dead letters.

**Key points**
- Use unit tests for decision coverage and broker tests for protocol and wiring behavior.
- One broker cannot prove replication or failover behavior.
- State exactly which effects a transaction covers.

## Putting It All Together

Start with the failure you would want the test to catch. For “a replacement reread confirmed work,” establish a committed checkpoint, close the first application, append a record while it is down, and start the replacement in the same group. For “an invalid reservation blocked the warehouse,” put a valid record after the invalid one on the same partition. Inspect both the dead letter and the later reservation. A test that stops at the first failure signal cannot tell you whether the stream moved on.

```mermaid
flowchart LR
    A["Choose initial group state"] --> B["Send a controlled sequence"]
    B --> C["Observe the claimed outcome"]
    C --> D["Check checkpoint if relevant"]
    D --> E["Close the fixture"]
```
1. **Choose initial group state** means using a new group for isolation or deliberately reusing one to test resume behavior.
2. **Send a controlled sequence** means publishing to known partitions and keeping the offsets the producer returns.
3. **Observe the claimed outcome** means waiting for the projection, matching dead letter, or replacement behavior that answers the test’s question.
4. **Check checkpoint if relevant** means querying the broker for the group’s saved next offset, not inferring it from application state.
5. **Close the fixture** means stopping the listener and closing clients before the class-level broker is removed.

Run the focused suite with Docker running and Maven using Java 25:

```bash
mvn -Dtest=InventoryConsumerTest test
```

When you need to test a *rebalance*, a reassignment of partitions among group members, extend the fixture to two partitions and two running application instances in the same group. Verify ownership before stopping one member, then verify that the surviving member takes over the departed member’s partition. Publish a new record to that partition and check its effect and checkpoint. To inspect ownership while the test is running:

```bash
bin/kafka-consumer-groups.sh \
  --bootstrap-server "$KAFKA_BOOTSTRAP_SERVERS" \
  --describe --group "$KAFKA_GROUP" --members --verbose
```

Do not assert which instance wins the first assignment unless the assignment policy is itself under test. Assert the invariant the warehouse needs: every partition that should make progress does, and reassigning one does not create an extra reservation.

**Key points**
- Set up the initial group state and record order explicitly.
- Assert the application outcome and the broker checkpoint when the claim requires both.
- Expand the fixture only when the behavior requires more partitions, members, or brokers.
