# Producing with KafkaTemplate

A checkout service accepts order `ord-731` and asks a fulfillment service to reserve the items. When checkout makes that request over HTTP, a slow fulfillment service keeps the checkout request open. If fulfillment is unavailable, customers may be unable to place orders even while checkout itself is healthy.

The team moves the handoff to Kafka. A *topic* is a named stream of records. Each topic is split into *partitions*, ordered logs hosted by Kafka servers called *brokers*. Checkout writes an event to `orders.created.v1`; fulfillment reads it independently. Fulfillment can fall behind without holding the checkout connection open.

The first implementation calls the publisher, discards its future, and returns `202 Accepted` as soon as the publisher returns. During a broker outage, the call can spend time waiting for metadata or buffer space. The future may already contain a failure or may report one later. Either way, the endpoint reports acceptance without checking the result.

The next implementation makes a narrower promise. With broker acknowledgments enabled, it returns `202` if the copied send future completes successfully. It reports an error if that copy completes with a send failure or if the timeout wins. The timeout starts after the publisher returns; it is not a deadline for the whole HTTP request. A broker acknowledgment does not mean fulfillment has reserved anything.

**`KafkaTemplate` is Spring Kafka’s producer API for sending records to Kafka. It returns a `CompletableFuture` for the send outcome, but can also throw before returning it.**

## Decide What a Successful Send Means

Suppose checkout publishes an `OrderCreated` event. The event has an ID, an order ID, and a timestamp. The event ID identifies this occurrence; the order ID is the Kafka *key*, a value the producer can use to choose a partition. These IDs serve different purposes: several events can describe the same order, but each occurrence should have its own event ID.

Use the order ID as the key when related records should go to the same partition. With the default keyed partition selection, stable serialized key bytes, and an unchanged partition count, records for an order go to the same partition. Kafka assigns each appended record an *offset*, its position within that partition. Offsets order records within one partition, not across the topic. They also do not establish business causality if two application threads race to publish changes for the same order.

The example sends a *producer record*, the envelope containing the topic, key, and payload. The payload is JSON text. Encoding the event as JSON is application work; converting that text and the key to bytes for Kafka is the job of the producer’s *serializers*. Keeping those steps separate makes it easier to see whether a failure happened while building the message or while sending it.

```mermaid
flowchart LR
    A["OrderCreated"] --> B["Key and JSON"]
    B --> C["orders.created.v1 partition"]
    C --> D["Kafka acknowledgment"]
    D --> E["HTTP 202"]
```

1. `OrderCreated` describes one occurrence that checkout wants to publish.
2. `Key and JSON` separates the order ID used for routing from the event data the reader needs.
3. `orders.created.v1 partition` is the log selected for those key bytes under the producer’s partitioning rules.
4. `Kafka acknowledgment` confirms publication according to the configured acknowledgment policy. If it never arrives, this success path does not reach `HTTP 202`.
5. `HTTP 202` tells the caller that checkout confirmed the handoff, not that fulfillment has acted on it.

For that promise, the example uses `acks=all`. The *partition leader* handles writes; an *in-sync replica* is a copy Kafka currently considers sufficiently caught up. With `acks=all`, the leader waits for the in-sync replicas to replicate the write. The topic’s `min.insync.replicas` setting sets a floor: if too few replicas are in sync, Kafka can reject the write rather than acknowledge it with fewer copies than you require. `acks=all` is not a fixed replica count, and it is not a promise that every configured replica was available.

A successful send gives the application a `SendResult`, which includes Kafka’s `RecordMetadata`. For this example, the useful fields are topic, partition, and offset. Log or return them when they help trace the handoff. Do not poll the offset to infer that a consumer ran: the producer result reports an append, while consumer progress belongs to a different part of the system.

**Key points**
- A key influences partition selection; an event ID identifies an occurrence.
- An offset locates a record within one partition.
- `acks=all` and `min.insync.replicas` work together; neither describes consumer progress.

## Write the Producer and HTTP Boundary

Use `org.springframework.boot:spring-boot-starter-webmvc` for the servlet endpoint and `org.springframework.boot:spring-boot-starter-kafka` for Spring Kafka and Boot’s Kafka auto-configuration, with versions managed by Spring Boot. The snippets belong to the same `com.example.checkout` package. They assume a broker listening on `localhost:9092` and an existing topic named `orders.created.v1`. Provision the topic separately so its partition count, replication factor, and minimum in-sync replica count are explicit.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.apache.kafka.common.serialization.StringSerializer
      acks: all
      properties:
        "[enable.idempotence]": true
        "[linger.ms]": 5
        "[request.timeout.ms]": 2000
        "[delivery.timeout.ms]": 8000
        "[max.block.ms]": 1000
```

`bootstrap-servers` lists starting addresses for discovering the cluster; it does not pin every send to one broker. The example explicitly enables *producer idempotence*: Kafka can recognize a retry of an already appended batch from the same producer session and avoid appending it again. It does not collapse two separate calls to `send`, even if they carry the same JSON.

The time settings control different stages. `linger.ms` allows a short wait for more records to join a batch, a group sent together. `request.timeout.ms` bounds how long the producer waits for a broker request response before treating the attempt as timed out. `delivery.timeout.ms` bounds how long the producer can spend reporting success or failure after `send` returns, including batching, acknowledgments, and retries. It must be at least `request.timeout.ms + linger.ms`. `max.block.ms` bounds the wait for metadata and buffer allocation inside the caller-side send path. It does not bound time spent by serializers or partitioning code. These are example settings, not universal latency targets.

Start with the application and event types. A Java record is a compact declaration for a data carrier; `OrderCreated` contains only the values this demonstration sends.

```java
package com.example.checkout;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(CheckoutApplication.class, arguments);
    }
}
```

```java
package com.example.checkout;

import java.time.Instant;
import java.util.UUID;

public record OrderCreated(UUID eventId, String orderId, Instant occurredAt) {
}
```

Keep topic selection, JSON serialization, and key selection in the publisher. Its return value preserves Kafka’s outcome rather than equating “the method returned” with “the record arrived.” A send can also throw on the caller’s thread, for example if the producer is closed. This publisher gives both sorts of failure the same future-based interface so callers need only one failure path.

```java
package com.example.checkout;

import java.util.concurrent.CompletableFuture;

import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.support.SendResult;
import org.springframework.stereotype.Service;
import tools.jackson.databind.ObjectMapper;

@Service
public class OrderEventPublisher {

    private final KafkaTemplate<String, String> kafkaTemplate;
    private final ObjectMapper objectMapper;

    public OrderEventPublisher(KafkaTemplate<String, String> kafkaTemplate,
                               ObjectMapper objectMapper) {
        this.kafkaTemplate = kafkaTemplate;
        this.objectMapper = objectMapper;
    }

    public CompletableFuture<SendResult<String, String>> publish(OrderCreated event) {
        try {
            String json = objectMapper.writeValueAsString(event);
            return kafkaTemplate.send("orders.created.v1", event.orderId(), json);
        }
        catch (RuntimeException failure) {
            return CompletableFuture.failedFuture(failure);
        }
    }
}
```

The tempting mistake is to return an accepted response just because `publish` returned. This example class has no route mapping, so it can sit beside the real endpoint without registering a competing route.

```java
package com.example.checkout;

import org.springframework.http.ResponseEntity;

public class DiscardingOrderEndpoint {

    private final OrderEventPublisher publisher;

    public DiscardingOrderEndpoint(OrderEventPublisher publisher) {
        this.publisher = publisher;
    }

    public ResponseEntity<Void> accept(OrderCreated event) {
        publisher.publish(event); // Discards even an already failed future.
        return ResponseEntity.accepted().build();
    }
}
```

Return a `CompletionStage` from the real Spring MVC endpoint so the servlet request thread does not have to sit in `get()` waiting for the broker. A `CompletionStage` represents a result you can transform when it is ready. After `publish` returns, the example calls `orTimeout` on a copy of the send future to schedule a timeout after 1,500 milliseconds. The result depends on which completion wins on the copy. The timeout does not change the original future’s eventual result.

```java
package com.example.checkout;

import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;

import org.apache.kafka.clients.producer.RecordMetadata;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderPublicationController {

    private static final Logger logger =
            LoggerFactory.getLogger(OrderPublicationController.class);

    private final OrderEventPublisher publisher;

    public OrderPublicationController(OrderEventPublisher publisher) {
        this.publisher = publisher;
    }

    @PostMapping("/orders/{orderId}/publication")
    public CompletionStage<ResponseEntity<Map<String, Object>>> publish(
            @PathVariable("orderId") String orderId) {
        OrderCreated event = new OrderCreated(UUID.randomUUID(), orderId, Instant.now());

        return publisher.publish(event)
                .copy() // Bound the HTTP wait, not Kafka delivery.
                .orTimeout(1500, TimeUnit.MILLISECONDS)
                .handle((result, failure) -> {
                    if (failure != null) {
                        logger.warn("Publication not confirmed for event {}", event.eventId(), failure);
                        Map<String, Object> body = Map.of(
                                "eventId", event.eventId(),
                                "status", "publication not confirmed");
                        return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(body);
                    }

                    RecordMetadata metadata = result.getRecordMetadata();
                    Map<String, Object> body = Map.of(
                            "eventId", event.eventId(),
                            "partition", metadata.partition(),
                            "offset", metadata.offset());
                    return ResponseEntity.accepted().body(body);
                });
    }
}
```

This is a publication endpoint, not an order-creation endpoint backed by a database. Each invocation creates a new event ID. Do not make it automatically retryable as written: if the original send succeeds after the HTTP timeout, calling this route again produces a second event. The example also maps all send failures to one HTTP status to keep the handoff visible. In a real API, distinguish temporary dependencies from invalid input and programming errors; use failure counters and sampled logging rather than writing one stack trace per failed call during an outage.

```mermaid
flowchart TD
    A["OrderPublicationController"] --> B["OrderEventPublisher"]
    B --> C["Send future"]
    C --> D["Copy with scheduled timeout"]
    D -->|"Copy completes successfully"| E["HTTP 202"]
    D -->|"Copy completes exceptionally"| F["HTTP 503"]
```

1. `OrderPublicationController` creates `OrderCreated` and calls `OrderEventPublisher` on the request thread.
2. `OrderEventPublisher` builds the JSON and returns the `Send future`, including an already failed future if a caller-side operation threw.
3. `orTimeout` schedules a timeout after 1,500 milliseconds on the copy if it is still pending. It does not change the original send future.
4. If send success completes the copy, the controller selects `HTTP 202` with the event ID and Kafka location.
5. If send failure or the timeout completes the copy, the controller selects `HTTP 503` without claiming that the record definitely did not reach Kafka.

**Key points**
- Use explicit serializers so the types passed to `KafkaTemplate` match the producer configuration.
- Make the future part of the HTTP contract instead of dropping it.
- A timeout on a copied future does not cancel the Kafka send.

## Under the Hood

At startup, Spring Boot uses `spring.kafka.producer` configuration to create a `DefaultKafkaProducerFactory` and a `KafkaTemplate` when the corresponding application beans are absent. The factory holds producer configuration; the template holds the factory. With the nontransactional default used here, the factory normally creates the underlying `KafkaProducer` on first use and shares it across sends. Constructing the Spring beans does not prove the topic exists or that the brokers will accept a record.

At run time, `OrderEventPublisher` calls the three-argument `KafkaTemplate.send` overload. The template constructs a `ProducerRecord` and obtains a producer from the factory. It calls `Producer.send` with the record and a Kafka `Callback`. The Kafka client exposes its own `Future<RecordMetadata>`; the template uses the callback to complete its Spring-facing `CompletableFuture<SendResult<String, String>>`. A failure detected on the direct call path can still surface before the template returns that future.

```mermaid
sequenceDiagram
    participant Web as App thread
    participant Tpl as KafkaTemplate
    participant Factory as DefaultKafkaProducerFactory
    participant Wrapped as CloseSafeProducer
    participant Prod as KafkaProducer
    participant Acc as RecordAccumulator
    participant IO as Sender thread
    participant Lead as Leader broker
    participant Result as Spring CompletableFuture
    Web->>Tpl: send topic key JSON
    Tpl->>Factory: Obtain producer
    Factory-->>Tpl: Return shared producer wrapper
    Tpl->>Wrapped: Send record and callback
    Wrapped->>Prod: Delegate send
    Prod->>Prod: Get metadata, serialize, and select partition
    Prod->>Acc: Append to partition batch
    Acc-->>Prod: Return append result
    Prod-->>Wrapped: Return Kafka future
    Wrapped-->>Tpl: Return Kafka future
    Tpl-->>Web: Return Spring future
    IO->>Acc: Drain ready batches
    IO->>Lead: Send Produce request
    Lead-->>IO: Return Produce response
    IO->>Tpl: Invoke completion callback
    Tpl->>Result: Complete future on Sender thread
```

1. `App thread` calls `KafkaTemplate` with the topic, order ID, and JSON. The diagram shows one successful send whose broker response arrives after the method returns.
2. `KafkaTemplate` obtains the shared producer wrapper from `DefaultKafkaProducerFactory` and calls `send` with the record and callback. The wrapper delegates to `KafkaProducer`.
3. `KafkaProducer` gets partition metadata, serializes the record, selects its partition, and appends it to a batch in `RecordAccumulator`. Metadata tells the client which partitions exist and who leads them.
4. `KafkaProducer` returns the Kafka future through the wrapper to `KafkaTemplate` without waiting for the broker’s acknowledgment.
5. `KafkaTemplate` returns the Spring future to `App thread` so the application can attach a continuation or pass it to Spring MVC.
6. `Sender thread` drains ready batches from `RecordAccumulator`. It does not call `send` again. It can begin processing a batch as soon as it is ready, even if the caller has not yet received the Spring future.
7. `Sender thread` sends a `Produce` request to `Leader broker`. A request can carry batches for more than one partition led by the same broker.
8. `Leader broker` appends the data and returns a `Produce` response once the configured acknowledgment conditions are satisfied, or returns an error.
9. On this success path, `Sender thread` invokes the `KafkaTemplate` completion callback. A retriable broker error can cause another attempt before the callback reports a final outcome.
10. The callback completes the Spring future on `Sender thread`. There is no switch back to `App thread`; a non-async continuation can execute on `Sender thread`.

Two waits can happen on the calling thread before `send` returns; only the wait for the broker acknowledgment happens afterwards. First, the calling thread may need to wait for `ProducerMetadata` to supply a usable topic view. The producer asks its background thread to obtain or refresh that view. With metadata available, the configured `StringSerializer` instances encode the key and value as UTF-8 with their default settings. The keyed partition calculation uses the serialized key, so a change in key encoding can change routing even when the Java string appears unchanged.

Next, `KafkaProducer` appends the bytes to its `RecordAccumulator`. The accumulator groups batches by topic-partition and draws working memory from a bounded `BufferPool`. When a suitable batch is already open, the record can join it. When no suitable batch has room, the producer needs memory for another batch. If that memory is unavailable, the calling thread may wait for buffer space. This is why an API that returns a future can still slow down servlet request threads during an outage.

The client’s `Sender` runs on a dedicated producer I/O thread. It looks for batches ready to send, for example because a batch is full or the linger interval has elapsed. It groups sendable batches by destination broker and uses the Kafka client’s `NetworkClient` to exchange requests and responses. Grouping records this way amortizes protocol and network work across many events. The trade-off is that a lightly used partition can wait for linger without gaining much batching.

After a successful broker response, the client completes the record callback with `RecordMetadata`. Spring wraps the metadata and original `ProducerRecord` in a `SendResult`. If the send fails terminally through the callback, Spring completes the future exceptionally. Some failures can occur earlier on the calling thread, so neither attaching a callback alone nor surrounding `send` with `try` and `catch` alone covers every path.

### See It Yourself

Set a breakpoint in `KafkaTemplate.doSend`, then one in `RecordAccumulator.append`. Make a request using the command in the final section. Watch the request thread enter the template, obtain the producer, and append to the accumulator. Then inspect `Sender.run` on the producer’s I/O thread. Use thread-only suspension if your debugger supports it; suspending every thread can create timeouts that obscure the path you are trying to observe.

For a less intrusive check, temporarily enable `DEBUG` for `org.apache.kafka.clients.Metadata` and `org.apache.kafka.clients.producer.internals.Sender`. Watch the first request trigger metadata activity, and compare the controller’s returned partition and offset with the record printed by the console consumer. Turn detailed client logging off after diagnosis; a busy producer can generate enough output to hide the events you care about.

**Key points**
- Boot wires the template and factory at startup; the default shared Kafka producer is normally created on first use.
- Caller-side metadata and buffer waits happen before the future comes back.
- The `Sender` thread does network I/O and normally delivers broker-driven completions.

## Handle Slow Brokers and Busy Producers

Suppose a leader becomes unreachable just after checkout enqueues a record. The producer can spend time looking for the new leader and retrying. In the example, the 1,500-millisecond HTTP wait can expire before the 8,000-millisecond producer delivery budget. The record may still arrive. A timeout says that checkout did not obtain confirmation by its deadline, not that Kafka rolled back the append.

There is also an earlier failure under sustained load. If brokers stop draining sends and application threads keep publishing, buffered records accumulate. Once buffer space runs low, request threads start waiting inside `send`, up to the configured metadata and buffer wait budget. Increasing the producer buffer merely buys time; it does not make a slow broker faster. Cap publication concurrency before requests pile up, and account for caller-side time as well as future completion time in your endpoint budget. With this example, the 1,500 milliseconds is not a total request deadline.

```mermaid
flowchart TD
    A["Send attempt"] --> B["Caller-side enqueue"]
    B -->|"Cannot enqueue"| C["Caller-side failure"]
    B -->|"Queued"| D["Producer delivery"]
    D -->|"Send success completes copy first"| E["Confirmed publication"]
    D -->|"Timeout completes copy first"| F["Unconfirmed HTTP result"]
    F -.->|"Original future later succeeds"| G["Late confirmation"]
    F -.->|"Original future later fails"| H["Late delivery failure"]
    D -->|"Send failure completes copy first"| I["Send failure"]
```

1. `Send attempt` enters `Caller-side enqueue`, where metadata must be available and the record must fit in producer memory.
2. `Cannot enqueue` leads to `Caller-side failure`; the request cannot rely on a broker acknowledgment from that attempt.
3. `Queued` leads to `Producer delivery`, where the background thread can batch, transmit, and retry within the delivery budget.
4. If send success completes the copy first, the controller selects HTTP `202`.
5. If the timeout completes the copy first, the controller selects HTTP `503`. The producer is free to continue.
6. If the original future later succeeds, checkout gets a late confirmation. Kafka may have appended the record before or after the timeout. A client retry with a new event ID can create another record for the same intended action.
7. If the original future later fails, observing only the HTTP result hides that eventual failure.
8. If send failure completes the copy first, the controller selects HTTP `503`. Record the cause, but do not assume every failure that involved network I/O proves the broker never appended the record.

When tracking late results, observe the original send future, not just the timed copy. Keep completion work small. A non-async continuation has no dedicated executor: it can run on the thread that completes the future, or on the calling thread if the result is already available. Blocking in that continuation can prevent the producer’s I/O thread from processing responses for unrelated records. A similar problem arises when many HTTP timeouts trigger expensive synchronous failure handlers.

This utility contrasts an inline callback with one dispatched to an application-owned executor. `auditWrite` stands for a potentially blocking write to an audit service. The application must configure and shut down the executor, bound its queue, and define what happens if it rejects work. A caller-runs rejection policy is a bad fit for the blocking action here: under saturation, it can move the work back onto the producer thread.

```java
package com.example.checkout;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;

import org.springframework.kafka.support.SendResult;

public final class PublicationFollowUp {

    private PublicationFollowUp() {
    }

    public static CompletableFuture<Void> wrong(
            CompletableFuture<SendResult<String, String>> send, Runnable auditWrite) {
        return send.thenAccept(result -> auditWrite.run()); // May block Kafka I/O.
    }

    public static CompletableFuture<Void> offload(
            CompletableFuture<SendResult<String, String>> send,
            Runnable auditWrite,
            Executor auditExecutor) {
        return send.thenAcceptAsync(result -> auditWrite.run(), auditExecutor);
    }
}
```

Observe the returned follow-up future separately. An audit failure or rejected audit task does not undo an acknowledged Kafka record, and retrying publication to fix an audit failure can produce a duplicate. Measure time spent inside `send` separately from time waiting for completion. If enqueue time rises and the client reports falling `buffer-available-bytes`, check for producer buffer pressure. If enqueue stays fast but acknowledgment latency rises, inspect broker response times and producer retries. These are diagnostic clues, not proof of a specific cause.

**Key points**
- Leave room in the HTTP budget for work done before `send` returns.
- Track eventual delivery independently of the HTTP deadline.
- Keep blocking work off the producer I/O thread, even when the follow-up executor is saturated.

## What KafkaTemplate Is NOT

```mermaid
flowchart LR
    A["KafkaTemplate"] -->|"Can confirm with broker acknowledgments enabled"| B["Kafka append"]
    B -.->|"Does not confirm"| C["Fulfillment success"]
    A -.->|"Does not commit"| D["Database row"]
    A -.->|"Does not deduplicate"| E["Repeated HTTP request"]
```

1. With `acks=all` as configured here, successful completion confirms `Kafka append` under that policy. With `acks=0`, a successful send future does not confirm an append because the producer does not wait for a broker acknowledgment.
2. `Kafka append` does not confirm `Fulfillment success`. Fulfillment still has to read the record and finish its own work.
3. `KafkaTemplate` does not commit `Database row`; database commit and Kafka acknowledgment are separate outcomes in this example.
4. `KafkaTemplate` does not deduplicate `Repeated HTTP request`; two application sends are distinct operations even with producer idempotence enabled.

### Not a Fulfillment Receipt

An acknowledged `OrderCreated` event can wait in Kafka while fulfillment is down. Fulfillment can also read it and reject it because the order cannot be reserved. Neither outcome changes the producer’s earlier success. If clients need reservation status, expose a separate status resource or return confirmation from fulfillment through a separate message. Do not make the producer response claim an outcome it cannot observe.

### Not a Database Commit

This sample avoids writing an order row. If you add a database write followed by `send`, a process crash between the two can leave a committed order with no corresponding Kafka event. Sending before the database commits creates the reverse risk: fulfillment can see an event about an order that later rolls back.

A *transactional outbox* addresses that gap by storing the order change and a pending event row in the same local database transaction. A separate relay sends the pending event to Kafka and marks it published after acknowledgment. That design adds a table and a relay, and the relay can publish twice if it crashes after acknowledgment but before marking the row. Use an outbox when a recoverable event must accompany a database commit, not merely because the application publishes an occasional notification.

### Not Request Deduplication

Producer idempotence recognizes protocol retries for a batch from the producer session. An HTTP client retry is at a different boundary: application code can construct a fresh event and call `send` again. Reusing the same Kafka key still does not make the two sends one operation. If callers may retry a business command, persist a request identifier with its outcome or arrange for consumers to recognize a stable event ID. Choose the boundary based on which effect must happen only once.

**Key points**
- Producer success confirms the handoff to Kafka, not the result of consumer work.
- Use a recoverable publication design when an event must accompany a database commit.
- Handle duplicate business commands explicitly; a stable Kafka key is not deduplication.

## Putting It All Together

Run the example against a local Kafka broker with the Kafka command-line tools on your `PATH`. Create the topic for the demonstration before starting the app. The single replica is a local convenience: `acks=all` on this topic cannot protect against losing the only broker. For a deployment that requires multiple in-sync copies, provision the replication factor and `min.insync.replicas` together with the producer’s acknowledgment policy.

```bash
kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --if-not-exists --topic orders.created.v1 \
  --partitions 3 --replication-factor 1
```

With the application running on port `8080`, send one event. Then read from the topic. The console consumer prints the event’s key, partition, and offset along with its JSON payload. Compare those values with the HTTP response; the partition and offset depend on the topic and its history, so do not expect a fixed pair. Stop the consumer when you have found the record by its event ID.

```bash
curl -i -X POST http://localhost:8080/orders/ord-731/publication
```

```bash
kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic orders.created.v1 --from-beginning \
  --formatter-property print.key=true \
  --formatter-property print.partition=true \
  --formatter-property print.offset=true
```

```mermaid
flowchart LR
    A["curl"] --> B["Checkout"]
    B -->|"Keyed event"| C["Kafka broker"]
    C -->|"Produce acknowledgment"| B
    B -->|"HTTP 202 if the timed copy succeeds"| A
    C -->|"Record from partition log"| D["Console consumer"]
```

1. `curl` submits a publication request to `Checkout` for order `ord-731`.
2. `Checkout` uses `KafkaTemplate` to send the keyed event to the broker leading the selected partition.
3. The broker sends the acknowledgment independently of whether any consumer is running.
4. `Checkout` returns `HTTP 202` if send success completes the timed copy before the timeout does.
5. `Console consumer` reads the partition log independently and lets you verify the key, payload, partition, and offset.

For a failure check, stop the local broker and send another request. Depending on whether the producer has usable metadata and buffer space, the failure may be reported during enqueue or through the timed wait. The endpoint should not return `202` without acknowledgment. If you bring the broker back while the send is still eligible for retry, check the topic before repeating the request: the first event may have arrived after the HTTP response.

Use this pattern when the caller needs to know whether Kafka confirmed the handoff and can tolerate waiting for that confirmation. If the API must stay available during a Kafka outage, it needs another durable acceptance point, such as an outbox. An in-memory producer buffer is not that point. Define what `202` promises first, then make the code, deadlines, and diagnostics enforce that promise.

**Key points**
- Verify a successful send by matching the response’s partition and offset to the Kafka record.
- Test both enqueue failures and sends that outlive the HTTP wait.
- If the API promises acceptance while Kafka is unavailable, persist the intent before responding.
