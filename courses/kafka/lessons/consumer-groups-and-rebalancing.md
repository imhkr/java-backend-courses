# Consumer Groups and Rebalancing

The billing service reads `invoices`, a Kafka topic: a named stream of records. The topic has six partitions, each an independently ordered log. One copy of the service reads all six.

On Monday morning, invoices arrive faster than that copy can process them. You start two more copies. You want the three copies to split the work, not process each invoice three times, and you don’t want to edit a list of partition numbers every time you deploy.

You give all three consumers, the clients that read the records, the same `group.id`: `billing-workers`. Kafka distributes the partitions across them. When one copy exits, the surviving copies can take over its work.

The handoff is where the design gets interesting. A departing consumer may have finished an invoice without saving its place in the log. The next consumer needs to know where to start, but Kafka can’t infer what the departing process did in your database.

**A consumer group is a set of consumers that share a group ID and divide the partitions of their subscribed topics, and a rebalance is the process of changing those assignments.**

## One Group, One Share of the Work

An *assignment* is the set of partitions a group member is responsible for reading. With `subscribe()`, Kafka coordinates ownership so that a partition is assigned to at most one member of the group at a time. A member can own several partitions, and a partition can briefly have no active owner during a handoff. Ownership here means a coordinated assignment, not a lock on the log or on your database.

With one member, `billing-a` owns all six partitions. After `billing-b` and `billing-c` join, two partitions per member is a possible outcome. The assignments below are illustrative: partition numbers are not tied to particular process names.

```mermaid
flowchart LR
    T["invoices"] --> P01["Partitions 0 and 1"]
    T --> P23["Partitions 2 and 3"]
    T --> P45["Partitions 4 and 5"]
    P01 --> A["billing-a"]
    P23 --> B["billing-b"]
    P45 --> C["billing-c"]
    T --> U["audit-workers"]
```

1. `invoices` contains six partitions, shown as `Partitions 0 and 1`, `Partitions 2 and 3`, and `Partitions 4 and 5`.
2. `billing-a` owns `Partitions 0 and 1`, `billing-b` owns `Partitions 2 and 3`, and `billing-c` owns `Partitions 4 and 5`. All three cooperate inside `billing-workers`.
3. `audit-workers` is a separate group subscribed to `invoices`. It divides all six partitions among its own members and reads independently of billing.

The group ID is also part of the identity of a saved read position. An *offset* is a record’s position within one partition. A *committed offset* is a group’s saved next position for that partition. If `billing-b` takes over partition 2, it normally resumes from the position committed by `billing-workers`, not from an offset stored under `billing-a` or `audit-workers`.

Six partitions give this group at most six active partition owners for this topic. A seventh member can join, but it can’t make partition 2 have two owners in the same group. Even with three members, equal partition counts don’t imply equal work: partition 2 may receive most of the invoices, or its invoices may take longer to process. Look at work per partition before deciding that another process will help.

**Key points**
- The group ID defines which consumers share assignments and saved positions.
- A partition has at most one assigned owner within a subscribing group, but different groups can read it independently.
- More consumers help only when there is partition work to move to them.

## Run the Billing Group

The lab uses the Java Kafka client directly so you can see which operations affect membership. Spring Boot loads `application.yml` and wires the consumer; it does not run the polling loop. The example selects `consumer`, Kafka’s newer group protocol: the rules and messages the client and broker use to coordinate membership.

Start a local Kafka broker and create the six-partition topic. A *broker* is a Kafka server; this single-broker setup is for the lab, not for availability testing.

```bash
docker run -d --name group-kafka \
  -p 127.0.0.1:9092:9092 apache/kafka:4.4.0

# Once the broker is ready:
docker exec group-kafka /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server localhost:9092 --create \
  --topic invoices --partitions 6 --replication-factor 1
```

Use this `build.gradle`:

```groovy
plugins {
    id 'java'
    id 'org.springframework.boot' version '4.2.0'
}

repositories {
    mavenCentral()
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

dependencies {
    implementation platform('org.springframework.boot:spring-boot-dependencies:4.2.0')
    implementation 'org.springframework.boot:spring-boot-starter'
    implementation 'org.apache.kafka:kafka-clients:4.4.0'
}

tasks.named('bootJar') {
    archiveFileName = 'group-lab.jar'
}
```

Put the settings in `src/main/resources/application.yml`. The `client-id` distinguishes clients in logs and diagnostics. Unlike `group-id`, it does not decide which clients share the work. The `max-poll` settings bound the gap between calls to `poll()` and the number of records returned per call.

```yaml
billing:
  bootstrap-servers: localhost:9092
  topic: invoices
  group-id: billing-workers
  client-id: billing-a
  group-protocol: consumer
  max-poll-interval-ms: 30000
  max-poll-records: 10
  run-for: 10m
```

Put both Java files in `src/main/java/com/example/groups`. `BillingApplication` binds the settings, injects them into `BillingConsumer`, and runs it on the main thread.

```java
package com.example.groups;

import java.time.Duration;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;

@SpringBootApplication(proxyBeanMethods = false)
@EnableConfigurationProperties(BillingApplication.BillingSettings.class)
public class BillingApplication {
    public static void main(String[] args) {
        try (var context = SpringApplication.run(BillingApplication.class, args)) {
            context.getBean(BillingConsumer.class).run();
        }
    }

    @Bean
    BillingConsumer billingConsumer(BillingSettings settings) {
        return new BillingConsumer(settings);
    }

    @ConfigurationProperties("billing")
    public record BillingSettings(
            String bootstrapServers,
            String topic,
            String groupId,
            String clientId,
            String groupProtocol,
            int maxPollIntervalMs,
            int maxPollRecords,
            Duration runFor) {
    }
}
```

A call to `poll()` lets the consumer service application-side group events and collect available records. The lab processes the returned records on that same thread, then commits their positions. A `ConsumerRebalanceListener` receives assignment changes: *revoked* means Kafka is asking the consumer to give up partitions; *lost* means the consumer can no longer assume it still owns them.

```java
package com.example.groups;

import java.time.Duration;
import java.util.Collection;
import java.util.List;
import java.util.Map;

import com.example.groups.BillingApplication.BillingSettings;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRebalanceListener;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.serialization.StringDeserializer;

public final class BillingConsumer {
    private final BillingSettings settings;

    public BillingConsumer(BillingSettings settings) {
        this.settings = settings;
    }

    public void run() {
        Map<String, Object> config = Map.of(
                ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, settings.bootstrapServers(),
                ConsumerConfig.GROUP_ID_CONFIG, settings.groupId(),
                ConsumerConfig.CLIENT_ID_CONFIG, settings.clientId(),
                ConsumerConfig.GROUP_PROTOCOL_CONFIG, settings.groupProtocol(),
                ConsumerConfig.MAX_POLL_INTERVAL_MS_CONFIG, settings.maxPollIntervalMs(),
                ConsumerConfig.MAX_POLL_RECORDS_CONFIG, settings.maxPollRecords(),
                ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false,
                ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");

        long deadline = System.nanoTime() + settings.runFor().toNanos();
        try (var consumer = new KafkaConsumer<>(
                config, new StringDeserializer(), new StringDeserializer())) {
            consumer.subscribe(List.of(settings.topic()), new AssignmentLog(settings.clientId()));

            while (System.nanoTime() - deadline < 0) {
                var batch = consumer.poll(Duration.ofMillis(500));
                if (batch.isEmpty()) {
                    continue;
                }

                for (var record : batch) {
                    System.out.printf("%s partition=%d offset=%d invoice=%s%n",
                            settings.clientId(), record.partition(), record.offset(), record.value());
                }
                consumer.commitSync(Duration.ofSeconds(5)); // Save progress after processing.
            }
        }
    }

    private record AssignmentLog(String clientId) implements ConsumerRebalanceListener {
        @Override
        public void onPartitionsRevoked(Collection<TopicPartition> partitions) {
            System.out.printf("%s revoked %s%n", clientId, partitions);
        }

        @Override
        public void onPartitionsAssigned(Collection<TopicPartition> partitions) {
            System.out.printf("%s assigned %s%n", clientId, partitions);
        }

        @Override
        public void onPartitionsLost(Collection<TopicPartition> partitions) {
            System.out.printf("%s lost %s%n", clientId, partitions);
        }
    }
}
```

```mermaid
flowchart TD
    S["Subscribe to invoices"] --> D{"Run time remaining?"}
    D -->|Yes| P["Poll for records"]
    D -->|No| X["Close consumer"]
    P -->|Nonempty| H["Print each record"]
    H --> C["Save next positions"]
    C --> D
    P -->|Empty| D
```

1. `Subscribe to invoices` tells Kafka what this consumer wants to read. The application then checks `Run time remaining?`.
2. If the answer is yes, `Poll for records` services group events and tries to collect a batch. If there are no records, the loop goes straight back to `Run time remaining?`; an empty result does not mean the consumer has left.
3. For a nonempty batch, `Print each record` finishes the lab’s work before `Save next positions` commits progress. The loop then checks `Run time remaining?` again.
4. If the answer is no, `Close consumer` releases the client’s resources and gives it a chance to leave the group normally. If processing or committing throws, the example also closes rather than treating that batch as a success.

Build once, then run the three `java` commands in separate terminals. Start `billing-a` first and wait for its assignment log before starting `billing-b`. Start `billing-c` last; the shorter run lets you observe both an arrival and a normal departure.

```bash
gradle bootJar

java -jar build/libs/group-lab.jar --billing.client-id=billing-a
java -jar build/libs/group-lab.jar --billing.client-id=billing-b
java -jar build/libs/group-lab.jar --billing.client-id=billing-c --billing.run-for=90s
```

Send a few records from another terminal:

```bash
printf '%s\n' invoice-101 invoice-102 invoice-103 |
  docker exec -i group-kafka /opt/kafka/bin/kafka-console-producer.sh \
    --bootstrap-server localhost:9092 --topic invoices
```

The producer need not spread those three records across three partitions. Use the assignment logs or the group command in the next section to see who owns each partition, including those with no records to read.

**Key points**
- Set `group.protocol=consumer` explicitly so the lab uses the protocol described here.
- Give replicas the same `group.id` and different `client.id` values.
- Keep polling on the consumer’s owner thread and commit only after the batch is processed.

## Under the Hood

Constructing `KafkaConsumer` is not the same as joining a group. With `group.protocol=consumer`, the public `KafkaConsumer` uses an `AsyncKafkaConsumer`. Construction sets up local state and the machinery for network work. Group membership and partition ownership are established at run time, after the application subscribes and enters its polling loop.

There are two roles inside this client. The application thread calls `subscribe()` and `poll()`, runs your rebalance callbacks, and handles returned records. A `ConsumerNetworkThread` handles network work, including sending group heartbeats and requesting records. A *heartbeat* is a protocol message that tells the coordinator the member is still present; in this protocol it also carries membership and assignment information. The client uses queues to pass work between these threads. That is why the network thread can keep sending heartbeats while your handler is busy, but it cannot run your application’s callback for you.

On the server side, the *group coordinator* is the broker responsible for that group’s membership and saved offsets. Kafka maps `billing-workers` to a partition of `__consumer_offsets`, an internal Kafka topic. The broker leading that partition is the coordinator for the group. A *leader* is the broker that serves a partition’s requests in this example. The broker leading `invoices-2` can be a different broker from the group coordinator.

Follow partition 2 when `billing-b` joins. `billing-a` already owns it. The diagram shows one valid message order for this handoff, not every request on the wire.

```mermaid
sequenceDiagram
    participant App as B app
    participant Net as B network
    participant Coord as Coord
    participant Old as A
    participant Lead as Leader
    App->>Net: Queue topic subscription
    Net->>Coord: FindCoordinator
    Coord-->>Net: Coordinator address
    Net->>Coord: Heartbeat with epoch zero
    Coord-->>Net: Accept B without partition 2
    Old->>Coord: Send heartbeat
    Coord-->>Old: Assignment without partition 2
    Old->>Old: Run revoke callback
    Old->>Coord: Report partition 2 released
    Net->>Coord: Send next heartbeat
    Coord-->>Net: Assign partition 2
    Net-->>App: Queue assignment callback
    App->>App: Run assignment callback
    App-->>Net: Signal callback completion
    Net->>Lead: Fetch partition 2
    Lead-->>Net: Return records
    App->>App: Collect buffered records in poll
```

1. `B app` calls `subscribe()` for `invoices` and starts polling. `B network` receives the subscription through the client’s application-event queue. The subscription says which topic B wants; it does not let B pick partitions.
2. `B network` sends `FindCoordinator` and learns the coordinator address. A reachable broker can answer this lookup; in the single-broker lab, that broker is also `Coord`.
3. `B network` sends a `ConsumerGroupHeartbeat` with the new member’s epoch set to zero and its topic subscription. An *epoch* is a version number used to distinguish stages of group or member state. Zero signals that B is joining. `Coord` accepts B without giving it partition 2, which A still holds.
4. `A` sends a heartbeat. `Coord` replies with an assignment that omits partition 2. A reconciles its local assignment with that instruction: it stops making the partition available for further delivery and runs the revoke callback on its application thread.
5. After applying the revocation, `A` reports that it has released partition 2. This is the step that makes the handoff possible without requiring every other partition to stop.
6. `B network` sends another heartbeat. `Coord` can now grant partition 2 to B. The broker decides the assignment; B does not claim the partition by racing A to fetch it.
7. `B network` queues an assignment event. `B app` runs the assignment callback while polling and signals completion back to the network side. Keeping the callback short lets the client finish applying the assignment.
8. B looks up the group’s committed offset for partition 2 with `OffsetFetch` to `Coord`. B uses a valid committed position. If no offset is committed or the committed position is found to be out of range, the lab’s `earliest` policy resets B to the partition’s log start offset using `ListOffsets`. `B network` sends `Leader` a fetch that specifies the position to read. `Leader` returns records, and `B app` collects the buffered records in `poll()`.

The important server-side distinction is between **target** and **current** assignment. `GroupCoordinatorService` handles coordinator requests, and `GroupMetadataManager` maintains group metadata. The broker’s assignment algorithm computes the target: which member should eventually own each partition. The coordinator tracks its current grants and any partitions awaiting revocation acknowledgement. A new grant does not mean the receiving member has finished applying it. For a short time, the target says B should own partition 2 while the current state still requires A to give it up. Keeping both lets Kafka move that partition without taking unrelated partitions away from members that can keep reading.

On the client, `ConsumerHeartbeatRequestManager` manages heartbeat requests and `ConsumerMembershipManager` drives the changes to the local assignment. The network side buffers completed fetches in a `FetchBuffer`; the application thread consumes from that buffer through `poll()`. The broker records durable group-state changes in `__consumer_offsets` so a new coordinator can recover them if leadership changes. It does not need to write every heartbeat to preserve the group.

The callback path also explains an important failure case. If A disappears instead of acknowledging the revocation, no callback runs in the dead process. The coordinator eventually removes A when its session expires and can then grant the partition to another member. Kafka can reject operations from a member whose state is no longer valid, but it can’t stop an application request that A already sent to a different system.

### See It Yourself

Run this command after A joins, again after B joins, and again after C’s run ends. It reports the members and their assignments; it is a snapshot, so it may miss a short period when partition 2 has no active owner.

```bash
docker exec group-kafka /opt/kafka/bin/kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 --describe \
  --group billing-workers --members --verbose
```

For the client side, set a breakpoint in `AssignmentLog.onPartitionsRevoked` and another in `AssignmentLog.onPartitionsAssigned`. Start B after A owns all six partitions. Inspect the thread and the callback’s partition list on A, then resume promptly so the debugger does not manufacture a poll timeout. Compare the callbacks with the group snapshots: the snapshots tell you who has the partitions, while the callbacks show what each process had to apply.

**Key points**
- The coordinator computes a target assignment and tracks current grants and pending revocations.
- The network thread exchanges protocol messages; the application thread runs your rebalance callbacks.
- Group coordination goes to the coordinator. In this lab, record fetches go to the partition leader.

## What Breaks Under Load

Kafka has two different ways to notice that a member may no longer be doing useful work. The *session timeout* is how long the coordinator tolerates missing heartbeats. The *poll interval* is how long the consumer tolerates its application going without calling `poll()`. With the `consumer` protocol, heartbeat and session timing come from the broker side; `max.poll.interval.ms` is still a client setting.

```mermaid
flowchart LR
    M["billing-a running"] --> P["Client watches time since poll"]
    M --> H["Coordinator watches heartbeats"]
    P -->|Poll limit exceeded| L["Client tries to leave"]
    H -->|Session expires| E["Coordinator removes member"]
    L --> R["Partitions can move"]
    E --> R
```

1. While `billing-a running` describes the same member, `Client watches time since poll` and `Coordinator watches heartbeats` are independent checks. One can fail while the other still passes.
2. If the poll limit is exceeded, `Client tries to leave` describes what this dynamic member can do even if its network thread is healthy.
3. If the coordinator stops hearing from the member for the session window, `Coordinator removes member` describes the server-side path. It does not require the failed process to do anything.
4. `Partitions can move` once the coordinator learns that the member left or removes it on expiry. If the leave message cannot reach the coordinator, expiry provides the fallback.

Here is the wrong loop for a member with the lab’s 30-second poll budget. One slow operation can exhaust the budget, even when the batch contains just one invoice.

```java
package com.example.groups;

import java.time.Duration;

import org.apache.kafka.clients.consumer.Consumer;

public final class StalledBillingLoop {
    public void runOnce(Consumer<String, String> consumer) throws InterruptedException {
        var batch = consumer.poll(Duration.ofMillis(500));
        for (var record : batch) {
            Thread.sleep(Duration.ofSeconds(45)); // One call exceeds the entire poll budget.
            System.out.println(record.value());
        }
        if (!batch.isEmpty()) {
            consumer.commitSync(Duration.ofSeconds(5));
        }
    }
}
```

The application thread may wake up and finish printing even though the group has already moved its partitions. A later commit may fail. Calling `poll()` with a longer timeout does not help: the duration passed to `poll()` controls waiting for records, not the time you may spend processing them after it returns.

Use the structure of `BillingConsumer`: limit records per poll, keep processing and commits bounded, and return to `poll()` promptly. When the handler makes a database or HTTP call, give that operation a deadline that covers any retries. With a 30-second poll budget, ten records that can each take two seconds and a commit that can take five seconds already consume 25 seconds before callbacks, scheduling delays, or other work. If a single operation can take 45 seconds, a batch size of one still won’t fix it.

Smaller batches can mean more polls and, in this example, more commit requests. Raising the poll budget can be appropriate for intentionally long, bounded work, but it also delays Kafka’s response to a consumer that is alive and no longer making progress. Moving processing to a worker pool is a different design, not a quick fix: you must track which offsets have actually finished and account for work still in flight when a partition is taken away. Don’t let worker threads call the same `KafkaConsumer` concurrently.

Keep rebalance callbacks short, too. Logging the affected partitions is cheap; waiting for a remote service inside a revoke callback delays that handoff. Under load, compare the time between poll calls with assignment changes. A loop that repeatedly loses and regains partitions can look like a capacity problem while spending much of its time transferring work rather than finishing it.

**Key points**
- Healthy heartbeats do not prove the application is calling `poll()` on time.
- Budget the whole poll cycle, including processing, commits, and callbacks.
- Slow callbacks and unbounded downstream calls can turn a restart or scale-out into repeated disruption.

## What a Consumer Group Is NOT

### Not a Broadcast Within the Group

Giving each billing replica its own group ID does not improve parallelism for billing. It creates independent readers. For a new group with no committed offsets, the lab’s `earliest` reset policy can read retained invoices that the existing group has already processed.

```bash
# Wrong for a replica: this creates an independent billing reader.
java -jar build/libs/group-lab.jar \
  --billing.client-id=billing-b --billing.group-id=billing-workers-b

# Right for a replica: this keeps the configured billing-workers group.
java -jar build/libs/group-lab.jar --billing.client-id=billing-b
```

A separate group is useful when a different service, such as auditing, needs the same records for a different purpose. Choose the group ID according to who shares progress, not according to which machine is running the code.

### Not a Transaction for Your Database

A database transaction makes a set of database changes succeed or fail together. A Kafka offset commit in this lab is a separate operation. There is a gap between the two, even if your consumer never logs a rebalance error.

```mermaid
flowchart LR
    A["A reads invoice-101"] --> W["Database commits invoice-101"]
    W --> F["A exits before offset commit"]
    F --> B["B resumes from saved offset"]
    B --> R["B reads invoice-101 again"]
```

1. `A reads invoice-101` from its assigned partition and processes it.
2. `Database commits invoice-101` makes the application’s write durable.
3. `A exits before offset commit`, so Kafka’s saved position does not reflect that work.
4. `B resumes from saved offset` after taking over the partition. Kafka uses the last position the group actually committed.
5. `B reads invoice-101 again`. The group moved the assignment correctly; the application must handle the repeated record.

If this consumer builds a projection with exactly one row per invoice, give the table a stable invoice key. An *idempotent* write is one you can repeat without changing the result after the first success. The database’s unique key makes the following insert idempotent for this projection:

```sql
CREATE TABLE billing_invoice_projection (
    invoice_id text PRIMARY KEY
);

INSERT INTO billing_invoice_projection (invoice_id)
VALUES ('invoice-101')
ON CONFLICT (invoice_id) DO NOTHING; -- A replay cannot add a second row.
```

This key works because the projection represents one invoice exactly once. If your application handles several distinct events for the same invoice, use an event identity where you need to distinguish those events. Committing Kafka’s offset *before* the write is not the fix: a crash between the two operations can cause the replacement consumer to skip work that never happened.

### Not Necessarily a Full Stop

The lab’s `consumer` protocol uses incremental handoffs: a member can retain partitions that don’t need to move. That is not a promise that a moving partition will have no pause. It may wait for its old owner to revoke it or for that owner’s session to expire.

If an older example shows every member giving up every partition before the new assignment, check the protocol and assignment strategy. The `classic` protocol can use eager assignment, which revokes all current assignments before redistributing them, or a cooperative strategy, which moves partitions incrementally. A classic cooperative strategy is not the same protocol as `group.protocol=consumer`: in the latter, the broker computes the target assignment.

**Key points**
- Change the group ID for an independent reader, not for another replica.
- Kafka can transfer ownership without transferring knowledge of your database writes.
- Incremental handoff limits what must pause; it does not eliminate the pause for partitions that move.

## Putting It All Together

Run A by itself and capture the assignment. Add B, then start C with the short deadline. Capture the assignment again after each change. When C’s loop ends, the consumer closes normally; the remaining members should take over its partitions. Contrast that with killing a member abruptly: the dead process can’t finish a callback or send a leave message, so the coordinator has to detect its absence.

When a production consumer falls behind, separate ownership from processing capacity. *Lag* is the distance between the group’s committed position and the end of a partition’s log. It can grow because a partition is spending time unassigned, because its owner is too slow, or because processing has finished but the offset hasn’t been committed yet. The assignment snapshot and the lag snapshot answer different questions.

```mermaid
flowchart LR
    A["Check group ID"] --> B["Check partition owners"]
    B --> C{"Owners keep changing?"}
    C -->|Yes| D["Check polls and heartbeats"]
    D -->|After investigating| B
    C -->|No| E["Check per-partition lag"]
```

1. `Check group ID` first. Otherwise you may be comparing processes that were never meant to share work.
2. `Check partition owners` over several snapshots. Verify that the expected members are present and notice which partitions actually move.
3. If the answer to `Owners keep changing?` is yes, `Check polls and heartbeats`. Compare the timing of application stalls, member departures, and network interruptions with the ownership changes. Return to `Check partition owners` to see whether the group has settled.
4. If the answer is no, `Check per-partition lag`. Growth on a single partition points you toward that partition’s traffic and handler costs. Growth across the group calls for a broader look at processing or downstream capacity.

With the group running, compare the earlier membership command with this offset view:

```bash
docker exec group-kafka /opt/kafka/bin/kafka-consumer-groups.sh \
  --bootstrap-server localhost:9092 --describe \
  --group billing-workers --offsets
```

The operational question is not just “Did a rebalance happen?” A normal deployment can cause one. Ask which partitions moved, how long they went without useful work, and whether the successor had a safe place to resume. Those answers tell you whether to fix group churn, processing capacity, or how the application records progress.

**Key points**
- Use membership and offset views together; neither explains a slowdown on its own.
- Frequent ownership changes and stable ownership with rising lag call for different investigations.
- A good handoff needs both a healthy group protocol and application work that can tolerate replay.
