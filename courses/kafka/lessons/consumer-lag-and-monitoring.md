# Consumer Lag and Monitoring

At 09:14, the checkout dashboard says the Kafka consumers are healthy. All four application instances are running. Yet an order placed two minutes ago still has no receipt. The question on call is not “Is the application up?” It is “Where did those two minutes go?”

The team graphs one number: the sum of the group’s committed offset gaps across all four partitions. That number rises, so they add a fifth instance. Nothing changes. One partition, an ordered slice of a Kafka topic, holds most of the backlog. The fifth instance is idle because there are only four partitions and each already has an owner.

The next dashboard shows each partition separately. Every record has an offset, its position within the partition. The dashboard compares the broker’s readable boundary with the consumer group’s committed offset, the saved position from which the group can resume. One partition accounts for nearly the entire gap.

The team checks receipt age and the duration of calls to the email provider. The affected partition carries a large customer’s orders, and its worker is waiting on slow provider calls. The response is now specific: fix the slow dependency, confirm that completed work is catching up, and verify that customers are getting receipts on time.

**Consumer lag is the per-partition distance, measured in offset positions, between a specified end boundary and a specified consumer progress position.**

## Decide Which Lag You Mean

A Kafka topic is a named stream of records split into partitions. A consumer group is a set of consumers sharing the work: within the group, at most one member owns a given partition at a time. You measure progress for a group and partition together. The offset `12400` on partition 2 tells you nothing about progress on partition 0.

Start with three positions whose meanings you can defend. The **end offset** is an exclusive boundary: end `12400` means that `12400` is not yet below the chosen boundary. For a `read_uncommitted` consumer, the end reported by Kafka’s consumer offset API is the **high watermark**, the replicated boundary available for reads. For a `read_committed` consumer, it is the **last stable offset**, which stops at the first unresolved transaction if one holds back the readable boundary. A transaction is a unit of writes that Kafka makes visible to committed readers only after it commits.

The **consumer position** is the next offset from which the Kafka client reads, not a checkpoint for unfinished business work. The next delivered record can have a higher offset. A poll can advance the position past filtered offsets even after the last record it returns. The **committed offset** is the group’s saved next offset. A consumer can receive a batch from `poll`, advance its position for the partition, and then spend seconds processing the batch before it commits. A commit tells Kafka where to resume. It does not prove the external operation succeeded unless the application commits only after that operation succeeds.

Suppose partition 2 has end `12400`, consumer position `12380`, and committed offset `12300`. Position lag is `20`; committed lag is `100`. The difference, `80`, is the offset span the client has passed but not checkpointed. It can include finished work waiting for a commit, work still running, and offsets that were never delivered. Neither subtraction gives you seconds or an exact record count: compaction, transaction markers, and records skipped under committed isolation can leave gaps.

```mermaid
flowchart LR
    A["Committed offset 12300"] -->|"Passed, not checkpointed"| B["Consumer position 12380 (next read offset)"]
    B --> C["Readable end 12400"]
```

1. **Committed offset 12300** is the saved restart point for this group on this partition. The client has passed the span from there to **Consumer position 12380**, but the saved checkpoint does not cover it.
2. **Consumer position 12380** is where the client reads next. The span from there to **Readable end 12400** is the client’s remaining offset distance to that boundary.
3. **Readable end 12400** is exclusive. Measuring from **Committed offset 12300** all the way to this boundary gives `100` offset positions of committed lag.

Choose the boundary to match the question. For crash recovery and group progress, graph committed lag against the end the application can read. For client diagnosis, inspect position lag. If you intentionally compare a committed reader’s checkpoint to the high watermark, label that series differently: a large value can include records the application cannot read yet. That discrepancy is useful for detecting a transaction holding back visibility, not for assigning blame to the consumer.

**Key points**
- Name both the end boundary and the progress position in every lag metric.
- Offsets mark positions; offset distance is neither elapsed time nor an exact record count.
- Inspect each partition before drawing conclusions from a group total.

## Measure the Receipt Consumer

Use a receipt worker that consumes `order-receipts` in group `receipt-workers`. It sends the order body to an internal receipt service and treats a successful HTTP response as the point at which the service has accepted durable responsibility for the receipt. That contract matters: if the service responds before it has saved anything, the Kafka checkpoint can move past work that still exists only in memory.

The example uses a Spring Boot application with `org.springframework.boot:spring-boot-starter-kafka` and `org.springframework.boot:spring-boot-starter-restclient`. Each record value is a JSON string containing the order data. The receipt service must recognize repeated `Idempotency-Key` values and return success for a request it has already durably accepted. The example builds that key from the topic, partition, and offset so it stays stable across redelivery of the same record.

```yaml
spring:
  kafka:
    bootstrap-servers: localhost:9092
    consumer:
      group-id: receipt-workers
      enable-auto-commit: false
      isolation-level: read_committed
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      properties:
        "[max.poll.records]": 25
    listener:
      ack-mode: record

receipts:
  service-url: http://localhost:8081
```

The listener processes one record at a time on its consumer thread. Record acknowledgment mode tells the container to commit after a record listener returns successfully. The HTTP client has connection and read timeouts so an unresponsive service does not leave the thread waiting indefinitely on either of those operations. Those are not a single wall-clock deadline for the whole poll batch.

```java
package com.example.receipts;

import java.time.Duration;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class ReceiptApplication {

    public static void main(String[] args) {
        SpringApplication.run(ReceiptApplication.class, args);
    }

    @Bean
    RestClient receiptClient(@Value("${receipts.service-url}") String serviceUrl) {
        var requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(Duration.ofSeconds(1));
        requestFactory.setReadTimeout(Duration.ofSeconds(2));
        return RestClient.builder()
                .baseUrl(serviceUrl)
                .requestFactory(requestFactory)
                .defaultStatusHandler(status -> !status.is2xxSuccessful(), (request, response) -> {
                    throw new IllegalStateException(
                            "Expected a 2xx receipt response; got " + response.getStatusCode());
                })
                .build();
    }
}

@Component
class ReceiptListener {

    private final RestClient receiptClient;

    ReceiptListener(RestClient receiptClient) {
        this.receiptClient = receiptClient;
    }

    @KafkaListener(topics = "order-receipts")
    void receive(ConsumerRecord<String, String> record) {
        String receiptKey = "%s:%d:%d".formatted(
                record.topic(), record.partition(), record.offset());

        receiptClient.post()
                .uri("/receipts")
                .contentType(MediaType.APPLICATION_JSON)
                .header("Idempotency-Key", receiptKey)
                .body(record.value())
                .retrieve()
                .toBodilessEntity(); // Wait for acceptance before returning.
    }
}
```

```mermaid
flowchart LR
    A["order-receipts"] --> B["ReceiptListener"]
    B --> C["Receipt service"]
    C -->|"2xx after durable acceptance"| B
    B -->|"Normal return"| D["Container commit"]
    B -->|"Exception"| E["Container error handler"]
    E -->|"Recovery can advance the checkpoint"| D
```

1. **order-receipts** supplies a record through the listener container to **ReceiptListener**. The record carries its topic, partition, offset, and JSON body.
2. **ReceiptListener** calls **Receipt service** with a stable key, so a replay after a failed commit can identify the same request.
3. **Receipt service** returns a **2xx response after durable acceptance**. A connection failure or non-2xx response causes the listener to throw instead of returning normally.
4. A **Normal return** allows the **Container commit** for this record. An **Exception** goes to the **Container error handler**. By default, that handler can log and skip a failed record after retries, allowing the checkpoint to advance without receipt acceptance. Track skips and dead-letter publications separately. If acceptance must precede checkpoint advancement, configure a failure policy that does not skip unaccepted records.

For a first look at a live group, use Kafka’s group CLI from a Kafka distribution. `CURRENT-OFFSET` refers to the saved group offset, not the in-memory delivery position. Use its lag column for a quick view, but do not use that column as proof of lag to the last stable offset. The explicit isolation choice in the programmatic sample below makes that boundary unambiguous.

```bash
bin/kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 \
  --describe --group receipt-workers
```

For a recurring collector, reuse an `Admin` client and query from outside the worker. A stopped application cannot report that its own group has stopped progressing. This one-shot program is the core of such a collector. Its partition comes from the command line so an absent commit does not make the partition disappear. A collector for the whole topic should obtain the partition inventory from topic metadata rather than derive it from the list of commits.

```java
package com.example.receipts;

import java.util.Map;
import java.util.concurrent.TimeUnit;

import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.AdminClientConfig;
import org.apache.kafka.clients.admin.ListOffsetsOptions;
import org.apache.kafka.clients.admin.OffsetSpec;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.IsolationLevel;
import org.apache.kafka.common.TopicPartition;

public class ReceiptLagSample {

    public static void main(String[] args) throws Exception {
        if (args.length != 1) {
            throw new IllegalArgumentException("Supply one partition number");
        }

        String groupId = "receipt-workers";
        var partition = new TopicPartition(
                "order-receipts", Integer.parseInt(args[0]));
        var options = new ListOffsetsOptions(IsolationLevel.READ_COMMITTED);

        try (Admin admin = Admin.create(Map.of(
                AdminClientConfig.BOOTSTRAP_SERVERS_CONFIG, "localhost:9092"))) {
            OffsetAndMetadata checkpoint = admin.listConsumerGroupOffsets(groupId)
                    .partitionsToOffsetAndMetadata()
                    .get(5, TimeUnit.SECONDS)
                    .get(partition);

            if (checkpoint == null) {
                System.out.printf("%s %s no committed offset%n", groupId, partition);
                return; // Missing progress is not zero lag.
            }

            long earliest = admin.listOffsets(
                            Map.of(partition, OffsetSpec.earliest()), options)
                    .partitionResult(partition)
                    .get(5, TimeUnit.SECONDS)
                    .offset();

            long readableEnd = admin.listOffsets(
                            Map.of(partition, OffsetSpec.latest()), options)
                    .partitionResult(partition)
                    .get(5, TimeUnit.SECONDS)
                    .offset();

            long committed = checkpoint.offset();
            if (committed < earliest || committed > readableEnd) {
                System.out.printf(
                        "%s %s inconsistent sample committed=%d earliest=%d end=%d%n",
                        groupId, partition, committed, earliest, readableEnd);
                return;
            }

            System.out.printf("%s %s committed=%d end=%d lag=%d%n",
                    groupId, partition, committed, readableEnd, readableEnd - committed);
        }
    }
}
```

These are separate requests, not one atomic snapshot. They can straddle an offset reset, retention advancing the earliest available position, or a change in the partition end. If the sample is inconsistent, retry and expose its status rather than rounding it to zero. If the checkpoint is consistently below the earliest available offset, the group cannot resume at the saved position. The offset range below the log start is unavailable, but the gap alone does not establish that any unread business records were lost.

**Key points**
- Commit after the durable acceptance that defines success for your service.
- Use a separate collector and explicitly select the same isolation as the application.
- Distinguish measured lag, absent commits, invalid samples, and collector failures.

## Under the Hood

The line `@KafkaListener(topics = "order-receipts")` describes an endpoint. At startup, Spring Kafka’s `KafkaListenerAnnotationBeanPostProcessor` discovers that method on the bean and registers a listener endpoint. The `KafkaListenerEndpointRegistry` manages the resulting containers. The listener container factory uses the configured consumer factory, which supplies a Kafka `Consumer`. A concurrent container can create multiple child `KafkaMessageListenerContainer` instances; each child runs its own consumer loop.

Spring does not create an application thread for each assigned partition. A child container runs the loop on a consumer thread, which calls `poll` and invokes the record listener. One child can own several partitions, and slow processing on that thread delays the next poll for all of them. Kafka’s client also runs protocol work: with the classic group protocol, for example, a heartbeat thread can keep the membership alive while the listener is busy, but it does not remove the limit on time between calls to `poll`.

At runtime, the client obtains metadata to locate partition leaders. It also finds the **group coordinator**, the broker responsible for managing membership and committed offsets for the group. Partition data comes from the fetch path; the group checkpoint comes from the coordinator. These are different responsibilities even when the same broker happens to serve both. The coordinator stores group checkpoints in Kafka’s internal `__consumer_offsets` topic. It does not query the checkout database or the receipt service to validate a checkpoint.

```mermaid
sequenceDiagram
    participant C as Container
    participant K as Consumer
    participant G as Coordinator
    participant B as Broker
    participant L as Listener
    C->>K: poll
    K->>G: Join and get assignment
    G-->>K: Assigned partitions
    K->>G: Fetch committed offsets
    G-->>K: Saved next offsets
    K->>B: Fetch records
    B-->>K: Records and end boundaries
    K-->>C: Return polled records
    C->>L: Invoke receive
    L-->>C: Return after receipt accepted
    C->>K: commitSync
    K->>G: OffsetCommit request
    G-->>K: Commit response
    K-->>C: Commit completes
```

1. **Container** calls `poll` on **Consumer**. The first polls drive group startup; the join and checkpoint steps are not repeated for every record or every steady-state poll.
2. **Consumer** uses the group protocol to join through **Coordinator** and obtain its assigned partitions. **Coordinator** returns or communicates the assignment through the protocol; the diagram collapses membership exchanges rather than prescribing one request format for both Kafka group protocols.
3. **Consumer** requests committed offsets from **Coordinator** for its assignment. **Coordinator** returns the saved next offsets. If a partition has no usable checkpoint, the client follows its configured offset reset policy.
4. **Consumer** sends fetch requests to **Broker**. **Broker** returns batches of records and boundary information, including the high watermark and, for committed reads, the last stable offset. Fetching can be pipelined; a call to `poll` does not necessarily make a fresh network round trip.
5. **Consumer** returns polled records to **Container**. The client advances its delivery position for records returned by the poll. It does not wait for business logic to finish before advancing that position.
6. **Container** invokes `receive` on **Listener**. **Listener** returns only after the receipt service accepts the work; until then the container’s consumer thread cannot finish this invocation and move on.
7. **Container** calls `commitSync` on **Consumer** on the illustrated success path, with synchronous commits and record acknowledgment mode. The checkpoint for the handled partition is the record’s offset plus one, not the last record returned by the entire poll.
8. **Consumer** sends an `OffsetCommit` request to **Coordinator**. **Coordinator** validates the commit and updates the group checkpoint. Its successful response lets **Consumer** complete the commit call and return control to **Container**. If the response instead reports an error, the normal success path in the diagram does not apply.

The keys for both delivered records and offset tracking are represented in the client by `TopicPartition`. A poll returns a `ConsumerRecords` batch grouped by partition, while an explicit commit can carry a map from `TopicPartition` to `OffsetAndMetadata`. This separation lets the container commit only the work it considers handled, even when the client already returned more records. The cost of record commits is more coordinator traffic and more time spent waiting for commit responses. Committing less often can reduce that cost, but increases the work replayed after a crash and makes the committed-lag graph move in larger steps.

The external collector follows neither the delivery loop nor the listener. `Admin.listConsumerGroupOffsets` looks up group checkpoints through the coordinator. `Admin.listOffsets` queries the partition offset boundary through the broker that leads the partition. The collector joins the two results by `TopicPartition` and subtracts. It does not join the consumer group, trigger an assignment, or read record payloads. Batch partition lookups in production; issuing multiple requests per partition per scrape turns monitoring itself into avoidable broker work.

### See It Yourself

Set breakpoints in `ReceiptListener.receive` and in `KafkaConsumer.commitSync`. In a local run, delay the receipt response by less than the two-second read timeout, or pause only the consumer thread in `receive` before the HTTP call, keeping the full time between polls below `max.poll.interval.ms`. In another process, repeat the group describe command. The listener has the record but the group checkpoint has not yet moved. Let the service respond, then step to the commit. With a quiet test partition and a successful commit, the checkpoint advances to the handled offset plus one.

To watch without pausing the process, enable the Spring Kafka listener logger in a local configuration. Compare its activity with the group CLI or the explicit-isolation sampler. Keep debug logging scoped and temporary: it adds noise and can perturb the timing you are trying to measure.

```yaml
logging:
  level:
    org.springframework.kafka.listener: DEBUG
```

**Key points**
- Polling can advance the client’s read position; a successful commit saves the group’s restart offset, which need not move forward.
- Partitions share a consumer thread when assigned to the same child container.
- Fetches, group checkpoints, and receipt acceptance happen in different systems.
- An external lag reading joins two broker-side observations; it is not a snapshot of application work.

## Diagnose Before You Scale

Suppose a five-minute sample shows partition 2’s end rising by `24000` positions and its committed offset rising by `18000`. Its committed lag grew by `6000`, or `20` offset positions per second over that interval. That is evidence of a growing gap, not a throughput benchmark. Check that the samples did not straddle a reset, and use business completion counts if you need a rate in receipts per second.

Look at the maximum partition lag alongside the group sum. The sum gives the group’s total offset distance; the maximum gives the size of the largest partition gap. Use the per-partition series to identify which partition has that gap. Compare the end and commit slopes per partition. If every partition falls behind and workers are saturated, additional consumers can help while there are useful assignments available and the receipt service has spare capacity. If one partition carries most of the traffic, another group member cannot share that partition’s work. Moving capacity around does not change the placement of existing records.

```mermaid
flowchart TD
    A["Lag rises across samples"] --> B{"Most partitions rising?"}
    B -->|"Yes"| C["Check shared capacity"]
    B -->|"No"| D["Inspect hot partitions"]
    C --> E["Compare poll and service timing"]
    D --> E
```

1. Start at **Lag rises across samples**. Confirm that samples are fresh, comparable, and show a trend rather than one stale scrape.
2. At **Most partitions rising?**, compare per-partition slopes. A group total alone cannot answer the question.
3. **Yes** leads to **Check shared capacity**. Look for saturated consumer threads, a slow receipt service, or another limit that affects multiple assignments.
4. **No** leads to **Inspect hot partitions**. Compare incoming rates and ownership for the affected partitions before adding application instances.
5. Both paths reach **Compare poll and service timing**. An overloaded downstream service and a consumer repeatedly losing its assignment can both flatten the commit slope, but they require different fixes.

One easy misdiagnosis is to read a burst of rebalances as a broker failure. A **rebalance** reconciles partition assignments with group membership and can change which members own partitions. If a consumer takes longer than `max.poll.interval.ms` between calls to `poll`, it can lose its assignment even if the process remains alive. When the handler finally returns, it can discover that it no longer owns work it already sent to the receipt service. A replacement can replay that work from the saved checkpoint.

This configuration takes small batches and turns them into potentially large ones relative to the poll budget. Even ten serial calls that each take two seconds can exhaust the interval before accounting for retries, commit calls, or pauses in the JVM.

```yaml
spring:
  kafka:
    consumer:
      properties:
        "[max.poll.records]": 500 # Too much serial work for this poll budget.
        "[max.poll.interval.ms]": 10000
```

Use a smaller batch and choose the interval from measured full-batch time, including failure handling. The following is a starting configuration for the receipt example, not a guarantee. A longer interval also delays detection of a consumer that is still alive but no longer polling.

```yaml
spring:
  kafka:
    consumer:
      properties:
        "[max.poll.records]": 25
        "[max.poll.interval.ms]": 120000 # Check full-batch time under failure.
```

Do not solve continuous overload by increasing the interval alone. That can reduce churn without increasing completed work. First bound slow calls and retry delays, then compare completed receipts per second with incoming orders. Scale only where extra workers can own partitions and the downstream service can handle more concurrent requests. If lag falls after reducing input, verify that completed receipts account for the drain. A confirmed drain at the lower input rate does not show that the group can sustain the original rate.

**Key points**
- Compare incoming and committed slopes per partition, not just the group total.
- One group cannot use multiple members to consume the same partition concurrently.
- Budget time for the whole poll batch, including slow calls and failure handling.
- A larger poll interval can reduce rebalances without improving throughput.

## What Consumer Lag Is NOT

```mermaid
flowchart TD
    A["Committed lag reading"] --> B["Customer delay needs timestamps"]
    A --> C["Business success needs an outcome"]
    A --> D["Missing data needs its own state"]
```

1. **Committed lag reading** supplies an offset distance for a particular group and partition. Use it to ask better questions, not to answer every health question.
2. **Customer delay needs timestamps** because the same offset distance can represent seconds of dense traffic or hours of sparse traffic.
3. **Business success needs an outcome** because the commit says where consumption resumes, not whether a receipt reached a customer.
4. **Missing data needs its own state** because a missing checkpoint or failed scrape never supplied the operands for a measured zero.

### Not Customer Delay

An offset gap of `2000` on a busy partition can clear before a single old record on a quiet partition is resolved. Carry a trustworthy order creation timestamp and compare it with receipt acceptance time. If actual delivery takes place later, measure that separately. A percentile of completed receipt times is useful, but it cannot see requests that never finish. Pair it with the age of the oldest outstanding order from a system that knows which orders are still outstanding.

A catch-up estimate answers a different question: if the group is closing the gap by `400` offset positions per second and the gap is `12000`, the estimate is `30` seconds at the current net rate. Do not publish the estimate when the net rate is zero or negative. Treat it as approximate even when positive; producer bursts, commit batches, and reassignment can change that rate.

### Not Proof of Successful Processing

A consumer can make committed lag look excellent by acknowledging after enqueueing a task in memory. This method is the wrong place for an asynchronous handoff. It uses the same injected `RestClient` as the real listener, so the important change is when the method returns, not how the HTTP request is built.

```java
package com.example.receipts;

import java.util.concurrent.Executor;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.web.client.RestClient;

class PrematureReceiptHandler {

    private final Executor executor;
    private final RestClient receiptClient;

    PrematureReceiptHandler(Executor executor, RestClient receiptClient) {
        this.executor = executor;
        this.receiptClient = receiptClient;
    }

    void receive(ConsumerRecord<String, String> record) {
        String receiptKey = "%s:%d:%d".formatted(
                record.topic(), record.partition(), record.offset());

        executor.execute(() -> receiptClient.post()
                .uri("/receipts")
                .contentType(org.springframework.http.MediaType.APPLICATION_JSON)
                .header("Idempotency-Key", receiptKey)
                .body(record.value())
                .retrieve()
                .toBodilessEntity()); // Return means queued, not accepted.
    }
}
```

Wiring this method as a record listener with the same acknowledgment mode would allow a checkpoint to pass the record while the task is still queued. A process crash can then lose the queued task without raising Kafka lag. Use the synchronous listener above when receipt acceptance is the commit boundary. If you hand off work instead, use a durable handoff and make the handoff itself the measured outcome. A dead-letter publication, which publishes a copy of the failed record to a separate topic for follow-up without removing the original, likewise is not a successful receipt and needs its own counter.

### Not Zero When the Measurement Is Missing

A new group can have partitions without commits. A collector can lose authorization or be unable to reach a broker. A topic can be recreated while old checkpoints or monitoring series still exist. Those cases differ from a successful sample where the commit equals the end. Track the age and success of the last collection separately, retain the partition inventory, and expose missing checkpoints as an explicit state.

Avoid clamping negative differences to zero. Check the boundary definition and resample; investigate if the discrepancy persists. Likewise, if the committed position is below the earliest retained offset, alert that the checkpoint cannot be resumed. Calling this ordinary lag can lead an operator to wait for records the broker can no longer supply.

**Key points**
- Measure the oldest outstanding work as well as the latency of completed work.
- A falling lag graph does not certify that the business operation succeeded.
- Zero is a valid measured value, never a substitute for an unknown value.

## Putting It All Together

Build the dashboard around the question the on-call engineer needs to answer. Put maximum committed lag beside summed committed lag, and make both drill down by group, topic, and partition. For a suspect partition, show the readable end and committed offset together so an engineer can see whether the readable boundary advanced faster or checkpoint progress slowed. Check actual producer arrivals before calling faster end growth an input surge; a resolving transaction can also advance the readable end. Add ownership changes and time spent in receipt calls so the lag graph has a cause to test.

A **service-level objective** is a measurable target for the experience you offer. Suppose checkout promises that 99% of orders get a receipt accepted within two minutes. Page on sustained evidence that this target is at risk or already failing: for example, outstanding orders approaching that age while the backlog grows, or a lack of completions while known outstanding orders age. Keep offset thresholds as early-warning signals. A universal threshold such as `10000` offset positions cannot represent the same customer experience across partitions with different traffic.

```mermaid
flowchart LR
    A["Sample health"] --> B["Partition trend"]
    B --> C["Receipt age and outcomes"]
    C --> D["Act and verify recovery"]
```

1. Start with **Sample health**. Confirm the collector can reach Kafka, the data is fresh, and the checkpoint and end are comparable. Fix an unavailable measurement before interpreting it as service health.
2. Move to **Partition trend**. Identify the partitions contributing to rising lag and compare end growth with commit growth. Check for ownership changes and for a boundary held back by an open transaction.
3. Check **Receipt age and outcomes**. Confirm whether customers are waiting and whether receipt acceptance slowed, failures increased, or records were redirected for follow-up.
4. **Act and verify recovery**. Match the action to the cause, then check both backlog drain and customer outcomes. A lower Kafka offset gap without recovered receipt acceptance is not recovery.

Make this sequence repeatable in a test environment. Introduce latency in the receipt service, watch whether end offsets pull away from committed offsets, and verify the oldest outstanding order ages. Restore the service and confirm that committed progress outpaces incoming work during the drain. Then stop the collector without touching the application: the dashboard should report stale measurements, not a healthy zero.

In the checkout incident, adding a fifth consumer did not help because the affected partition already had an owner. Reducing receipt-service latency changed the rate at which that owner could complete work. Recovery was visible in two independent places: the commit slope overtook the end slope for partition 2, and the oldest outstanding receipt returned within the service’s target.

**Key points**
- Collect per-partition lag independently of the service and monitor collection freshness.
- Use an offset trend to locate the problem and business timing to judge its impact.
- Verify recovery with both a draining backlog and restored receipt outcomes.
