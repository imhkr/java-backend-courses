# Messaging with RabbitMQ

At 9:00 a.m., a customer buys a shipping label. Your checkout service calls the label provider before it returns a response. When the provider takes eight seconds, checkout takes eight seconds too. If it times out, the customer may pay again because they cannot tell whether the first attempt worked.

Moving the call to a background thread gets it off the request path, but the work still lives in the checkout process. If that process stops after checkout accepts the order, the next instance has no record of the label request.

Instead, checkout can hand the request to RabbitMQ, a broker: a separate service that accepts messages and holds them for consumers. A consumer is a process that receives a message and performs the work. With that split, checkout can report that the request was accepted without claiming that a label already exists.

The handoff creates two questions. How does checkout know the broker accepted the message? And what happens if the worker finishes the job but loses its connection before telling the broker? The example uses separate signals for those two moments and a database constraint to make repeated processing safe.

**RabbitMQ messaging is a way to hand work to another process by publishing a message to a broker that routes it to a queue and tracks whether a consumer has acknowledged the delivery.**

## Route a Message to a Worker

A *publisher* sends a message. The message has a body, which contains the data, and properties, which describe it. Our body is JSON with two fields: `requestId`, a stable identity for one logical request, and `orderId`, the identity of the order that needs a label. A retry of the same request must reuse the same `requestId`.

A publisher sends to an *exchange*, which chooses which queues receive the message. The publisher supplies a *routing key*, a string the exchange evaluates. A *binding* is a routing rule that connects an exchange to a queue. A *direct exchange* uses exact matches: a message with routing key `labels.requested` matches a binding with that same key.

A *queue* holds messages for delivery. Several workers can consume from `shipping.labels`, but they compete for deliveries from that queue; adding a second worker does not give both workers a copy. To give a second application its own copy, bind a second queue to the exchange with the same key. Each queue then tracks its own deliveries.

```mermaid
flowchart LR
    P["Checkout"] -->|"labels.requested"| X["shipping.work exchange"]
    X -->|"Exact match"| Q["shipping.labels queue"]
    Q -->|"One delivery"| A["Worker A"]
    Q -->|"Another delivery"| B["Worker B"]
```
1. `Checkout` publishes a message to the `shipping.work exchange` with routing key `labels.requested`. It does not address a worker instance.
2. The `shipping.work exchange` finds an exact match in its binding to the `shipping.labels queue` and routes the message there. The exchange is a routing point, not the place the worker reads from.
3. The `shipping.labels queue` can send one delivery to `Worker A`. That delivery is assigned to one consumer at a time.
4. The same queue can send another delivery to `Worker B`. This shares the work; it does not guarantee round-robin assignment or completion order.

An *acknowledgment*, or *ack*, is a consumer's signal that the broker can finish handling a delivery. Until the broker receives it, the delivery is *unacknowledged*. If the worker loses its connection first, RabbitMQ can deliver the message again. That gives you *at-least-once delivery*: a message may be processed more than once, so the worker must tolerate repeats. It does not mean that a message that was never published, was rejected, or was discarded will somehow arrive.

This arrangement fits work that can finish after the request returns. It costs you a broker, an asynchronous status model, and a plan for failures on both sides. If the customer needs a label before they can proceed, putting the request in a queue does not remove that dependency. It only changes how the application waits for it.

**Key points**
- A direct exchange routes by exact key; a queue holds work for consumers.
- Add workers on one queue to share work, or add queues to give applications separate copies.
- Keep the same request identity when retrying the same logical work.

## Build the Shipping Queue

Add these Maven dependencies to a Spring Boot 4.2.0 project. The AMQP starter brings in Spring AMQP, Spring's integration with the messaging protocol used here. The JDBC starter supplies database access and transaction support for the example worker. Use Boot's dependency management for the versions.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-amqp</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-jdbc</artifactId>
    </dependency>
    <dependency>
        <groupId>tools.jackson.core</groupId>
        <artifactId>jackson-databind</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
</dependencies>
```

Run a RabbitMQ node for local development. The management image includes `rabbitmqctl`, which you'll use to inspect the queues. This command is for a disposable local broker, not a production deployment. The PostgreSQL database in the next snippet is a separate prerequisite.

```bash
docker run --rm --name shipping-rabbit \
  -p 127.0.0.1:5672:5672 \
  -e RABBITMQ_DEFAULT_USER=shipping \
  -e RABBITMQ_DEFAULT_PASS=shipping-local \
  rabbitmq:4-management
```

Put the following in `src/main/resources/application.yml`. A *publisher confirm* tells the publisher whether RabbitMQ accepted responsibility for a publish. A *return* tells it that a mandatory message could not be routed to any queue. Enable both: an unroutable publish can be returned and still receive a positive confirm.

```yaml
spring:
  rabbitmq:
    host: localhost
    port: 5672
    username: shipping
    password: shipping-local
    publisher-confirm-type: correlated
    publisher-returns: true
    template:
      mandatory: true
    listener:
      type: simple
      simple:
        acknowledge-mode: auto
        default-requeue-rejected: false
        concurrency: 2
        max-concurrency: 2
        prefetch: 8
  datasource:
    url: jdbc:postgresql://localhost:5432/shipping
    username: ${SHIPPING_DB_USER:shipping}
    password: ${SHIPPING_DB_PASSWORD:shipping-local}
```

Here, `auto` means **the Spring listener container** acknowledges successful calls; it does not mean RabbitMQ considers a delivery acknowledged as soon as it sends it. *Prefetch* limits how many unacknowledged deliveries a consumer can hold at once. Two consumers with prefetch eight can hold up to sixteen deliveries on this queue in one application instance.

Declare the exchange, queues, and bindings as beans. A *dead-letter exchange* is an exchange the broker can route a message to when it is rejected without requeueing. In this sample, that path ends at a separate failure queue for inspection. Put these classes and the publisher and worker that follow under `com.example.shipping`, in files named for their public types.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShippingApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShippingApplication.class, args);
    }
}
```

```java
package com.example.shipping;

import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.Declarables;
import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.ExchangeBuilder;
import org.springframework.amqp.core.Queue;
import org.springframework.amqp.core.QueueBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class ShippingTopology {

    public static final String WORK_EXCHANGE = "shipping.work";
    public static final String WORK_QUEUE = "shipping.labels";
    public static final String WORK_KEY = "labels.requested";
    public static final String FAILURE_EXCHANGE = "shipping.failure";
    public static final String FAILURE_QUEUE = "shipping.labels.failed";
    public static final String FAILURE_KEY = "labels.failed";

    @Bean
    Declarables shippingDeclarations() {
        DirectExchange work = ExchangeBuilder.directExchange(WORK_EXCHANGE)
                .durable(true)
                .build();
        DirectExchange failure = ExchangeBuilder.directExchange(FAILURE_EXCHANGE)
                .durable(true)
                .build();
        Queue pending = QueueBuilder.durable(WORK_QUEUE)
                .deadLetterExchange(FAILURE_EXCHANGE)
                .deadLetterRoutingKey(FAILURE_KEY)
                .build();
        Queue failed = QueueBuilder.durable(FAILURE_QUEUE).build();

        return new Declarables(
                work, failure, pending, failed,
                BindingBuilder.bind(pending).to(work).with(WORK_KEY),
                BindingBuilder.bind(failed).to(failure).with(FAILURE_KEY));
    }
}
```

A *durable* exchange or queue is declared to survive a broker restart. A *persistent* message asks RabbitMQ to retain the message across restarts when it is routed to a durable queue. Neither setting alone gives you another copy on a different node. The example sets both, and uses a distinct correlation value for each send attempt; that value matches the broker's result to the send, not the business request to a database row.

```java
package com.example.shipping;

import java.util.UUID;

public record LabelRequest(UUID requestId, String orderId) {

    public LabelRequest {
        if (requestId == null || orderId == null || orderId.isBlank()) {
            throw new IllegalArgumentException("requestId and orderId are required");
        }
    }
}
```

```java
package com.example.shipping;

import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import org.springframework.amqp.core.Message;
import org.springframework.amqp.core.MessageDeliveryMode;
import org.springframework.amqp.core.MessageProperties;
import org.springframework.amqp.rabbit.connection.CorrelationData;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.stereotype.Service;

import tools.jackson.databind.json.JsonMapper;

@Service
public class ShippingPublisher {

    private final RabbitTemplate rabbit;
    private final JsonMapper json = JsonMapper.builder().build();

    public ShippingPublisher(RabbitTemplate rabbit) {
        this.rabbit = rabbit;
    }

    public CompletableFuture<Void> publish(LabelRequest request) {
        MessageProperties properties = new MessageProperties();
        properties.setContentType(MessageProperties.CONTENT_TYPE_JSON);
        properties.setDeliveryMode(MessageDeliveryMode.PERSISTENT);
        properties.setMessageId(request.requestId().toString());

        Message message = new Message(json.writeValueAsBytes(request), properties);
        CorrelationData attempt = new CorrelationData(UUID.randomUUID().toString());
        rabbit.send(ShippingTopology.WORK_EXCHANGE, ShippingTopology.WORK_KEY,
                message, attempt);

        return attempt.getFuture().thenAccept(confirm -> {
            if (attempt.getReturned() != null) {
                throw new IllegalStateException("Label request was not routed");
            }
            if (!confirm.isAck()) {
                throw new IllegalStateException("Publish failed: " + confirm.getReason());
            }
        }).orTimeout(5, TimeUnit.SECONDS); // No confirm in time means outcome unknown.
    }
}
```

`RabbitTemplate` is Spring AMQP's publishing helper. This method sends on the calling thread, then returns a future representing the confirm and return checks. A call can fail before it returns a future, for example if it cannot acquire a connection. The five-second timeout covers the wait after `send` returns; it does not bound the entire call or cancel a message the broker may already have accepted.

To verify the consumer without buying labels, make its business effect a durable row in PostgreSQL. Apply this schema to the `shipping` database before starting the application. The primary key gives each logical request one row. That row means “the worker recorded this request,” not “a provider created a label.”

```sql
CREATE TABLE label_work (
    request_id uuid PRIMARY KEY,
    order_id text NOT NULL
);
```

```java
package com.example.shipping;

import org.springframework.amqp.core.Message;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import tools.jackson.databind.json.JsonMapper;

@Component
public class ShippingWorker {

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final JsonMapper json = JsonMapper.builder().build();

    public ShippingWorker(JdbcTemplate jdbc, TransactionTemplate transactions) {
        this.jdbc = jdbc;
        this.transactions = transactions;
    }

    @RabbitListener(queues = ShippingTopology.WORK_QUEUE)
    public void record(Message message) {
        LabelRequest request = json.readValue(message.getBody(), LabelRequest.class);
        transactions.executeWithoutResult(status -> jdbc.update("""
                INSERT INTO label_work (request_id, order_id)
                VALUES (?, ?)
                ON CONFLICT (request_id) DO NOTHING
                """, request.requestId(), request.orderId())); // Commit before return.
    }
}
```

`TransactionTemplate` runs the database action in a transaction, a set of changes that commit or roll back together. The database enforces the primary key even when two workers handle the same request concurrently. This is *idempotence*: processing the same logical request again leaves the intended durable result unchanged. The example assumes repeated requests with a given ID have the same contents; do not reuse an ID for a different order.

```mermaid
flowchart LR
    W["Worker receives JSON"] --> D{"Request ID already stored?"}
    D -->|"No"| I["Insert one row"]
    D -->|"Yes"| N["Leave row unchanged"]
    I --> C["Commit and return"]
    N --> C
    C --> A["Container acknowledges"]
```
1. `Worker receives JSON` decodes the bytes into a `LabelRequest`. An invalid body fails before the worker reaches the database.
2. At `Request ID already stored?`, PostgreSQL decides through its unique constraint as part of the insert. There is no separate check-then-insert query.
3. If the ID is new, `Insert one row` records the work for the order.
4. If the ID already exists, `Leave row unchanged` handles the repeat without adding another row.
5. Both paths reach `Commit and return`. A database failure prevents normal return instead of being swallowed by the worker.
6. `Container acknowledges` follows a successful return. The worker does not have to issue an acknowledgment itself.

**Key points**
- Use both correlated confirms and mandatory returns to check a publish.
- A durable queue and a persistent message are not substitutes for replication.
- Commit the worker's result before returning, and use a stable request ID for deduplication.

## Under the Hood

### Startup: Declare and Subscribe

Boot configures the connection infrastructure and a `RabbitTemplate` from `spring.rabbitmq`. Spring AMQP's `CachingConnectionFactory` wraps the RabbitMQ Java client. The client connects over TCP. A *channel* is a logical AMQP session inside that connection, so publishing and consuming do not each need a new socket. The connection factory can cache channels and reuse them for later operations.

`ShippingTopology` creates Spring AMQP `Declarables`, which are descriptions of broker objects, not the objects themselves. `RabbitAdmin` uses those descriptions to declare exchanges, queues, and bindings when a broker connection is established. Identical declarations are safe to repeat. A queue with the same name but incompatible properties is not updated in place; RabbitMQ rejects that declaration. That distinction matters when deploying a change to a queue's arguments.

`RabbitListenerAnnotationBeanPostProcessor` finds `@RabbitListener` on `ShippingWorker.record`. It turns the method into a listener endpoint. With the configuration above, `SimpleRabbitListenerContainerFactory` creates a `SimpleMessageListenerContainer`, and `RabbitListenerEndpointRegistry` manages its lifecycle. Creating the container defines how to consume; starting it opens consumer channels and registers subscriptions with the broker. None of this calls `record` until a delivery arrives.

### Run Time: Two Independent Signals

A send and a delivery are independent paths. In the sequence below, the broker replies to the publisher before it delivers to the worker so the two paths are easy to read. The worker does not wait for the publishing thread to receive a confirm.

```mermaid
sequenceDiagram
    participant P as Publisher
    participant T as RabbitTemplate
    participant F as CorrelationData future
    participant H as PublisherCallbackChannelImpl
    participant R as Broker
    participant C as Container
    participant W as Worker
    P->>T: send with correlation data
    T->>H: Channel.basicPublish
    H->>R: basic.publish via Java client
    T-->>P: send returns without waiting for confirm
    P->>F: Attach confirm and return check
    R-->>H: Publisher confirm via Java client
    H->>F: Complete with confirm
    R->>C: basic.deliver via Java client
    C->>W: record message
    W-->>C: Return after commit
    C->>R: basic.ack via Java client
```
1. `Publisher` calls `RabbitTemplate.send` with the AMQP `Message`, destination, and `CorrelationData`. The JSON conversion has already happened on the calling thread.
2. `RabbitTemplate` obtains a channel and calls the RabbitMQ client's `Channel.basicPublish`. The `Broker` matches the routing key against the exchange's bindings and routes the message. For an unroutable mandatory message, it sends a return rather than quietly discarding it.
3. `Broker` sends a `Publisher confirm` for the publish. RabbitMQ uses publish sequence numbers on the channel; Spring AMQP's `PublisherCallbackChannel` associates the broker's result with the pending publish so the application does not have to track those numbers.
4. On the `RabbitTemplate` side, Spring AMQP completes the confirm future associated with `Publisher`'s `CorrelationData`. When a mandatory message is returned and confirmed, Spring makes the returned message available on the correlation data before the confirm future completes. The example checks both. A positive confirm does not report the result of any worker call.
5. `Broker` sends `basic.deliver` to `Container` when a consumer can accept another delivery. The Java client's callback hands the delivery to Spring AMQP's `BlockingQueueConsumer`, which buffers deliveries in a local queue for the container's consumer thread.
6. `Container` takes a delivery from that local queue and dispatches through a `MessagingMessageListenerAdapter` to `Worker.record`. The endpoint accepts the raw Spring AMQP `Message`, so the worker explicitly decodes the body rather than asking the adapter to map it to `LabelRequest`.
7. `Worker` runs the insert through `JdbcTemplate` and returns to `Container` after `TransactionTemplate` has committed. The JDBC work runs on the container's consumer thread; it does not run on the publisher's thread or the Java client's delivery callback.
8. `Container` sends `basic.ack` on the consumer channel using the broker-provided *delivery tag*, an identifier scoped to that channel. `Broker` can then clear the acknowledged delivery. This is a different acknowledgment from the one the broker sent to the publisher.

The local delivery queue and the broker's queue serve different purposes. The broker retains responsibility for unacknowledged deliveries; the client-side queue lets the callback hand work to the listener thread without running database calls itself. Prefetch bounds how much the broker sends ahead. If all listener threads are waiting for database connections, the prefetched deliveries sit unacknowledged and new work accumulates at the broker.

If `record` throws, the listener adapter reports a failed invocation to the container. With the configuration shown, the container does not requeue that failure on the work queue. RabbitMQ can dead-letter it through `shipping.failure`. If the process instead disappears before acknowledging, the broker sees a lost consumer, not a clean rejection. It can requeue the unacknowledged delivery. A crash after the insert commits but before the acknowledgment arrives is the precise window the primary key protects.

### See It Yourself

Temporarily add these logger levels to `application.yml` to see declaration, publishing, and listener activity. Use them in a development environment; debug output can include message information.

```yaml
logging:
  level:
    org.springframework.amqp.rabbit.core.RabbitAdmin: DEBUG
    org.springframework.amqp.rabbit.core.RabbitTemplate: DEBUG
    org.springframework.amqp.rabbit.listener: DEBUG
```

In a debugger, set breakpoints in `ShippingPublisher.publish` and inside `ShippingWorker.record`, on the last line of the method after the transaction call. Use a breakpoint that suspends only the worker thread, not the entire JVM. Invoke `publish` with `new LabelRequest(UUID.fromString("e36e1bf8-3827-4f60-91b8-659a97c5379f"), "order-418")` from an application caller. While the worker is stopped, inspect the broker and database:

```bash
docker exec shipping-rabbit rabbitmqctl list_queues \
  name messages_ready messages_unacknowledged consumers
```

```sql
SELECT request_id, order_id
FROM label_work
WHERE request_id = 'e36e1bf8-3827-4f60-91b8-659a97c5379f';
```

Place the worker breakpoint at method exit if your debugger cannot stop after the transaction call on a source line. At that point, the row is committed and the delivery can still be unacknowledged. Resume the worker and check the queue again. To observe the failure window, terminate the application while the worker is paused after commit, then restart it. The broker can redeliver the message, but the query still finds one row.

**Key points**
- Spring declares broker objects on connection and starts consumers through listener containers.
- Publisher confirms and consumer acknowledgments run on different channels of responsibility.
- A committed write can coexist with an unacknowledged delivery; design for that window.

## Handle Failures Without Feeding Them Back

The easiest mistake is to make every failed message immediately eligible for another attempt. A *requeue* puts a delivery back on the work queue. If it fails because the JSON is invalid, a retry cannot change those bytes. If it fails because PostgreSQL is down, an immediate retry often just reaches the same outage faster. Under load, this can keep consumer threads busy with failures while new work waits.

```yaml
spring:
  rabbitmq:
    listener:
      simple:
        default-requeue-rejected: true # Wrong for a queue with no retry budget.
```

```yaml
spring:
  rabbitmq:
    listener:
      simple:
        default-requeue-rejected: false # Reject failures and use the declared failure route.
```

The second setting is the example's choice, not a universal retry policy. Here, the container rejects malformed messages and database failures without requeueing. RabbitMQ attempts to dead-letter those deliveries; they reach the failure queue only if the transfer succeeds. For a system that must ride out outages, define which failures are temporary, how long to wait between attempts, and when to stop. A delayed retry path or a pause in consumption during a known outage avoids a tight loop. Do not send the failure queue straight back to the work queue.

```mermaid
flowchart TD
    R{"Worker outcome"} -->|"Commit succeeds"| A["Acknowledge delivery"]
    R -->|"Message invalid"| F["Reject delivery"]
    R -->|"Database unavailable"| F
    F -->|"No requeue"| X["shipping.failure dead-letter exchange"]
    X -->|"labels.failed, if routed and accepted"| Q["Failure queue"]
    Q -->|"After diagnosis"| I["Repair or replay"]
```
1. `Worker outcome` is the result of decoding and attempting to commit the message.
2. If the commit succeeds, `Acknowledge delivery` lets the broker finish handling the message.
3. If the message is invalid, `Reject delivery` avoids spending capacity on the same bytes again.
4. If the database is unavailable, the example also reaches `Reject delivery`. There is no transient-failure retry policy in this sample.
5. With `No requeue`, the configured dead-letter route takes the rejected message to `Failure queue`, provided that route is available.
6. After diagnosis, `Repair or replay` is an operator decision. Fix the issue first and reuse the original request ID if replaying the same logical work.

A failure queue is useful only if someone notices it. Alert on backlog in the work and failure queues, processing time, and missing or negative publisher confirms. Compare *ready* messages, which are waiting for delivery, with *unacknowledged* messages, which have already been delivered. A rising ready count means messages are entering or re-entering the ready state faster than they are being delivered or otherwise removed. Check publish and requeue rates as well as consumer availability. A sustained unacknowledged count near the prefetch limit points you toward slow processing, blocked worker threads, or a downstream bottleneck. A healthy queue depth at one instant tells you little about how old the oldest work is.

Increasing concurrency adds database calls as well as RabbitMQ consumers. For example, ten application instances with the lesson's settings can run twenty listener calls at once and hold up to 160 unacknowledged deliveries. Those figures are configuration limits, not throughput estimates. More prefetch can reduce idle time for fast work, but it can also let one instance hold jobs that another instance could start sooner. For slow work with uneven durations, start with a small prefetch and adjust it using measured queue wait and processing time.

The sample declares dead-letter arguments in code so the entire route is visible. In production, operator-managed RabbitMQ policies let you change those settings without trying to redeclare an existing queue with different arguments. Also choose the queue type deliberately: a *quorum queue* replicates across broker nodes, whereas a durable queue on a single node provides no spare copy if you lose that node's storage. Replication costs disk, network, and broker capacity; it does not remove the need to check that the failure destination is available and monitored.

**Key points**
- Never let a message fail and immediately loop forever.
- Treat ready and unacknowledged messages as different signals.
- Size consumer concurrency against database capacity before raising prefetch.
- A failure queue needs alerting, retention, and a replay procedure.

## What RabbitMQ Messaging Is NOT

### Not an Exactly-Once Effect

A broker acknowledgment and a database commit are separate operations. A worker can commit and then disappear. A publisher can time out and retry a message that was already accepted. The wrong approach is to assign every retry a new request ID, or to perform a read followed by an insert without a uniqueness constraint. Two concurrent workers can both observe that no row exists. The right approach in this lesson is the stable `requestId` and the `INSERT ... ON CONFLICT` backed by PostgreSQL's primary key.

An external label provider changes the problem. A database constraint does not make an HTTP call atomic with the insert. If the provider creates a label and the worker crashes before storing the result, a repeat can create a second label. Pass the stable request ID as the provider's *idempotency key* if the provider offers that contract. If it does not, plan how to look up and reconcile an uncertain result; a local “sent” flag cannot tell you what happened on the other side of a lost connection.

### Not a Database Transaction

This is the tempting checkout sequence. The broker does not join the database commit just because the calls appear next to each other.

```text
BEGIN database transaction
UPDATE order status to PAID
PUBLISH label request          # The broker can accept this before the commit.
COMMIT database transaction
```

If the transaction rolls back after the publish, a worker can process a request for an order that was never marked paid. Moving the publish after `COMMIT` reverses the gap: now the process can stop after recording payment but before publishing.

Use a *transactional outbox* when a committed order must produce a message. An outbox is a database table of messages to publish. The order change and the outbox insert share a transaction; a separate publisher, often called a relay, reads committed outbox rows and marks them sent after it observes a successful publish. The relay can still publish twice if it stops after confirmation but before marking the row. The consumer's idempotence is still required.

```text
BEGIN database transaction
UPDATE order status to PAID
INSERT pending outbox row      # Same transaction as the order update.
COMMIT database transaction

Relay reads the committed row and publishes with its stable request ID.
Relay marks it sent only after a positive publisher confirm and no return.
```

### Not an Ordered Replay Log

A work queue is for finishing deliveries, not for letting a new consumer reread completed history. After acknowledgment, the message is no longer available through that queue for replay. If you need an audit history, store it independently.

Even if the queue receives two requests in order, two workers can finish them in reverse order. A requeued delivery can change which work finishes next. If correctness depends on one update following another for the same order, enforce that rule in the business data, for example with an expected order version that the database checks before accepting an update. Reducing concurrency alone does not handle every redelivery or replay.

```mermaid
flowchart LR
    A["Earlier delivery"] --> S["Slow worker"]
    B["Later delivery"] --> F["Fast worker"]
    F --> C["First commit"]
    S --> D["Second commit"]
```
1. `Earlier delivery` goes to `Slow worker`, which takes longer to complete its database work.
2. `Later delivery` goes to `Fast worker`, which can work independently.
3. `Fast worker` reaches `First commit` even though its delivery came later.
4. `Slow worker` reaches `Second commit`. Delivery order alone did not protect the ordering of business effects.

**Key points**
- Expect repeat deliveries and make effects safe to repeat.
- Use an outbox when a database commit must result in a publish.
- Do not use consumer completion order as a business invariant.

## Putting It All Together

For the shipping service, keep three facts distinct: checkout accepted the request, RabbitMQ accepted the publish, and the worker committed its result. In the sample, `ShippingPublisher` checks the broker handoff and `ShippingWorker` records the result. In a checkout service that also updates an order, commit the pending request in an outbox before responding, then call `ShippingPublisher` from the relay. Do not describe a pending request as a completed label.

```mermaid
flowchart LR
    C["Checkout"] -->|"Commit together"| O["Order and outbox"]
    O -->|"Read committed row"| R["Relay"]
    R -->|"Publish request"| Q["RabbitMQ"]
    Q -->|"Publisher confirm"| R
    Q -->|"Return if mandatory and unroutable"| R
    Q -->|"Deliver request"| W["Worker"]
    W -->|"Commit insert or no-op; at most one row per request ID"| D["Label work row"]
    W -->|"Ack after commit"| Q
```
1. `Checkout` commits `Order and outbox` together. If the transaction fails, neither the order change nor the pending message is committed.
2. `Relay` reads a committed row from `Order and outbox`, preserving the original request ID across attempts.
3. `Relay` publishes to `RabbitMQ` and checks for a positive confirm without a return before marking the outbox row sent. This confirms the broker handoff, not worker completion.
4. `RabbitMQ` delivers the request to `Worker` when a consumer has capacity.
5. `Worker` commits the `Label work row`. The primary key makes a duplicate delivery a no-op for this effect.
6. `Worker`, through its listener container, acknowledges `RabbitMQ` after the commit. If that acknowledgment is lost, a repeat still leaves one row.

Verify the design with three changes to the happy path. Publish twice with the same `requestId` and query `label_work` for that ID: the expected result is one row. In an isolated local run, publish with a routing key that has no binding on `shipping.work`: the future should fail the return check, not report success just because the broker confirmed the publish. Finally, send malformed JSON to the bound key: the publish can succeed, but the worker should reject the delivery and the failure queue should receive it. These tests distinguish acceptance, routing, and processing rather than treating them as one success flag.

Use RabbitMQ when you need a broker to route independent jobs and buffer the gap between how fast they arrive and how fast workers can finish them. It will not add processing capacity on its own. The design is ready to operate when you know what each signal proves, what happens after each process stops, and which evidence tells you that work is stuck.

**Key points**
- Report acceptance, broker handoff, and business completion separately.
- Test duplicate delivery, unroutable publishes, and rejected messages as different cases.
- Use stable identities, bounded consumer capacity, and a visible failure route.
