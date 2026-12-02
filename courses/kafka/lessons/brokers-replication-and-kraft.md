# Brokers, Replication and KRaft

Your order service writes `OrderPlaced` to Kafka and tells the customer the order was accepted. Then the machine running Kafka goes down. The shipping service cannot read the order, and the order service cannot publish another one. You have a queue of work, but only one machine can serve it.

You add two more Kafka servers. A server process that stores and serves records is a **broker**. Adding brokers gives Kafka more places to store data, but it does not give an existing topic more copies. To get those copies, you configure replication for the topic’s **partitions**, the ordered logs that hold its records.

You give each partition three copies, called **replicas**. One replica leads: it accepts writes, while the other two fetch and copy its records. If the leader goes down, a sufficiently up-to-date copy can take over. The order service keeps using the same topic name.

That leaves a question: who decides which copy is allowed to accept writes? Kafka assigns that job to **controllers**. They agree on **cluster metadata**, the information that describes brokers, topics, replica assignments, and partition leadership. That agreement has its own failure rules, separate from the rules for copying orders.

**Partition replication keeps copies of your records on brokers, while KRaft is Kafka’s protocol for agreeing on cluster metadata, including which replica leads each partition.**

## Two Kinds of Replication

Consider partition `0` of `order-events`. Broker 1 hosts its **leader replica**. Brokers 2 and 3 host **follower replicas**. A follower copies the leader’s log by requesting records from the point it has reached. The **replication factor** is the number of assigned copies, including the leader. Here it is three.

A replica assignment says where copies belong, not whether those copies are current. Kafka tracks the **in-sync replica set**, or **ISR**, for each partition. It includes the leader and followers that meet Kafka’s requirements for staying caught up. A follower can be in the ISR without having copied the leader’s newest record yet. If it falls behind for too long, the ISR can shrink while the replication factor stays the same.

Controllers replicate a different log. They form a **quorum**, a voting group that needs a majority to make progress. One voter serves as the **active controller**. It handles decisions such as creating a topic or changing a partition’s leader. The other voters keep copies of the metadata log so another controller can take over. With three voters, two make a majority.

```mermaid
flowchart LR
    Orders["Order service"] -->|"sends records"| Leader["Broker 1: leader"]
    Leader -->|"returns fetched records"| Followers["Brokers 2 and 3: followers"]
    Controller["Active controller"] -->|"replicates metadata"| Voters["Two other controller voters"]
    Controller -->|"committed metadata"| Brokers["All brokers"]
```

1. The **Order service** sends records to **Broker 1: leader** because Broker 1 leads this partition, not because it leads the whole cluster.
2. **Broker 1: leader** returns records to **Brokers 2 and 3: followers** when they fetch. The arrow shows where the bytes go, not who starts the request.
3. The **Active controller** replicates metadata to **Two other controller voters**. Those voters copy decisions about the cluster, not `OrderPlaced` records.
4. **All brokers** apply committed metadata so they know where partitions are assigned and which replicas lead them. The arrow shows where the information goes; the controller does not forward client writes.

These are two different leadership roles. Broker 1 can lead `order-events` partition `0` while Broker 2 leads another partition and a controller on a different machine leads the metadata quorum. In a local lab, the same Kafka process can run both roles. Co-locating them saves processes; it does not give a partition replica a vote.

**Key points**
- Replication factor counts assigned copies; the ISR tells you which copies are keeping up.
- A partition leader serves records for one partition; the active controller manages cluster metadata.
- Three partition replicas and three controller voters are separate design choices.

## Run a Three-Broker Lab

Use Java 25, Maven 3.9 or later, and an unpacked Kafka 4.4 binary distribution. Run the shell commands in Bash from the Kafka distribution directory. The lab uses three Kafka processes on one machine, each with both roles. It can show what happens when you stop a process; it cannot show what happens when three independent machines lose power.

Each process opens two **listeners**, named network endpoints. The broker listener accepts Java client requests and broker-to-broker record traffic. The controller listener carries controller traffic. Both bind only to the local machine. The lab uses unencrypted, unauthenticated connections; do not expose these listeners to other machines.

```mermaid
flowchart TD
    Processes["Three local Kafka processes"] --> BrokerPorts["Broker ports ending in 92"]
    Processes --> ControllerPorts["Controller ports ending in 93"]
    BrokerPorts --> Partition["One order-events partition"]
    ControllerPorts --> Quorum["Three metadata voters"]
```

1. **Three local Kafka processes** each run one broker role and one controller role, using separate directories for each process.
2. **Broker ports ending in 92** carry requests for **One order-events partition**. All three brokers host a replica, although only the partition leader accepts its writes.
3. **Controller ports ending in 93** connect **Three metadata voters**. They agree on metadata changes independently of the partition’s record traffic.

### Format and start the cluster

A **cluster ID** identifies one Kafka cluster. Each controller also has a directory ID that identifies its metadata storage. Generate the cluster ID once and use the same initial voter list when formatting all three nodes. The `controller.quorum.bootstrap.servers` setting tells processes where to contact the quorum; it does not, by itself, make those endpoints voters.

```bash
lab_dir=$(mktemp -d "${TMPDIR:-/tmp}/kafka-kraft.XXXXXXXX")
cluster_id=$(bin/kafka-storage.sh random-uuid)
controller_one=$(bin/kafka-storage.sh random-uuid)
controller_two=$(bin/kafka-storage.sh random-uuid)
controller_three=$(bin/kafka-storage.sh random-uuid)

voters="1@127.0.0.1:19093:$controller_one,2@127.0.0.1:29093:$controller_two,3@127.0.0.1:39093:$controller_three"

for node in 1 2 3; do
  broker_port=$((node * 10000 + 9092))
  controller_port=$((node * 10000 + 9093))

  cat > "$lab_dir/node-$node.properties" <<EOF
process.roles=broker,controller
node.id=$node
listeners=PLAINTEXT://127.0.0.1:$broker_port,CONTROLLER://127.0.0.1:$controller_port
advertised.listeners=PLAINTEXT://127.0.0.1:$broker_port
inter.broker.listener.name=PLAINTEXT
controller.listener.names=CONTROLLER
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
controller.quorum.bootstrap.servers=127.0.0.1:19093,127.0.0.1:29093,127.0.0.1:39093
log.dirs=$lab_dir/records-$node
metadata.log.dir=$lab_dir/metadata-$node
EOF

  bin/kafka-storage.sh format \
    --cluster-id "$cluster_id" \
    --initial-controllers "$voters" \
    --config "$lab_dir/node-$node.properties"
done
```

`advertised.listeners` is the broker address Kafka gives clients. It must be reachable from the client’s network, not just from the broker itself. Loopback addresses work here because the Java application runs on the same machine. Formatting is for new storage. When restarting a broker in this lab, reuse its existing configuration and directories.

```bash
start_node() {
  local node="$1"
  mkdir -p "$lab_dir/diagnostics-$node"
  LOG_DIR="$lab_dir/diagnostics-$node" KAFKA_HEAP_OPTS="-Xms256m -Xmx512m" \
    bin/kafka-server-start.sh "$lab_dir/node-$node.properties" \
    > "$lab_dir/node-$node.out" 2>&1 &
  printf '%s\n' "$!" > "$lab_dir/node-$node.pid"
}

for node in 1 2 3; do
  start_node "$node"
done

brokers=127.0.0.1:19092,127.0.0.1:29092,127.0.0.1:39092
bin/kafka-broker-api-versions.sh --bootstrap-server "$brokers"
```

If the last command runs before startup finishes, rerun it. Once it can query all three brokers, create the topic. `min.insync.replicas=2` sets the minimum ISR size for a successful write when the producer requests `acks=all`. It does not change how many replicas Kafka assigns.

```bash
bin/kafka-topics.sh --bootstrap-server "$brokers" \
  --create --topic order-events --partitions 1 --replication-factor 3 \
  --config min.insync.replicas=2

bin/kafka-topics.sh --bootstrap-server "$brokers" \
  --describe --topic order-events
```

### Publish one order from Java

A **producer** is the client that writes records. Its `acks` setting controls what the partition leader must wait for before acknowledging a write. `acks=all` asks the leader to wait for replication to the ISR, subject to the topic’s minimum. `acks=1` asks only for the leader’s local append. The lab uses the native Kafka client so that you can see which settings belong to Kafka. Spring Boot loads the configuration, runs the example once, and closes the client.

Create `$lab_dir/order-replication/pom.xml` with this content:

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
    <artifactId>order-replication</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
        </dependency>
        <dependency>
            <groupId>org.apache.kafka</groupId>
            <artifactId>kafka-clients</artifactId>
            <version>4.4.0</version>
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

Save `OrderReplicationApplication.java` under `src/main/java/com/example/orders` in the Maven project. The application turns its configuration into native producer properties. The bootstrap servers are starting points for discovering the cluster, not a list of brokers to which the application sends every record.

```java
package com.example.orders;

import java.util.Map;

import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.common.serialization.StringSerializer;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
@EnableConfigurationProperties(OrderReplicationApplication.Orders.class)
public class OrderReplicationApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderReplicationApplication.class, args).close();
    }

    @Bean(destroyMethod = "close")
    KafkaProducer<String, String> orderProducer(Orders orders) {
        return new KafkaProducer<>(Map.of(
                ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, orders.bootstrapServers(),
                ProducerConfig.ACKS_CONFIG, orders.acks(),
                ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, orders.enableIdempotence(),
                ProducerConfig.REQUEST_TIMEOUT_MS_CONFIG, orders.requestTimeoutMs(),
                ProducerConfig.DELIVERY_TIMEOUT_MS_CONFIG, orders.deliveryTimeoutMs()
        ), new StringSerializer(), new StringSerializer());
    }

    @Bean
    CommandLineRunner publishOrder(Producer<String, String> producer) {
        return new OrderPublisher(producer);
    }

    @ConfigurationProperties("orders")
    public record Orders(String bootstrapServers, String acks, boolean enableIdempotence,
                         int requestTimeoutMs, int deliveryTimeoutMs) {
    }
}
```

Save `OrderPublisher.java` in the same directory. `send` returns a **future**, a handle to a result that can arrive later. Waiting on it makes the lab easy to read: the program reports success only after Kafka responds. In a busy publisher, waiting after every call prevents that caller from queuing more work while the network is busy.

```java
package com.example.orders;

import java.util.concurrent.ExecutionException;

import org.apache.kafka.clients.producer.Producer;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.springframework.boot.CommandLineRunner;

public final class OrderPublisher implements CommandLineRunner {

    private final Producer<String, String> producer;

    public OrderPublisher(Producer<String, String> producer) {
        this.producer = producer;
    }

    @Override
    public void run(String... args) throws InterruptedException, ExecutionException {
        var record = new ProducerRecord<>("order-events", 0, "order-731", "OrderPlaced");
        RecordMetadata result = producer.send(record).get(); // Wait for the broker acknowledgment.
        System.out.printf("topic=%s partition=%d offset=%d%n",
                result.topic(), result.partition(), result.offset());
    }
}
```

Save the normal configuration as `src/main/resources/application.yml`. **Producer idempotence** lets Kafka recognize repeats of a send when the producer retries under the protocol; it requires `acks=all`. The short timeouts make the failure exercise practical. The request timeout governs waiting for a broker response to an individual request; the delivery timeout bounds how long the client can spend delivering the queued record, including retries.

```yaml
orders:
  bootstrap-servers: "127.0.0.1:19092,127.0.0.1:29092,127.0.0.1:39092"
  acks: "all" # Wait for the ISR, with at least the topic's minimum.
  enable-idempotence: true
  request-timeout-ms: 5000
  delivery-timeout-ms: 15000
```

Save the deliberately weaker comparison as `src/main/resources/application-weak.yml`. This is the wrong profile for an order acceptance guarantee that depends on replication. Spring Boot applies these overrides only when you activate `weak`.

```yaml
orders:
  acks: "1" # A leader-only acknowledgment can arrive before any follower copies the record.
  enable-idempotence: false
```

Build and run the normal profile. The application prints the topic, partition, and offset returned by Kafka. An **offset** is a record’s position in its partition, so successive runs need not print the same number.

```bash
mvn -q -f "$lab_dir/order-replication/pom.xml" package
app_jar="$lab_dir/order-replication/target/order-replication-1.0.0.jar"
java -jar "$app_jar"
```

**Key points**
- Give clients broker endpoints, not controller endpoints.
- Set both the topic’s replica policy and the producer’s acknowledgment policy.
- Observe the result of `send`; reaching that line is not evidence that Kafka accepted the record.

## Under the Hood

### Before the first write

Formatting puts node and cluster identity in `meta.properties` and initializes metadata storage with the configured voter information. At startup, the controllers use `KafkaRaftClient` to participate in the metadata quorum. A controller candidate needs votes from a majority to become leader. Once elected, the leader can replicate new metadata entries. Voting for a leader and replicating entries are distinct activities: the controllers do not hold another election for each topic change.

The active `QuorumController` processes metadata changes through a serialized event queue. That lets it handle changes such as broker registration and partition assignment in a consistent order. Metadata records go into the KRaft metadata log. Controllers replicate that log, and Kafka commits entries under the quorum’s majority rules. `MetadataLoader` applies committed records to an in-memory metadata image that brokers use to make routing and replica decisions. Broker-only processes can follow the metadata log without becoming voters.

When you create `order-events`, the controller records the topic and its replica assignment in that metadata log. Brokers apply the assignment and establish their local partition roles. On the client side, `KafkaProducer` creates a background `Sender` and uses broker responses to learn which broker leads partition `0`. It does not contact controllers for this lookup or for the subsequent append.

### One write, in order

Assume all three replicas are in sync and the next order will land at offset `42`. A replica’s **log end offset** is the position where its next record would go. A partition’s **high watermark** is the boundary below which records are considered replicated and can be returned by ordinary consumer reads. In this healthy path, moving that boundary to `43` makes offset `42` readable.

```mermaid
sequenceDiagram
    participant App as App
    participant R as RecordAccumulator
    participant S as Sender
    participant L as Leader
    participant F2 as Follower 2
    participant F3 as Follower 3
    App->>R: Append serialized order record
    S->>R: Drain ready batches
    R-->>S: Return batch for partition 0
    S->>L: Produce batch
    F2->>L: Fetch from 42
    L-->>F2: Record at 42
    F3->>L: Fetch from 42
    L-->>F3: Record at 42
    F2->>L: Fetch from 43
    F3->>L: Fetch from 43
    L-->>S: Produce success
    S-->>App: Complete future with offset 42
```

1. **App** calls `KafkaProducer.send`. On the application thread, `StringSerializer` turns the key and value into bytes. The producer queues the record in a `RecordAccumulator`, which groups records by topic and partition for **Sender**.
2. **Sender** uses `NetworkClient` to send a produce request to **Leader**. On the broker, `SocketServer` network processors receive the request and pass it through a request queue to a `KafkaRequestHandler`. `KafkaApis` dispatches the produce request to `ReplicaManager`, which goes through the local `Partition` to append to its `UnifiedLog`.
3. **Follower 2** fetches from `42`, its current log end offset. **Leader** returns the record at `42`, and **Follower 2** appends it locally. A broker’s `ReplicaFetcherThread` drives this copying. The follower initiates the fetch; the leader does not push every new record.
4. **Follower 3** also fetches from `42`. **Leader** returns the same record, and **Follower 3** appends it to its own log. The two followers can fetch independently; the diagram shows one possible order.
5. **Follower 2** and **Follower 3** each fetch from `43`. Those requests tell **Leader** that both followers have reached the position after the new record. On this path, the leader can advance the high watermark to `43`.
6. **Leader** sends produce success to **Sender**. For `acks=all`, Kafka can track a request waiting for replication as a `DelayedProduce`. That lets the request handler serve other work instead of blocking a handler thread for every in-flight write.
7. **Sender** completes the future with metadata for offset `42`. **App** returns from `get()` and prints the result. No downstream service had to read the order for this acknowledgment to arrive.

The topic minimum of two does not mean “respond as soon as any two copies have the record.” With all three replicas still in the ISR, the third is part of the wait. If an unhealthy follower leaves the ISR and two healthy replicas remain, subsequent writes can meet the policy with those two. This is why latency can climb before the ISR count drops.

### When the leader goes away

Brokers register with the active controller and send **heartbeats**, periodic messages that establish that they are still present. During a coordinated stop, Kafka can move leadership before the broker exits. After an unexpected loss, the controller can detect missing heartbeats and **fence** the broker, marking it unavailable for partition leadership. In either case, if a surviving in-sync replica is available, the controller can choose it as the next leader and record that decision in the metadata log.

Brokers apply the committed leadership change. A producer with stale routing can receive a response indicating that the old broker is no longer the leader, or lose the connection. It refreshes metadata and can retry within its delivery budget. If the failed process was also the active controller, the remaining controller voters must elect a new metadata leader before they can commit new cluster decisions. That election is separate from selecting a new leader for `order-events`.

### See It Yourself

Describe the topic to see `Leader`, `Replicas`, and `Isr` side by side. Then describe the metadata quorum to see its leader and voter replication. The quorum’s offsets are positions in the metadata log. They are not the offsets printed by your order publisher.

```bash
bin/kafka-topics.sh --bootstrap-server "$brokers" \
  --describe --topic order-events

bin/kafka-metadata-quorum.sh --bootstrap-server "$brokers" \
  describe --status

bin/kafka-metadata-quorum.sh --bootstrap-server "$brokers" \
  describe --replication
```

**Key points**
- The controller quorum agrees on metadata; brokers replicate the records in each partition.
- Followers pull records, and their next fetch positions report how far they have copied.
- `acks=all` waits for replication progress, not for consumer work to finish.

## Choose What Should Fail

For orders, it is usually better to reject a write than to tell a customer it was safely accepted when only one broker has it. With replication factor three, `min.insync.replicas=2`, and `acks=all`, you can keep acknowledging writes after one replica is lost if the other two remain in sync and a leader is reachable. If a second data replica becomes unavailable, you have chosen to stop acknowledging writes rather than weaken the guarantee.

```mermaid
flowchart TD
    Write["Producer uses acks=all"] --> Route["Reachable partition leader?"]
    Route -->|"No"| Refresh["Refresh routing or fail"]
    Route -->|"Yes"| Minimum["ISR meets the topic minimum?"]
    Minimum -->|"No"| Reject["Reject the write"]
    Minimum -->|"Yes"| Wait["Wait for ISR replication"]
```

1. **Producer uses acks=all** sends the write and asks for the replication acknowledgment.
2. **Reachable partition leader?** determines whether the write can get to the broker that owns it. **Refresh routing or fail** is the path when the producer cannot reach that leader within its available time.
3. If there is a reachable leader, **ISR meets the topic minimum?** is the admission check. **Reject the write** is the path when too few replicas are in sync at that check.
4. With enough replicas, **Wait for ISR replication** is the path to success. The ISR can change while a write is in flight, so passing admission does not guarantee an acknowledgment.

Treat a timeout as an unknown outcome. A request may have reached the leader and been appended even though the application never got a success response. A lost connection and a rejection before append are not the same event. Do not turn both into “the order definitely was not published.”

There is a cost to keeping three copies. Budget storage for three copies of each retained record, even though a lagging or unavailable follower may not have every record yet. Each follower fetches its copy over the network. A slow disk or a saturated link can raise acknowledgment latency while the affected follower is still in the ISR. When it recovers, copying the backlog consumes bandwidth and disk throughput alongside live writes. Watch ISR changes and write latency together before you change a timeout.

Place replicas and controller voters across **failure domains**, groups of machines that can fail together because they share infrastructure such as power or a network. Three brokers in one rack may all disappear in the same outage. Use `broker.rack` to describe broker placement and inspect the resulting replica assignments; the lab’s three local processes provide no such isolation. At larger scale, dedicated controller processes also keep controller work from competing directly with broker workloads for the same process resources.

A quorum problem calls for a different response from an ISR problem. If a three-voter quorum loses two voters, the remaining voter cannot commit new metadata decisions. An already established partition leader may still serve traffic using its current metadata where no metadata change is needed. Do not count on new topic creation, leadership changes, or ISR updates until quorum operation returns.

Finally, give clients multiple reachable broker addresses. More addresses help at bootstrap, but they do not repair bad advertised addresses. You can reach a seed broker and still fail to publish if the broker it advertises as leader is unreachable from the application.

```bash
# Wrong: this is a controller listener, not the topic client's entry point.
bin/kafka-topics.sh --bootstrap-server 127.0.0.1:19093 \
  --describe --topic order-events

# Right: use broker listeners that this client can actually reach.
bin/kafka-topics.sh --bootstrap-server "$brokers" \
  --describe --topic order-events
```

**Key points**
- Acknowledgment safety comes from the combination of `acks`, replication factor, and minimum ISR.
- A slow in-sync follower can raise write latency before it causes a visible change in ISR size.
- Diagnose data replica failures and controller quorum failures separately.

## What Kafka Replication Is NOT

```mermaid
flowchart TD
    Ack["Successful replicated write"] --> Copies["Copies under the current ISR policy"]
    Copies -->|"does not imply"| Backup["Recoverable backup"]
    Copies -->|"does not imply"| Flush["Per-record disk flush"]
    Copies -->|"does not imply"| Shipment["Completed shipment"]
```

1. A **Successful replicated write** gives you **Copies under the current ISR policy** when the producer uses `acks=all`.
2. **Copies under the current ISR policy** do not imply a **Recoverable backup**. The copies are part of the same live system and follow its deletion rules.
3. Those copies do not imply a **Per-record disk flush**. Replication acknowledgments do not require a separate forced write to durable media for every record.
4. Those copies do not imply a **Completed shipment**. Kafka has accepted a record; the shipping service has its own work and its own failure modes.

### Not a Backup

**Retention** is the policy for how long, or how much, Kafka keeps in a log. Replicas serve the same topic under the same retention policy. If data ages out, or someone deletes the topic, you cannot ask a follower to preserve the previous history as an independent restore point. If the business needs to recover from deletion or keep orders longer than Kafka retention permits, maintain an independent copy and test that you can restore it.

### Not a Disk Flush

A broker can append through the operating system’s **page cache**, memory the operating system uses to hold file data before writing it to storage. Waiting for multiple brokers to append protects against a different class of failures than forcing each individual write to disk. A graceful broker stop in this lab does not establish what happens when several hosts lose power at the same time. Do not infer a storage guarantee from a successful producer response.

### Not Proof That an Order Was Processed

The acknowledgment does not say the shipping service read the record, wrote its database row, or called the carrier. Likewise, producer idempotence does not stop application code from submitting the same order as two separate sends. Use the producer result to answer “did Kafka acknowledge this publish?” Track fulfillment separately to answer “did the order ship?”

**Key points**
- Live replicas do not provide an independent restore point.
- Replication acknowledgments and disk flushes answer different durability questions.
- A broker acknowledgment is not a downstream business outcome.

## Putting It All Together

Run one controlled failure and one policy change. Keeping two controller voters alive during both steps lets you isolate the effect of the topic’s minimum ISR. If you simply stopped a second combined node, you would lose the controller majority at the same time and make the outcome harder to interpret.

```mermaid
flowchart TD
    Healthy["Healthy cluster"] --> Stop["Stop the partition leader"]
    Stop --> Two["Two replicas keep writing"]
    Two --> Raise["Raise the minimum to three"]
    Raise --> Strong["acks=all cannot succeed"]
    Raise --> Weak["acks=1 can succeed"]
    Strong --> Restore["Restore the minimum to two"]
    Weak --> Restore
```

1. Start with a **Healthy cluster**: three controller voters are running, the partition’s ISR has three members, and the normal publisher succeeds.
2. **Stop the partition leader**. Wait for a surviving broker to take leadership and for the stopped broker to leave the ISR.
3. **Two replicas keep writing** because the topic still requires two and the controller quorum still has a majority.
4. **Raise the minimum to three** without stopping another process. You have changed the data policy without changing the number of live controller voters.
5. **acks=all cannot succeed** with only two in-sync replicas. **acks=1 can succeed** on the reachable leader because it asks for a local append, not the stronger replication acknowledgment.
6. After trying both profiles, **Restore the minimum to two** and start the stopped process so its replica can catch up.

Use the topic description to find the current `Leader`. Set `node_to_stop` to that number. This is a graceful stop: use it to observe leadership move, not to simulate an abrupt crash.

```bash
bin/kafka-topics.sh --bootstrap-server "$brokers" \
  --describe --topic order-events

node_to_stop=3 # Replace 3 with the current partition leader's ID.
stopped_pid=$(cat "$lab_dir/node-$node_to_stop.pid")
kill -TERM "$stopped_pid"
wait "$stopped_pid" || true

bin/kafka-topics.sh --bootstrap-server "$brokers" \
  --describe --topic order-events
```

Rerun the description until it shows a surviving leader and two ISR members. Run the publisher before changing the policy to confirm the baseline. Then raise the topic minimum and compare profiles. The strong run is expected to fail, so run the commands individually if your shell stops on errors. A failure can take time to surface because the client can retry within its delivery budget.

```bash
java -jar "$app_jar"

bin/kafka-configs.sh --bootstrap-server "$brokers" \
  --entity-type topics --entity-name order-events \
  --alter --add-config min.insync.replicas=3

java -jar "$app_jar"
java -jar "$app_jar" --spring.profiles.active=weak
```

The weak run’s success is the result to remember. It does not show that replication recovered; it shows that you asked for less. Restore the original minimum and reuse the stopped node’s existing storage. The healthy end state is a reachable leader, three assigned replicas, three ISR members, and a normal publisher that succeeds.

```bash
bin/kafka-configs.sh --bootstrap-server "$brokers" \
  --entity-type topics --entity-name order-events \
  --alter --add-config min.insync.replicas=2

start_node "$node_to_stop"

bin/kafka-topics.sh --bootstrap-server "$brokers" \
  --describe --topic order-events
```

**Key points**
- Describe the topic to check data replication and describe the quorum to check metadata replication.
- Change one failure condition at a time so you can explain the outcome.
- A successful write means only what its acknowledgment policy required.
