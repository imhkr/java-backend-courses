# SQS and SNS

An order API used to call the warehouse and the email service before returning a response. At 9 a.m., the warehouse slowed down. Checkout requests waited for it, and some shoppers retried without knowing whether their first order had been saved.

The team moved warehouse work to Amazon Simple Queue Service (SQS). A queue holds messages until a worker can process them. Now checkout can finish without waiting for the warehouse, and a slow warehouse creates a backlog instead of tying up checkout requests.

Then the email team started reading the same queue. Some orders reached the warehouse and others reached email. The team had built competing workers, not two independent recipients: a message deleted by one worker was no longer available to the other.

The fix was to publish an `OrderPlaced` event to an Amazon Simple Notification Service (SNS) topic. A topic is a named destination with a list of subscriptions. SNS sends a copy to each subscribed queue, so a warehouse delay no longer prevents the email team from receiving its copy.

**SNS distributes an event to independent subscribers, while SQS gives each subscriber a backlog it can process and retry at its own pace.**

## Choose Where Work Waits

`OrderPlaced` is an event: a record that a specific order was placed. It is not a request for a specific worker to send an email. The publisher announces what happened; each subscriber decides what to do with that information.

Use a single SQS queue when you have one kind of work and want more workers to share it. Use an SNS topic with a separate queue per subscriber when different kinds of work must happen independently. Giving the warehouse three workers increases warehouse capacity. Giving email its own queue lets email see the same events without taking work away from the warehouse.

```mermaid
flowchart LR
    A["Order API"] --> B["OrderPlaced topic"]
    B --> C["Warehouse queue"]
    B --> D["Email queue"]
    C --> E["Warehouse workers"]
    D --> F["Email workers"]
```
1. `Order API` publishes the event to `OrderPlaced topic`. It addresses the topic rather than naming either downstream service.
2. `OrderPlaced topic` delivers one copy to `Warehouse queue` and another to `Email queue`. Each queue holds its own copy and tracks its own delivery attempts.
3. `Warehouse workers` share `Warehouse queue`. Adding a worker adds capacity for the same work; it does not create a new subscription.
4. `Email workers` share `Email queue`. Deleting a message here has no effect on the copy in `Warehouse queue`.

The examples use **standard** topics and queues. Standard queues can deliver a message more than once and do not guarantee arrival order. An `OrderPlaced` handler should therefore recognize a repeated event and avoid repeating its effect. That property is called *idempotency*. If two distinct events concern the same order, idempotency alone does not tell you which one should take effect first.

The Java examples use the AWS SDK for Java v2 modules `sns` and `sqs` from the `software.amazon.awssdk` group, with their versions managed by the AWS SDK BOM. They also use Spring Boot’s JDBC starter and the PostgreSQL JDBC driver. Configure these values for your deployment:

```yaml
app:
  messaging:
    region: us-east-1
    orders-topic-arn: arn:aws:sns:us-east-1:123456789012:order-placed
    warehouse-queue-url: https://sqs.us-east-1.amazonaws.com/123456789012/warehouse-orders
```

An Amazon Resource Name (ARN) identifies an AWS resource. `Publish` addresses an SNS topic by ARN; `ReceiveMessage` and `DeleteMessage` address an SQS queue by URL. An SNS subscription to SQS uses the **queue ARN**, not its URL. The queue’s access policy also needs to allow the SNS service to perform `sqs:SendMessage`, restricted by an `aws:SourceArn` condition to the intended topic. Creating the subscription does not replace that permission.

**Key points**
- One queue per independent subscriber; multiple workers on one queue share the work.
- Standard delivery requires a handler that tolerates duplicates and does not assume order.
- Publish to a topic ARN, consume from a queue URL, and subscribe using the queue ARN.

## From Publish to Commit

An event needs an identity that survives retries. This example sends a small, versioned body such as `order-placed.v1:9b1fbab9-895f-4da0-bb4d-2dede1e501ee:42`: the first field names the event and its format version, the second is the event ID, and the third is the order ID. Generate the event ID when you record the event, not every time you send it. The compact format keeps the example focused on delivery; if you use JSON, the same identity rule applies.

Configure the SQS subscriptions with **raw message delivery**. With raw delivery, the SQS message body contains the published event text. Without it, the body contains an SNS notification envelope, a JSON object that holds the original text in its `Message` field. The parser below expects the raw body. Set the attribute on each subscription that uses that parser.

```mermaid
flowchart LR
    A["Recorded event ID"] --> B["Publish body"]
    B --> C["SNS topic"]
    C --> D["Raw SQS body"]
    D --> E["Warehouse transaction"]
    E --> F["Delete from SQS"]
```
1. `Recorded event ID` identifies the business event. The publisher carries it into `Publish body`, where it remains the same across retries.
2. `Publish body` goes to `SNS topic`. A successful publish response means SNS accepted it, not that a subscriber processed it.
3. `SNS topic` sends a copy to the subscribed queue. With raw delivery enabled, `Raw SQS body` contains the event text without the SNS envelope.
4. The worker parses `Raw SQS body` and opens `Warehouse transaction`. It records that it handled the event and creates a warehouse task in one database commit.
5. Only after `Warehouse transaction` commits does the worker `Delete from SQS`. That order trades a possible repeat delivery for protection against losing work.

The SDK clients are shared beans: creating a client per message would repeatedly create and tear down client resources, including HTTP connections. The SDK uses its default credentials provider chain when you do not supply credentials explicitly. In a deployed application, give the publisher and worker identities permissions appropriate to their roles rather than embedding keys in `application.yml`.

```java
package com.example.messaging;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.sns.SnsClient;
import software.amazon.awssdk.services.sqs.SqsClient;

@Configuration(proxyBeanMethods = false)
public class MessagingClients {
    @Bean(destroyMethod = "close")
    SnsClient snsClient(@Value("${app.messaging.region}") String region) {
        return SnsClient.builder().region(Region.of(region)).build();
    }

    @Bean(destroyMethod = "close")
    SqsClient sqsClient(@Value("${app.messaging.region}") String region) {
        return SqsClient.builder().region(Region.of(region)).build();
    }
}
```

Keep parsing separate from delivery. Reject an unknown event version rather than applying it under the assumption that its fields still mean the same thing.

```java
package com.example.messaging;

import java.util.UUID;

public record OrderPlaced(UUID eventId, long orderId) {
    public String toBody() {
        return "order-placed.v1:" + eventId + ":" + orderId;
    }

    public static OrderPlaced fromBody(String body) {
        String[] fields = body.split(":", -1);
        if (fields.length != 3 || !fields[0].equals("order-placed.v1")) {
            throw new IllegalArgumentException("Unsupported order event");
        }
        return new OrderPlaced(UUID.fromString(fields[1]), Long.parseLong(fields[2]));
    }
}
```

`OrderPublisher` can be called by a process that reads previously recorded events. The value returned by `publish` is the SNS message ID, useful for tracing that publish, not the identity on which the warehouse deduplicates.

```java
package com.example.messaging;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import software.amazon.awssdk.services.sns.SnsClient;

@Component
public class OrderPublisher {
    private final SnsClient sns;
    private final String topicArn;

    public OrderPublisher(
            SnsClient sns,
            @Value("${app.messaging.orders-topic-arn}") String topicArn) {
        this.sns = sns;
        this.topicArn = topicArn;
    }

    public String publish(OrderPlaced event) {
        return sns.publish(request -> request
                .topicArn(topicArn)
                .message(event.toBody())).messageId();
    }
}
```

The warehouse needs a durable record of processed event IDs. A unique database constraint, unlike an in-memory set, works across worker replicas and restarts. `warehouse_task` represents work handed off durably to the warehouse application, not a parcel already shipped.

```sql
CREATE TABLE warehouse_processed_event (
    event_id uuid PRIMARY KEY
);

CREATE TABLE warehouse_task (
    order_id bigint PRIMARY KEY
);
```

The event ID protects against repeated delivery of the same event. The primary key on `warehouse_task` expresses a different business rule: this example wants at most one warehouse task per order, even if distinct events refer to that order. Do not substitute `order_id` for `event_id` in the processed-event table. A later event for the same order may need different handling.

```java
package com.example.messaging;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

@Component
public class WarehouseHandler {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    public WarehouseHandler(JdbcTemplate jdbc, TransactionTemplate transactions) {
        this.jdbc = jdbc;
        this.transactions = transactions;
    }

    public void handle(OrderPlaced event) {
        transactions.executeWithoutResult(status -> {
            int inserted = jdbc.update("""
                    INSERT INTO warehouse_processed_event (event_id)
                    VALUES (?)
                    ON CONFLICT (event_id) DO NOTHING
                    """, event.eventId());
            if (inserted == 0) {
                return;
            }

            // Commit the deduplication record and the task together.
            jdbc.update("""
                    INSERT INTO warehouse_task (order_id)
                    VALUES (?)
                    ON CONFLICT (order_id) DO NOTHING
                    """, event.orderId());
        });
    }
}
```

`pollOnce` is the worker’s unit of polling, not a scheduler. Call it repeatedly from a dedicated worker loop with no surrounding database transaction. A **long poll** lets SQS wait for a message rather than answering immediately when the queue is empty. A **visibility timeout** is the period during which SQS normally hides a received message from other consumers. This example requests one message, waits up to 20 seconds for a receive, and gives the handler 60 seconds of visibility after receipt. Those values illustrate separate clocks; they are not a throughput recommendation.

```java
package com.example.messaging;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import software.amazon.awssdk.services.sqs.SqsClient;
import software.amazon.awssdk.services.sqs.model.Message;

@Component
public class WarehousePoller {
    private final SqsClient sqs;
    private final WarehouseHandler handler;
    private final String queueUrl;

    public WarehousePoller(
            SqsClient sqs,
            WarehouseHandler handler,
            @Value("${app.messaging.warehouse-queue-url}") String queueUrl) {
        this.sqs = sqs;
        this.handler = handler;
        this.queueUrl = queueUrl;
    }

    public void pollOnce() {
        for (Message message : sqs.receiveMessage(request -> request
                .queueUrl(queueUrl)
                .waitTimeSeconds(20)
                .maxNumberOfMessages(1)
                .visibilityTimeout(60)).messages()) {
            handler.handle(OrderPlaced.fromBody(message.body()));

            // If handling throws, leave the message available for retry.
            sqs.deleteMessage(request -> request
                    .queueUrl(queueUrl)
                    .receiptHandle(message.receiptHandle()));
        }
    }
}
```

If `handle` returns normally, either its changes committed or the event was already processed. Both outcomes permit deletion. If parsing or the transaction fails, the exception exits `pollOnce` before deletion. The caller should record the failure and continue polling; a network failure should not permanently stop the loop or cause it to retry calls in a tight loop. Keep this worker off checkout request threads.

**Key points**
- Persist the business event ID before publishing and reuse it on retries.
- Raw delivery changes the wire body; configure it to match the parser.
- Record deduplication and the warehouse task in one transaction, then delete from SQS.

## Under the Hood

There are three separate points of success: SNS accepts a publish, SQS makes a subscriber’s copy available, and the worker commits its application changes. Nobody holds one transaction across all three. The calling process can fail between any two steps, so the handler must make safe progress whenever the same event comes back.

```mermaid
sequenceDiagram
    participant App as Publisher
    participant Topic as SNS
    participant Queue as SQS
    participant Work as Warehouse worker
    participant Db as PostgreSQL
    App->>Topic: Publish event body
    Topic-->>App: Return SNS message ID
    Topic->>Queue: Deliver subscriber copy
    Work->>Queue: ReceiveMessage
    Queue-->>Work: Return body and handle
    Work->>Db: Insert event ID and task
    Db-->>Work: Commit transaction
    Work->>Queue: Delete using handle
    Queue-->>Work: Return delete response
```
1. `Publisher` calls `SNS` with the topic ARN and event body. The SDK builds and signs the `Publish` request using the configured region and the resolved credentials.
2. `SNS` returns an SNS message ID to `Publisher` for the accepted publish. The response does not wait for `Warehouse worker`; delivery and the progress of the publisher are independent.
3. `SNS` delivers the subscriber copy to `SQS`. The topic’s subscriptions determine its destinations, and the warehouse queue’s access policy must permit delivery.
4. `Warehouse worker` calls `ReceiveMessage` on `SQS`. A long poll can wait if no message is available.
5. `SQS` returns the body and a receipt handle to `Warehouse worker`. The handle identifies this receive for operations such as deletion. Receiving starts the visibility timeout; it does not delete the message.
6. `Warehouse worker` sends the inserts to `PostgreSQL`. The first insert either claims a new event ID or finds that the event has already been recorded. Only a new claim can create the task.
7. `PostgreSQL` commits the transaction. On the duplicate path, there are no new changes to commit. On an error path, the worker does not proceed to deletion.
8. `Warehouse worker` calls `DeleteMessage` on `SQS` using the returned handle. It does not use the order ID, event ID, or SNS message ID as a receipt handle.
9. `SQS` returns the delete response to `Warehouse worker`. If the worker does not see that response, it cannot infer from the missing response whether deletion happened.

### Startup and the Polling Thread

At startup, Spring constructs the `SnsClient` and `SqsClient` beans and injects them into the components that need them. Building an SDK client does not create a topic, create a queue, or start a polling thread. The subscriptions and access policies must already exist, and the application must own the worker loop that calls `pollOnce`.

At runtime, the synchronous client calls block their calling threads. A warehouse worker waiting in `receiveMessage` is waiting for an HTTP response, not holding an open Spring database transaction. Once a body arrives, `TransactionTemplate` begins the JDBC transaction through Spring’s transaction manager. `JdbcTemplate` executes the inserts on the transaction’s connection. Only after the transaction completes does the thread make the next SQS call.

PostgreSQL uses the unique index for `warehouse_processed_event` to arbitrate concurrent inserts of the same ID. If worker A is still processing and worker B receives the same event, B can wait on A’s transaction. At PostgreSQL’s default `READ COMMITTED` isolation, if A commits, B’s `ON CONFLICT DO NOTHING` inserts zero rows. If A rolls back, B can claim the event ID and attempt the task insert. At `REPEATABLE READ` or `SERIALIZABLE`, a conflicting insert can instead fail with a serialization error, requiring a transaction retry. A separate `SELECT` followed by an unconditional write would leave a race between observing that the row is missing and acting on that observation.

### The Clocks That Matter

The long-poll wait controls how long SQS can wait before returning a receive response. The client’s HTTP response timeout must allow for that wait plus network overhead; otherwise an idle queue can look like a series of failed receives. The visibility timeout controls how long a **received** message stays hidden. It runs while the worker parses the message, waits for a JDBC connection or database lock, executes SQL, and prepares to delete it.

If the message is received again after visibility expires, that receive gets a new receipt handle and carries the same business event ID. Use the latest receipt handle returned for a receive when deleting that delivery. The receipt handle is not a lock on your database work. A standard queue can also deliver duplicates even when you choose a sensible visibility timeout, so increasing the timeout is not an alternative to the unique constraint.

### See It Yourself

With a debugger attached to the worker, put a breakpoint just after `handler.handle(...)` and before `sqs.deleteMessage(...)`. Use a development queue with no other consumers. Publish one event, wait for the breakpoint, and query PostgreSQL:

```sql
SELECT event_id FROM warehouse_processed_event
WHERE event_id = '9b1fbab9-895f-4da0-bb4d-2dede1e501ee';

SELECT order_id FROM warehouse_task WHERE order_id = 42;
```

Use the same event ID and order ID in your test message. The rows are already committed at the breakpoint. Use a development queue with no redrive policy or a receive limit that permits another delivery. Stop the first worker before it deletes the message. After visibility expires, start another worker and wait for it to receive the same event. On that receive, `inserted` is `0`, and the worker proceeds to deletion without creating a second task. This exercise demonstrates why the safe order is **commit, then delete**, not why SQS would deliver only once.

**Key points**
- Publish acceptance, delivery to a queue, and database commit are separate outcomes.
- Long polling uses the worker thread but should not hold a database connection.
- The unique index resolves duplicate claims; the receipt handle identifies a receive.

## Plan for Failure and Load

The dangerous failure is not always an exception. Some calls succeed remotely while the caller times out. Some outages affect only one subscriber. Decide what can safely happen again before tuning retry counts or adding workers.

```mermaid
flowchart TD
    A["Receive message"] --> B{"Parsed and commit succeeded from the worker's perspective?"}
    B -->|Yes| C["Request deletion"]
    B -->|No| D["Do not request deletion"]
    C --> E{"Delete result?"}
    E -->|Success response| F["Continue polling"]
    E -->|Definitive rejection| H["Undeleted message can become eligible after visibility expires"]
    E -->|Ambiguous failure| G["Deletion outcome unknown"]
    D --> H
    G -->|If still present| H
    H --> I["Later receive attempt"]
    I --> L{"Would another receive exceed configured maxReceiveCount?"}
    L -->|No or no redrive policy| J["Can be delivered again"]
    L -->|Yes| K["Redrive to the dead-letter queue"]
```
1. The worker requests deletion only after parsing succeeds and the handler returns after a successful commit. A successful no-op transaction for an already processed event qualifies.
2. A successful delete response lets the worker continue polling. It is not a guarantee against redelivery on a standard queue.
3. A definitive rejection is different from a timeout with an unknown outcome. If the message remains in the queue, it can become eligible for another receive after visibility expires.
4. If parsing fails or the worker cannot establish that the transaction committed, it skips deletion. A later delivery is safe even if PostgreSQL committed but the worker did not learn the outcome.
5. Visibility expiry alone does not redrive a message. With a redrive policy configured, SQS can move the message to the DLQ instead of returning a receive that would exceed `maxReceiveCount`.

### Do Not Delete Before the Work

This alternative compiles, but its order is wrong. If SQS removes the only available copy and `handle` then fails before committing a new task, the warehouse can be left with neither a durable task nor a message to retry.

```java
package com.example.messaging;

import software.amazon.awssdk.services.sqs.SqsClient;
import software.amazon.awssdk.services.sqs.model.Message;

public class DeleteFirstWarehouseWorker {
    public void process(
            SqsClient sqs, String queueUrl, Message message, WarehouseHandler handler) {
        // Wrong: a failure after deletion can lose the warehouse task.
        sqs.deleteMessage(request -> request
                .queueUrl(queueUrl)
                .receiptHandle(message.receiptHandle()));
        handler.handle(OrderPlaced.fromBody(message.body()));
    }
}
```

The right order is the one in `WarehousePoller`: call the handler outside any enclosing transaction, wait for its database commit, and then delete the message. The remaining gap is acceptable only because a repeat can be processed safely. If the effect is an external call, such as buying a shipping label, a local transaction cannot roll back that call. Record a durable task locally and give the downstream operation a stable idempotency key if its API supports one. If it does not, design for reconciliation when you cannot tell whether the previous attempt succeeded.

### Separate Delivery Failures From Processing Failures

A **dead-letter queue**, or DLQ, holds failed messages away from normal processing. An **SQS redrive policy** on `warehouse-orders` names its DLQ and sets `maxReceiveCount`, the receive threshold. This catches a body that cannot be parsed or a message that repeatedly fails warehouse processing. Inspect and fix the cause before moving messages back; replaying the same incompatible format just repeats the failure.

An **SNS subscription DLQ** covers a different boundary. It is an SQS queue that holds copies SNS could not deliver to the subscription endpoint after applicable delivery attempts. If SNS cannot send to `warehouse-orders` because the queue policy blocks it, `WarehousePoller` never sees that message and the warehouse queue’s redrive policy cannot help. Monitor these two DLQs separately so the on-call engineer knows where to look first.

### Scale to the Slowest Dependency

Visibility starts when a batch is received, not separately when your code starts handling each message. Suppose a worker receives ten messages and spends eight seconds on each, one at a time. Under those assumptions, the tenth does not start until 72 seconds after the receive. With a 60-second visibility timeout it may already be running on a second worker. Receive fewer at a time, bound concurrent work, or use `ChangeMessageVisibility` with the current receipt handle to extend visibility for work you are still making progress on. Extensions also delay recovery if a worker extends visibility and then dies.

Use both visible backlog and age to diagnose load. SQS exposes `ApproximateNumberOfMessagesVisible` and `ApproximateAgeOfOldestMessage` in CloudWatch. A growing backlog with rising age tells you the worker fleet is not keeping up; it does not tell you that adding workers will help. If database connections are saturated, more workers can increase lock waits and visibility expirations. Set a concurrency limit that leaves room for the rest of the application. Track DLQ arrivals and handler failures separately: the age of messages left in the source queue cannot tell you whether failed orders are piling up elsewhere.

**Key points**
- Never delete before durable processing; design for a repeat after commit.
- SQS redrive covers consumer failures; an SNS subscription DLQ covers endpoint delivery failures.
- Size receive batches and worker concurrency around processing time and downstream capacity.

## What SQS and SNS Are NOT

The distinction to keep is that routing, delivery, and business correctness are different jobs. Before adding infrastructure, name which one you are trying to solve.

```mermaid
flowchart TD
    A["What must be guaranteed?"] --> B["No duplicate business effect"]
    A --> C["Apply events in order within a group"]
    A --> D["Read old events again"]
    B --> E["Idempotent handler"]
    C --> F["Ordered publishing, FIFO delivery, and serial handling per group"]
    D --> G["Retained event history"]
```
1. `What must be guaranteed?` is a choice about the requirement, not a choice about which service name sounds closest. The three branches can apply to the same system.
2. For `No duplicate business effect`, build an `Idempotent handler`. In the warehouse example, PostgreSQL prevents repeated processing from creating another task. That does not guarantee that processing eventually succeeds.
3. To `Apply events in order within a group`, publish in the required order, use a FIFO path and a message group ID, and apply messages serially within each group, including when a receive returns several messages in that group. Handle failures and gaps before applying dependent events. Separate groups avoid sharing a single FIFO ordering constraint.
4. For `Read old events again`, choose a `Retained event history` with an explicit replay policy. Do not assume a standard topic or a consumed work queue provides one.

### Not Exactly-Once Business Processing

A delivery setting does not make a database commit and an SQS delete atomic. Even when a send is deduplicated, the worker can still commit and then crash before deleting. For this application, the database enforces at most one warehouse task row per order, and a replay of an already recorded event produces no additional work. Do not extend that promise to a carrier call that the database cannot control.

### Not Global Ordering for Free

FIFO means *first in, first out*. Consider an SNS FIFO topic feeding an SQS FIFO queue when order matters for events about the same order. Use a **message group ID** to identify the stream whose order matters, for example `order-42`. Pick the group according to the business rule: putting every order in one group introduces unnecessary waiting. A message that cannot be processed can hold up later work in that group. If you move a failed message to a DLQ so later messages can proceed, account for that gap before claiming the business processed every event in order.

### Not a Permanent Event History

An SQS queue retains undeleted messages for a configured period; deleting work removes it from normal consumption. A new subscriber to the standard SNS topic in this lesson does not receive a replay of past publishes. If a new team needs last quarter’s orders, build an explicit backfill from an authoritative store or use an event history designed for replay. A DLQ is a place to investigate failures, not a record of everything that happened.

**Key points**
- Message delivery guarantees do not replace application-level idempotency.
- FIFO orders messages within a group; the group key sets the scope of waiting.
- Plan for backfill separately from normal queue processing.

## Putting It All Together

There is one gap on the publishing side, too. If the order API commits an order and then calls SNS, a crash between those operations leaves a saved order with no event. Publishing first just reverses the failure: subscribers can act on an order the API never commits. A **transactional outbox** is a table of events to publish, written in the same transaction as the business change.

```mermaid
flowchart LR
    A["Checkout transaction"] --> B["Order row"]
    A --> C["Outbox row"]
    C --> D["Outbox relay"]
    D --> E["OrderPlaced topic"]
    E --> F["Warehouse queue"]
    E --> G["Email queue"]
    D -->|After acceptance| H["Mark outbox row sent"]
```
1. `Checkout transaction` writes `Order row` and `Outbox row` together. Either both rows commit or neither does, so there is no committed order without its event record.
2. `Outbox relay`, a process that publishes pending outbox events, reads the committed `Outbox row` and sends its stored body to `OrderPlaced topic`.
3. `OrderPlaced topic` routes independent copies to `Warehouse queue` and `Email queue`. Each subscriber controls its own processing rate and failures.
4. `Outbox relay` reaches `Mark outbox row sent` **After acceptance** from SNS, not after downstream processing. If it crashes between acceptance and updating the row, it may publish again with the same event ID.

Here is the publishing handoff in SQL for an application that already has an `orders` table. The identity in the body matches the row’s `event_id`; this is the value the relay must preserve when it retries.

```sql
CREATE TABLE order_outbox (
    event_id uuid PRIMARY KEY,
    body text NOT NULL,
    sent_at timestamptz
);

BEGIN;
INSERT INTO orders (id) VALUES (42);
INSERT INTO order_outbox (event_id, body)
VALUES (
    '9b1fbab9-895f-4da0-bb4d-2dede1e501ee',
    'order-placed.v1:9b1fbab9-895f-4da0-bb4d-2dede1e501ee:42'
);
COMMIT;
```

For a first deployment, a single relay can read committed rows with `sent_at IS NULL`, call `OrderPublisher` with the parsed event, and set `sent_at` after SNS responds. Keep the network call outside the checkout transaction. If you add relay replicas, coordinate who claims pending rows; otherwise replicas can publish the same row concurrently. Coordination reduces avoidable duplicates, but it does not close the gap between SNS accepting a publish and PostgreSQL recording that acceptance.

An outbox adds a table, a relay, and a new place for work to accumulate. Monitor the oldest unsent row as well as the oldest visible queue message. If rows are aging but the warehouse queue is empty, the publisher may be stuck. If the relay is current and only the warehouse queue is aging, check warehouse capacity. If the SNS subscription DLQ is growing, check the delivery boundary before tuning warehouse workers.

Verify the system by stopping the warehouse worker while leaving email running. Place an order and check that email can process its copy while the warehouse copy waits. Restart the warehouse worker, verify the task, and publish the same event ID again. For the rollback test, publish a fresh event ID for a new order. Force a failure after both inserts but before commit, then verify that neither row exists before letting the worker retry. These checks distinguish independent delivery, safe replay, and transaction rollback; a successful SNS publish alone proves none of them.

**Key points**
- Write the order and its outbox event in the same database transaction.
- Reuse the event ID when the relay retries; consumers must still handle duplicates.
- Observe publisher lag, subscriber backlog, and dead-letter arrivals as separate signals.
