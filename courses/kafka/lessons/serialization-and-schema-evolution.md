# Serialization and Schema Evolution

On Monday, `checkout` publishes an `OrderPlaced` event, a message that records a completed checkout. The `fulfillment` service reads it to start packing. Both services agree that `orderId` is text and `totalCents` is a whole number of cents. Neither service has to know how the other represents an order in memory.

On Tuesday, `checkout` starts adding `salesChannel` so a new reporting service can distinguish web orders from store orders. The deployment succeeds. Then the old `fulfillment` reader rejects the unfamiliar field. It can still connect to Kafka and fetch records; it just cannot turn the new record into an order it understands.

Rolling back `checkout` stops it from writing more of those records. It does not change the records already stored in Kafka. And after the reader is upgraded, it still has to handle Monday’s records, which contain no `salesChannel`. The new reader needs a deliberate answer for what that absence means.

The team changes the rollout: it first ships readers that accept the new field and handle its absence as `UNKNOWN`. Then it starts writing the field. It tests both directions using the actual bytes the two service versions exchange, rather than assuming that matching Java class names mean matching messages.

**Serialization turns in-memory values into bytes and deserialization turns them back; schema evolution changes the agreed structure and meaning of those bytes without breaking the readers and writers that must coexist.**

## The Contract Is in the Bytes

Kafka transports records. A record has a key, a value, and optional headers, which are named pieces of metadata. For this lesson, the key is the order ID encoded as UTF-8 text, and the value is a JSON object encoded as UTF-8. The value’s **schema** is the contract for its field names, types, and meanings. That contract exists even if you never write a formal schema file.

```mermaid
flowchart LR
    W["checkout writer"] --> K["Order ID key"]
    W --> V["OrderPlaced JSON value"]
    K --> R["Kafka record"]
    V --> R
    R --> F["fulfillment reader"]
    R --> P["reporting reader"]
```

1. The `checkout writer` encodes the order ID as the `Order ID key`. It uses the same key encoding before and after the value changes.
2. The `checkout writer` independently encodes the event fields as the `OrderPlaced JSON value`. This is the part that gains `salesChannel`.
3. The `Order ID key` and `OrderPlaced JSON value` become the key and value of one `Kafka record`. Kafka stores the bytes; it does not interpret the JSON fields.
4. The `fulfillment reader` uses those bytes to make a packing decision. It needs the ID and total but does not need the channel.
5. The `reporting reader` uses the same stored record for a different purpose. It needs to distinguish a known channel from one that was never recorded.

A **writer** creates the bytes; a **reader** interprets bytes it receives. Backward compatibility means a new reader can read old data. Forward compatibility means an old reader can read new data. Full compatibility requires both directions for the versions you compare. It does not automatically cover every version ever shipped: if replay can reach six months of retained events, comparing only the last two releases is not enough.

For `OrderPlaced`, `orderId` remains nonblank text and `totalCents` remains a nonnegative integer in cents. `salesChannel` is optional during the transition. A missing field is not evidence of a web order, so the reader uses `UNKNOWN`. Keep that fallback distinct from an explicit `WEB` in reports. Otherwise the parser succeeds while historical reporting becomes wrong.

Keep key evolution separate. Changing the value does not require changing the key. A change from the bytes for `O-1042` to the bytes for the JSON string `"O-1042"` changes the key, even though both decode to the same text in Java. Key bytes can affect partition selection and identify which records belong to the same key on a compacted topic, where Kafka can discard older values for that key. A value-compatible change tells you nothing about those effects.

**Key points**
- Compatibility is a property of a writer, a reader, and the bytes between them.
- New readers need a meaningful way to interpret old records.
- Evolve value fields independently of the key encoding.

## Make Compatibility Executable

Use two fixtures from adjacent releases to make the change concrete. A **fixture** is a fixed input you keep for a repeatable check. The first record is from before `checkout` knew the channel; the second is from after it started recording it. Both use the key `O-1042`.

```json
{"orderId":"O-1042","totalCents":2599}
```

```json
{"orderId":"O-1042","totalCents":2599,"salesChannel":"WEB"}
```

The wrong reader assumes that the writer will never send a field outside its Java record definition. Here that rule is explicit, so the test does not depend on a Jackson default. `FAIL_ON_TRAILING_TOKENS` is a separate check: it rejects a valid object followed by additional JSON content.

```java
package com.example.orders;

import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.json.JsonMapper;

public final class StrictOrderPlacedReader {
    private final JsonMapper mapper = JsonMapper.builder()
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES) // Rejects salesChannel.
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .build();

    public record OrderPlacedV1(String orderId, long totalCents) {}

    public OrderPlacedV1 read(byte[] value) {
        return mapper.readValue(value, OrderPlacedV1.class);
    }
}
```

The compatible reader checks the fields it owns without rejecting every field it does not recognize. It reads a JSON tree, an in-memory representation of objects and their values, so it can check JSON types before converting them to Java types. That keeps a numeric string such as `"2599"` from silently becoming an integer. The same class writes the new form for the producer.

```java
package com.example.orders;

import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

public final class OrderPlacedJson {
    private final JsonMapper mapper = JsonMapper.builder()
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .build();

    public record OrderPlaced(String orderId, long totalCents, String salesChannel) {
        public OrderPlaced {
            if (orderId == null || orderId.isBlank() || totalCents < 0) {
                throw new IllegalArgumentException("Invalid order ID or total");
            }
            if (salesChannel == null || salesChannel.isBlank()) {
                throw new IllegalArgumentException("Invalid sales channel");
            }
        }
    }

    public byte[] write(OrderPlaced event) {
        return mapper.writeValueAsBytes(event);
    }

    public OrderPlaced read(byte[] value) {
        JsonNode root = mapper.readTree(value);
        if (root == null || !root.isObject()) {
            throw new IllegalArgumentException("Expected an OrderPlaced object");
        }

        JsonNode orderId = root.get("orderId");
        JsonNode totalCents = root.get("totalCents");
        JsonNode salesChannel = root.get("salesChannel");

        if (orderId == null || !orderId.isTextual()) {
            throw new IllegalArgumentException("Expected a text orderId");
        }
        if (totalCents == null || !totalCents.isIntegralNumber()
                || !totalCents.canConvertToLong()) {
            throw new IllegalArgumentException("Expected an integer totalCents");
        }
        if (salesChannel != null && !salesChannel.isTextual()) {
            throw new IllegalArgumentException("Expected a text salesChannel");
        }

        String channel = salesChannel == null
                ? "UNKNOWN" // Older producers did not record a channel.
                : salesChannel.asText();
        return new OrderPlaced(orderId.asText(), totalCents.asLong(), channel);
    }
}
```

This reader treats omission and explicit JSON `null` differently. Omission is expected from old writers. A `salesChannel` node containing JSON `null` fails the type check. By default, Jackson's tree reader keeps the last occurrence of a duplicate property, so an earlier null can be overwritten. Enable `FAIL_ON_READING_DUP_TREE_KEY` if duplicate properties must be rejected. Decide that rule before rollout; otherwise two readers may count the same order differently. The reader preserves unfamiliar nonblank channel strings so adding a channel does not itself cause a decoding failure. A report that uses a fixed list of channel buckets still needs a rule for those unfamiliar values.

```mermaid
flowchart TD
    B["Stored JSON bytes"] --> O{"Valid JSON object?"}
    O -->|No| X["Reject record"]
    O -->|Yes| V{"Required fields, types, and long range valid?"}
    V -->|No| X
    V -->|Yes| C{"salesChannel present?"}
    C -->|No| U["Use UNKNOWN"]
    C -->|Yes| S["Keep channel text"]
    U --> E{"Build OrderPlaced: constructor checks pass?"}
    S --> E
    E -->|No| X
    E -->|Yes| R["Return validated OrderPlaced"]
```

1. The reader takes `Stored JSON bytes` and checks `Valid JSON object?`. Malformed JSON, trailing content, or a top-level value other than an object takes the `Reject record` path.
2. `Required fields, types, and long range valid?` rejects missing required fields, incorrect node types, and totals outside the Java `long` range.
3. `salesChannel present?` distinguishes an absent property from a present one in the parsed tree. A JSON null node has already failed the type check.
4. `Use UNKNOWN` supplies a value for an omitted channel. `Keep channel text` passes through a present string.
5. Both paths reach `Build OrderPlaced: constructor checks pass?`. The constructor rejects a blank order ID, a negative total, or a blank channel. Only a successful construction reaches `Return validated OrderPlaced`.

The following tests need no broker. Put them on the producer and reader release path so a change to either side can fail before deployment. The legacy fixture is literal text on purpose. If a new writer generated the supposed old fixture at test time, both sides could drift together while the test kept passing.

```java
package com.example.orders;

import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.exc.UnrecognizedPropertyException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class OrderPlacedJsonTest {
    private static final byte[] LEGACY = """
            {"orderId":"O-1042","totalCents":2599}
            """.getBytes(StandardCharsets.UTF_8);

    private final OrderPlacedJson codec = new OrderPlacedJson();

    @Test
    void newReaderAcceptsOldBytes() {
        assertEquals(new OrderPlacedJson.OrderPlaced("O-1042", 2599, "UNKNOWN"),
                codec.read(LEGACY));
    }

    @Test
    void strictOldReaderRejectsNewBytes() {
        StrictOrderPlacedReader oldReader = new StrictOrderPlacedReader();
        assertEquals(2599L, oldReader.read(LEGACY).totalCents());

        byte[] current = codec.write(
                new OrderPlacedJson.OrderPlaced("O-1042", 2599, "WEB"));
        assertThrows(UnrecognizedPropertyException.class, () -> oldReader.read(current));
        assertEquals("WEB", codec.read(current).salesChannel());
    }

    @Test
    void absenceDoesNotMeanExplicitNull() {
        byte[] explicitNull = """
                {"orderId":"O-1042","totalCents":2599,"salesChannel":null}
                """.getBytes(StandardCharsets.UTF_8);

        assertThrows(IllegalArgumentException.class, () -> codec.read(explicitNull));
    }

    @Test
    void numericTextIsNotAnInteger() {
        byte[] numericText = """
                {"orderId":"O-1042","totalCents":"2599"}
                """.getBytes(StandardCharsets.UTF_8);

        assertThrows(IllegalArgumentException.class, () -> codec.read(numericText));
    }
}
```

The strict-reader test documents a failed forward-compatibility check, not a property you want to preserve in production. Before switching the writer on, run the same new bytes against the actual reader builds you intend to keep deployed. The useful assertion is what each reader does with the event, not merely whether it returns an object.

**Key points**
- Keep literal historical bytes so writer and reader changes cannot conceal each other.
- Be tolerant of unknown fields, not of incorrect types or broken business rules.
- Check each supported writer-to-reader direction against the actual reader behavior.

## Under the Hood

Connect the JSON codec to the native Kafka client using `StringSerializer` for the key and `ByteArraySerializer` for the value. A **serializer** implements Kafka’s `Serializer` interface and returns bytes. Here the application calls Jackson itself to encode the value. The Kafka value serializer receives an existing `byte[]`; it does not turn that array into JSON again. The matching consumer uses `StringDeserializer` and `ByteArrayDeserializer`, leaving JSON decoding to application code after `poll`.

This command-line Java smoke test uses those exact boundaries. It writes one record to an existing development topic and waits for the send result, then reads from the beginning with an isolated group. Use a fresh topic or a unique order ID per run so an earlier record cannot satisfy the check. This is a wire-format exercise, not a consumer loop to copy into a service.

```java
package com.example.orders;

import java.time.Duration;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.common.serialization.ByteArrayDeserializer;
import org.apache.kafka.common.serialization.ByteArraySerializer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

public final class OrderPlacedWireCheck {
    public static void main(String[] args) throws Exception {
        String bootstrapServers = args[0];
        String topic = args[1];
        String orderId = "O-" + UUID.randomUUID();
        OrderPlacedJson codec = new OrderPlacedJson();

        Properties producerConfig = new Properties();
        producerConfig.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers);
        producerConfig.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        producerConfig.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, ByteArraySerializer.class);

        try (KafkaProducer<String, byte[]> producer = new KafkaProducer<>(producerConfig)) {
            byte[] value = codec.write(new OrderPlacedJson.OrderPlaced(orderId, 2599, "WEB"));
            producer.send(new ProducerRecord<>(topic, orderId, value))
                    .get(15, TimeUnit.SECONDS);
        }

        Properties consumerConfig = new Properties();
        consumerConfig.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers);
        consumerConfig.put(ConsumerConfig.GROUP_ID_CONFIG, "wire-check-" + UUID.randomUUID());
        consumerConfig.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class);
        consumerConfig.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG,
                ByteArrayDeserializer.class); // Leave JSON decoding outside poll.
        consumerConfig.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        consumerConfig.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false);

        try (KafkaConsumer<String, byte[]> consumer = new KafkaConsumer<>(consumerConfig)) {
            consumer.subscribe(java.util.List.of(topic));
            long deadline = System.nanoTime() + Duration.ofSeconds(15).toNanos();
            while (System.nanoTime() - deadline < 0) {
                for (var record : consumer.poll(Duration.ofMillis(500))) {
                    if (orderId.equals(record.key())) {
                        var event = codec.read(record.value());
                        if (!orderId.equals(event.orderId()) || event.totalCents() != 2599
                                || !"WEB".equals(event.salesChannel())) {
                            throw new IllegalStateException("Unexpected event: " + event);
                        }
                        return;
                    }
                }
            }
        }
        throw new IllegalStateException("Did not read the order before the deadline");
    }
}
```

```mermaid
sequenceDiagram
    participant A as Checkout
    participant P as Producer
    participant B as Broker
    participant C as Consumer
    participant F as Fulfillment
    A->>A: Encode JSON with Jackson
    A->>P: Send key and value
    P->>P: Serialize and append to batch
    P->>B: Send produce request
    B->>B: Append record batch
    B-->>P: Return produce response (acks=all in this example)
    F->>C: Poll for records
    C->>B: Request record data
    B-->>C: Return record batches
    C->>C: Deserialize key and value
    C-->>F: Return consumer records
    F->>F: Decode and validate JSON
```

1. `Checkout` calls Jackson on the calling thread. `JsonMapper.writeValueAsBytes` creates the JSON value before the Kafka producer sees the record. A Jackson failure at this point never enters Kafka’s batching path.
2. `Checkout` passes a `ProducerRecord` to `Producer`. The record carries the topic, the order ID as a Java `String`, and the JSON value as a `byte[]`.
3. `Producer` calls the configured serializers and appends the encoded record to a partition’s batch through `RecordAccumulator`. Metadata must be available to select the partition; the append also needs buffer space. These steps are on the caller’s path, not deferred to the network thread.
4. `Producer` has a background `Sender` that drains ready batches and sends a produce request to `Broker`. Separating these steps lets multiple sends share a request instead of requiring one network round trip per event.
5. `Broker` appends the record batch to the partition log. It parses Kafka’s record format, not the application’s `OrderPlaced` schema.
6. With the smoke test’s default `acks=all`, `Broker` returns a produce response, and on the successful path shown, `Producer` completes the send result after processing it. With `acks=0`, there is no broker acknowledgment, so successful completion does not confirm an append. In the smoke test, `get` waits for the send result, not for `Fulfillment` to read the order.
7. `Fulfillment` calls `poll` on `Consumer`. A poll can return records that the client has already fetched. The diagram follows the case where the client needs data from the broker.
8. `Consumer` requests data from `Broker` at its fetch position, a location in the partition log. No JSON schema is needed to ask for that data.
9. `Broker` returns record batches. There can be multiple values in a batch, and values in the same partition can come from different writer versions.
10. `Consumer` applies `StringDeserializer` to the key and `ByteArrayDeserializer` to the value as it prepares records for the poll result. The latter returns bytes without interpreting their JSON.
11. `Consumer` hands `Fulfillment` the `ConsumerRecord` objects returned by `poll`. Each carries the key and value plus the topic, partition, and offset; the offset gives the record’s position within its partition.
12. `Fulfillment` invokes `OrderPlacedJson.read` on those bytes. That is where Jackson builds the tree, the reader applies its field rules, and an omitted channel becomes `UNKNOWN`.

At startup, the producer and consumer instantiate and configure their serializers and deserializers from the class settings. Each `OrderPlacedJson` builds its mapper once. At run time, each write creates a value byte array and each read builds a new JSON tree. The producer accumulator holds partition-specific batches; it does not hold parsed order objects. The Kafka client can also hold fetched batches before it returns records to application code. None of these structures is a registry of `OrderPlaced` versions.

The thread boundary matters under load. `send` does not move Jackson encoding or the Kafka serializer calls to `Sender`. On the consumer side, decoding after `poll` makes it clear which application thread pays for the JSON tree and validation. In this example that is the same thread that calls `poll`. Slow decoding lengthens the time before the next poll, even when the broker is healthy.

### See It Yourself

Put a breakpoint on `OrderPlacedJson.write`, step out to `OrderPlacedWireCheck.main`, then step into the subsequent `KafkaProducer.send` call. Then break on `RecordAccumulator.append` and inspect the encoded key and value. On the consumer side, break on the call to `codec.read`: the `ConsumerRecord` already has its topic, partition, offset, and raw value. On a fresh development topic, set `orderId` to `O-1042`, send the literal legacy fixture as the value, and change the channel assertion to expect `UNKNOWN`. You can watch the batch path stay the same while only the application’s interpretation changes.

**Key points**
- The producer caller encodes and queues bytes; `Sender` handles the network send.
- Kafka stores record batches without interpreting application JSON fields.
- Decoding after `poll` lets the application inspect record metadata before parsing fails.

## Production: Rollouts, Costs, and Failures

For this change, roll out the tolerant reader first. Inventory consumers by deployment, not by repository. A reporting job that starts once a day and a replay tool run only during incidents are still readers. If you cannot upgrade all required readers before writing the new field, postpone the writer change or plan a separate contract and migration. A successful deployment of the main service says nothing about an old batch job.

```mermaid
flowchart TD
    A["Run fixture checks"] --> B["Deploy tolerant readers"]
    B --> C{"All required readers ready?"}
    C -->|No| D["Keep legacy writer"]
    D --> B
    C -->|Yes| E["Enable new writer"]
    E --> F["Observe decoding and reports"]
    F --> G["Keep legacy fixtures for replay"]
```

1. `Run fixture checks` exercises retained examples and the bytes the new writer will produce. Confirm the meaning of `UNKNOWN`, not just successful parsing.
2. `Deploy tolerant readers` updates the services and tools that need to read the topic while the legacy writer still produces the old form.
3. `All required readers ready?` is the release gate. The `No` path goes to `Keep legacy writer`; finish the outstanding reader deployments and return to `Deploy tolerant readers`.
4. The `Yes` path goes to `Enable new writer`. Now old and new records can coexist on the same partition, and the deployed readers can handle both.
5. `Observe decoding and reports` checks that failures stay within expectations and that reporting separates genuinely known channels from missing historical data.
6. `Keep legacy fixtures for replay` means you continue testing old bytes for as long as a supported reader might encounter them, including through archived data if it can be replayed.

A **poison record** is a record that repeatedly fails processing for a given reader. Retrying the same bytes with the same strict parser will not make `salesChannel` disappear. Differentiate a malformed value from a transient failure, such as an unavailable service called after parsing. Record the topic, partition, offset, and a bounded reason for a decoding failure. Do not dump complete order payloads into general logs. Decide whether failure stops processing for that partition or moves the record into a controlled quarantine for investigation. If you quarantine it, do not advance past it on the assumption that a failed quarantine write succeeded.

The difference between these two consumer configurations is where the failure becomes visible. This diagnostic command prints textual values without parsing them into Java objects. Use it against a development topic; printing payloads is not a production monitoring strategy.

```bash
bin/kafka-console-consumer.sh \
  --bootstrap-server localhost:9092 \
  --topic orders.placed \
  --from-beginning \
  --max-messages 2 \
  --formatter-property print.key=true
```

If you instead put JSON parsing inside a Kafka `Deserializer`, a malformed value can cause `poll` itself to fail before your loop receives a `ConsumerRecord` for it. The byte-array configuration in the smoke test is the alternative: the loop first gets the record and its coordinates, then attempts the conversion. That shifts responsibility to your code. It must classify failures and preserve the processing boundary; a broad catch that logs and continues is not an error-handling policy.

JSON is convenient when humans need to inspect payloads and a few teams can coordinate changes. It sends field names with each record, and this example’s tree reader allocates nodes before building the domain record. With larger messages or more traffic, measure encoded bytes, allocation rate, time spent decoding, and time between polls before deciding what to change. A streaming parser reads tokens in order without building the whole tree. It can reduce tree allocation, but it costs more parsing and validation code. Do not switch to it just because a synthetic payload looks expensive.

A **schema registry** stores versioned schema definitions and can check proposed changes against a configured compatibility policy. A serializer designed to work with a registry can associate a schema identifier with the encoded record, letting a reader select the writer’s schema. That association belongs to the serializer’s wire format, not to Kafka’s application-message semantics. Set policies against the history you will actually read, and plan for schema lookup latency and outages, particularly when instances start with empty caches. A registry is useful when many independent teams publish and consume the same contracts; it is an extra service to operate when a small group can enforce compatibility with fixture tests.

**Key points**
- Deploy compatible readers before producing a new form that old readers reject.
- Keep decoding failures diagnosable by topic, partition, and offset.
- Measure codec costs and choose a registry or parser for a problem you actually have.

## What Serialization and Schema Evolution Is NOT

```mermaid
flowchart TD
    A["Proposed event change"] --> B["Check the bytes"]
    A --> C["Check the meaning"]
    A --> D["Check stored history"]
```

1. Start with the `Proposed event change`, such as adding a channel or changing the interpretation of a total.
2. `Check the bytes` by running the real reader on the payload. A matching class name or a broker acknowledgment does not tell you whether it can decode the value.
3. `Check the meaning` by verifying the business result, not just parser success. A well-formed number can still represent the wrong amount.
4. `Check stored history` by replaying records already written. A deployment or rollback changes the running code, not the bytes in the log.

### Not a Java Class Upgrade

Changing a record component from `int` to `long` is a Java change. The compatibility question is whether old readers can represent all numbers the new writer is allowed to emit. A test using `2599` cannot tell you what happens when the writer emits `3000000000`. Test the common range, the boundary, and values outside the old range. Conversely, renaming an internal Java type need not change anything on the wire if the names and values emitted by the codec stay the same.

### Not Permission to Redefine a Field

A reader that accepts `totalCents: 2599` cannot tell whether the writer suddenly intended that number to mean dollars. Both sides still see valid JSON and a valid integer. If you need a new representation, give it a distinct field or migrate to a separate contract. Document which representation readers should use during the transition. Keeping the old name while changing the unit makes the most dangerous failure look like success.

### Not a Rewrite of Existing Records

A writer rollback does not remove the new form, and a reader upgrade does not fill in missing channels. In this example a rollback to the strict reader becomes unsafe as soon as the topic holds a new record it could encounter. Keep a rollback build that accepts both forms. If the business needs to recover historical channel values, that is a data-repair job that needs a trustworthy source for those values. A deserialization default is not a substitute for that source.

**Key points**
- Test values at type boundaries, not just Java declarations.
- Compatibility covers meaning as well as syntax.
- Rollback plans must account for records already written by the new producer.

## Putting It All Together

Treat a contract change as a release of behavior across systems that will run at different versions. For `OrderPlaced`, the change is small enough to keep on one topic: preserve the key, leave existing value fields alone, and add data old messages are allowed to omit. The larger work is making sure each service can meet its obligations during the transition.

```mermaid
flowchart LR
    A["Old writer bytes"] --> C["Compatible reader"]
    B["New writer bytes"] --> C
    C --> D["Validated OrderPlaced"]
    D --> E["Pack the order"]
    D --> F["Report channel with UNKNOWN bucket"]
```

1. `Old writer bytes` reach the `Compatible reader` without a channel. The reader validates the order ID and total and supplies `UNKNOWN`.
2. `New writer bytes` reach the same `Compatible reader` with a channel. The reader validates the original fields and keeps the channel text.
3. The `Compatible reader` returns a `Validated OrderPlaced` in either case. The application does not need separate handlers chosen by deployment date.
4. `Pack the order` uses the order ID and total. It does not infer packing behavior from the absence or presence of a reporting field.
5. `Report channel with UNKNOWN bucket` keeps `UNKNOWN` separate from known channels such as `WEB`. If reporting must distinguish omission from a literal `"UNKNOWN"`, the decoded event must retain whether the field was present.

Write down the smallest useful release checklist: which fields and units stay fixed, which reader builds must accept both forms, which historical records you can replay, and what result each fixture should produce. Attach the tests to that checklist. Validate the outbound bytes from the candidate writer, then validate the responses of the supported reader builds. A successful round trip between the newest writer and newest reader is useful, but it is only one case.

When the change reaches production, keep the writer switch reversible and the reader tolerant. If failures rise after enabling the new field, stop publishing the new form while you investigate, but do not put the strict reader back. Use record coordinates to find examples, compare them with the fixtures, and add any newly understood case to the suite. The goal is not to make readers accept anything. It is to make them accept the forms you promised, reject the forms you did not, and preserve meaning across the life of the data.

**Key points**
- Keep key bytes and existing field meanings stable during additive changes.
- Make fixture checks a release gate, including replay and rollback cases.
- Require readers to accept promised variants and reject invalid records explicitly.
