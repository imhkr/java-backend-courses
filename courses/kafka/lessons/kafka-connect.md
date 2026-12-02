# Kafka Connect

The orders team has a Java service that records paid orders. Finance needs those events in an export store. The first version is a scheduled job: read new events, publish them to Kafka, and save the last position. A second job reads from Kafka and writes the export.

Then the export store slows down. One write succeeds, but the job loses the response and restarts. The same event arrives again. Finance sees a duplicate, and the on-call engineer has to inspect two jobs to answer a basic question: which records are safe to replay?

The team replaces the two jobs with Kafka Connect. One connector reads the orders feed into Kafka. Another delivers Kafka records to the export store. Both report their status through the same API, but each keeps its own progress. The export store still has to make a repeated write safe.

That last distinction is what makes Connect useful in production. You stop owning the code that schedules workers, assigns work, and saves progress. You still own what counts as a successful delivery and what happens when a delivery repeats.

**Kafka Connect is an Apache Kafka runtime that runs plugins to move records between Kafka and external systems and records where each transfer can resume.**

## Separate the Pipeline From the Workers

A connector is a named configuration and the plugin instance that turns it into work. A source connector moves records into Kafka; a sink connector moves records out. A connector describes the work, while its *tasks* do the reading or writing. A *worker* is a running Connect process that hosts connectors and tasks.

A *topic* is a named Kafka log divided into partitions. Each partition has its own ordered sequence of records. The orders pipeline uses a topic as its handoff: the source can keep publishing independently of the sink. The sink can catch up only on records Kafka still retains.

```mermaid
flowchart LR
    Orders["Orders feed"] --> Source["Source task"]
    Source --> Topic["Orders topic"]
    Topic --> Sink["Sink task"]
    Sink --> Export["Export store"]
```

1. **Orders feed** exposes paid-order events for the **Source task** to read. The feed needs a way to identify where a later read should resume.
2. **Source task** turns those events into records for the **Orders topic**. It can checkpoint its input progress after Kafka accepts the corresponding records.
3. **Orders topic** retains the records independently of the **Sink task**. A slow export does not immediately force the source to stop.
4. **Sink task** reads the topic and writes to the **Export store**. It tracks Kafka positions independently of the source's position in the feed.

A *checkpoint* is a saved position from which work can resume. The source checkpoint might be a file position or a database log position. The sink checkpoint is an offset, a position in a Kafka partition. These numbers answer different questions. A source position can advance while the sink is stalled, and a sink that has caught up tells you nothing about whether the source is still receiving new orders.

Connect offers standalone and distributed worker modes. Standalone mode runs in one process and can store source offsets in a local file. In distributed mode, workers coordinate as a group and share connector configuration, source offsets, and status through Kafka. One distributed worker is sufficient for the lab. Multiple workers give production tasks somewhere else to run after a worker leaves, provided the replacement can load the plugin and reach the same external system.

`tasks.max` sets a ceiling, not a throughput target. A source that reads one sequential input may generate only one task. A sink can share topic partitions across tasks, but extra tasks cannot give the same partition to two members of the same consumer group. A consumer group is a set of readers that share partition assignments.

**Key points**
- Connectors describe work, tasks perform it, and workers host them.
- Source and sink checkpoints describe different positions and move independently.
- Distributed mode can move tasks between workers, but it cannot move their external data.

## Build the Orders Export

Use Apache Kafka 4.4.0 with one broker reachable at `localhost:9092`, Java 25, and a writable lab directory. For this one-broker lab, ensure the broker configuration sets `offsets.topic.replication.factor=1` before startup if `__consumer_offsets` does not already exist. This broker setting is separate from the three Connect internal-topic replication settings. A broker is the server that stores and serves Kafka records. The example uses Kafka's FileStream plugins so you can inspect both ends without installing a database connector. Local files make the transfer easy to see; they do not make this a production file-ingestion design.

The Java application writes one event per line. An `eventId` identifies a single event and must stay the same when that event is replayed. An `orderId` identifies the order, which can have multiple events over its lifetime. Save this as `OrderExportApp.java`.

```java
package com.example.connect;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Locale;

public final class OrderExportApp {

    public static void main(String[] args) throws IOException {
        if (args.length != 3) {
            throw new IllegalArgumentException("Usage: OrderExportApp <file> <eventId> <orderId>");
        }

        Path output = Path.of(args[0]);
        long eventId = Long.parseLong(args[1]);
        long orderId = Long.parseLong(args[2]);
        String event = String.format(
                Locale.ROOT,
                "{\"eventId\":%d,\"orderId\":%d,\"status\":\"PAID\"}\n",
                eventId,
                orderId);

        Files.writeString(output, event, StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.APPEND);
    }
}
```

```mermaid
flowchart LR
    App["Java app"] --> Input["Input file"]
    Input --> Reader["FileStream source"]
    Reader --> Route["RegexRouter"]
    Route --> Kafka["Orders topic"]
    Kafka --> Writer["FileStream sink"]
    Writer --> Output["Output file"]
```

1. **Java app** appends a newline-terminated event to **Input file**, so the reader can identify the end of each event.
2. **Input file** supplies complete lines to **FileStream source**, which represents each line as a string and supplies its source position.
3. **FileStream source** hands each record to **RegexRouter**, which changes its topic name from `orders.export` to `orders.export.v1`.
4. **RegexRouter** leaves the payload alone. The worker converts the routed record to bytes and sends it to **Orders topic**. No intermediate topic is needed.
5. **Orders topic** supplies records to **FileStream sink** through the sink worker's consumer. The worker converts the payload bytes back to a string.
6. **FileStream sink** appends that string to **Output file**, where you can check the transfer without reading Kafka directly.

Save the worker settings as `orders-worker.properties`. If Kafka is installed somewhere other than `/opt/kafka`, adjust `plugin.path` and `KAFKA_HOME`. A *converter* translates between Connect values and Kafka bytes. Here, both worker defaults are `StringConverter`, so the JSON-looking event is carried as text without being parsed.

```properties
bootstrap.servers=localhost:9092
group.id=orders-connect-lab
listeners=http://127.0.0.1:8083
plugin.path=/opt/kafka/libs/connect-file-4.4.0.jar

config.storage.topic=connect-orders-configs
offset.storage.topic=connect-orders-offsets
status.storage.topic=connect-orders-status

# One replica is for the one-broker lab only.
config.storage.replication.factor=1
offset.storage.replication.factor=1
status.storage.replication.factor=1

key.converter=org.apache.kafka.connect.storage.StringConverter
value.converter=org.apache.kafka.connect.storage.StringConverter
offset.flush.interval.ms=5000
```

Create the data topic explicitly. The three partitions let you inspect the sink's assignments; this demo does not promise one global order across them. Start Connect in the foreground so you can also inspect the worker log.

```bash
KAFKA_HOME=/opt/kafka
mkdir -p /tmp/connect-orders classes
touch /tmp/connect-orders/input.ndjson

"$KAFKA_HOME/bin/kafka-topics.sh" --bootstrap-server localhost:9092 \
  --create --topic orders.export.v1 --partitions 3 --replication-factor 1

"$KAFKA_HOME/bin/connect-distributed.sh" orders-worker.properties
```

In a second terminal, register the connectors with the worker's REST API, its HTTP interface for administering the pipeline. `RegexRouter` is a *single-message transform*, or SMT: it receives one record at a time, rewrites its topic if the pattern matches, and otherwise returns it unchanged. The transform demonstrates routing without requiring the Java application to know the Kafka topic.

```bash
KAFKA_HOME=/opt/kafka
connect=http://127.0.0.1:8083

cat > orders-file-source.json <<'JSON'
{
  "name": "orders-file-source",
  "config": {
    "connector.class": "org.apache.kafka.connect.file.FileStreamSourceConnector",
    "tasks.max": "1",
    "file": "/tmp/connect-orders/input.ndjson",
    "topic": "orders.export",
    "transforms": "route",
    "transforms.route.type": "org.apache.kafka.connect.transforms.RegexRouter",
    "transforms.route.regex": "^orders\\.export$",
    "transforms.route.replacement": "orders.export.v1"
  }
}
JSON

cat > orders-file-sink.json <<'JSON'
{
  "name": "orders-file-sink",
  "config": {
    "connector.class": "org.apache.kafka.connect.file.FileStreamSinkConnector",
    "tasks.max": "1",
    "topics": "orders.export.v1",
    "file": "/tmp/connect-orders/output.ndjson"
  }
}
JSON

curl -fsS -H 'Content-Type: application/json' \
  --data-binary @orders-file-source.json "$connect/connectors"
curl -fsS -H 'Content-Type: application/json' \
  --data-binary @orders-file-sink.json "$connect/connectors"

curl -fsS "$connect/connectors/orders-file-source/status"
curl -fsS "$connect/connectors/orders-file-sink/status"
```

Wait for both tasks to report `RUNNING`. Append two events, then inspect the output once the sink has caught up. Look for both IDs, not a particular order. The file source supplies no record key, so this setup does not keep every record for an order together by key.

```bash
javac --release 25 -d classes OrderExportApp.java
java -cp classes com.example.connect.OrderExportApp /tmp/connect-orders/input.ndjson 7001 501
java -cp classes com.example.connect.OrderExportApp /tmp/connect-orders/input.ndjson 7002 502
cat /tmp/connect-orders/output.ndjson
```

**Key points**
- The worker properties configure the Connect process; the REST requests configure individual connectors.
- `RegexRouter` changes the destination topic before publication, not after it.
- `StringConverter` carries text; it does not check that the text is valid JSON.

## Under the Hood

### From REST Request to Assigned Task

The distributed startup script launches `ConnectDistributed`. The process starts a `Worker` to run connectors and tasks and a `DistributedHerder` to coordinate configuration and assignments. A worker can join the group and expose REST even when there are no user connectors to run.

The worker group uses three internal topics. `KafkaConfigBackingStore` reads and writes the desired configuration. `KafkaOffsetBackingStore` backs the lab's source checkpoints. `KafkaStatusBackingStore` records connector and task states. These topics are compacted: Kafka can remove older values for a key while retaining the latest value. The configuration topic has one partition, giving all workers one order in which to apply configuration changes.

```mermaid
sequenceDiagram
    participant R as REST
    participant H as Herder (also group leader in this lab)
    participant C as Config topic
    participant G as Worker group
    participant W as Worker
    R->>H: Submit connector config
    H->>C: Store connector config
    H->>G: Rejoin for connector assignment
    G-->>H: Deliver connector assignment via group member
    H->>W: Start assigned connector
    H->>W: Request task configs
    W-->>H: Return task configs including task.class
    H->>C: Store task configs
    H->>G: Rejoin for task assignments
    G-->>H: Deliver task assignments via group member
    H->>W: Start assigned tasks
```

1. **REST** passes the submitted connector configuration to **Herder**. In a multiworker group, a create request sent to a nonleader can be forwarded to the leader.
2. The leader's **Herder** persists the configuration in **Config topic**. A process restart does not erase the registered connector.
3. The **Worker group** assignment reaches the assigned worker's **Herder** through its group member. The herder asks its local **Worker** to load and start the connector.
4. The connector's **Herder** asks its **Worker** to generate task configurations. The worker calls `taskConfigs(int maxTasks)` and includes the class supplied by `Connector.taskClass()` in each configuration. The file source returns one configuration for its one sequential input.
5. The leader's **Herder** persists the task configurations in **Config topic**, receiving them from the connector's herder if it runs elsewhere. After the **Worker group** assigns the tasks, each assigned **Herder** asks its local **Worker** to instantiate the class named in each task configuration and start the task. A task need not run on the same worker as its connector.

The REST request is a control operation, not a data transfer. A successful create response tells you the configuration was accepted. Plugin initialization or task startup can still fail afterward, which is why you inspect both the connector state and each task state.

### From a File Line to a Source Checkpoint

A `SourceRecord` carries two kinds of coordinates. Its topic tells the worker where to publish it. Its *source partition* identifies the external input, and its *source offset* says how far that input has been read. `FileStreamSourceTask` uses the filename to identify the input and a file position for progress. When opening the file, it can look up the previous position through an `OffsetStorageReader`.

```mermaid
sequenceDiagram
    participant S as Source task
    participant W as Source worker
    participant P as Producer
    participant K as Kafka broker (orders partition leader)
    participant O as Offset store
    W->>S: Poll for source records
    S-->>W: Return records and positions
    W->>W: Transform then convert
    W->>P: Send producer record
    P->>K: Send produce request
    K-->>P: Return produce response
    P-->>W: Report successful send
    W->>O: Flush eligible positions
```

1. **Source worker** calls `SourceTask.poll()`. **Source task** returns records with their input coordinates so the worker knows which positions the batch represents.
2. **Source worker** applies `RegexRouter`, then runs the converters. It needs the final topic before it submits the byte record to **Producer**.
3. **Producer**, a `KafkaProducer`, sends the record to the **Kafka broker** that leads the target partition of the orders topic. The producer can buffer records, and its background I/O thread handles the broker exchange rather than making each task wait synchronously for each record.
4. The **Kafka broker** returns the produce response. On success, **Producer** reports the successful send to **Source worker** through the send callback.
5. **Source worker** tracks which submitted positions are now eligible to save. The periodic offset flush uses `OffsetStorageWriter` to persist them in **Offset store**. A later position on the same input cannot make an earlier unacknowledged record safe to skip.

The lab uses the ordinary `WorkerSourceTask` path, where publication and source checkpointing are separate operations. If the worker dies after Kafka accepts event `7001` but before the file position is saved, the replacement reads from the older position and can publish `7001` again. Shortening `offset.flush.interval.ms` can reduce the amount of work replayed after a failure, but it adds checkpoint traffic and does not remove the gap.

### From a Kafka Record to a Sink Checkpoint

`WorkerSinkTask` runs the other direction. Its `KafkaConsumer` fetches Kafka records as bytes. The worker applies the converters first and then any sink SMTs, because a sink transform needs a Connect record to operate on. The task receives a collection of `SinkRecord` objects through `SinkTask.put()`.

```mermaid
sequenceDiagram
    participant W as Sink worker
    participant C as Consumer
    participant T as Sink task
    participant D as Output file
    participant G as Group coordinator (broker)
    participant O as __consumer_offsets
    W->>C: Poll topic partitions
    C-->>W: Return record bytes
    W->>W: Convert then transform
    W->>T: Put sink records
    T->>D: Append records
    W->>T: Call preCommit with next-read offsets
    T->>D: Flush output
    T-->>W: Return supplied offsets
    W->>C: Commit next offsets
    C->>G: Send offset commit request
    G->>O: Store committed group offsets
```

1. **Sink worker** polls **Consumer**, which returns records from the topic partitions assigned to this task.
2. **Sink worker** converts the bytes, applies any sink transforms, and passes the records to **Sink task**. The main lab sink has no transform.
3. **Sink task** appends the strings to **Output file**. That action does not, by itself, commit Kafka offsets.
4. When it is time to commit, **Sink worker** calls `SinkTask.preCommit()`. In the lab, the default method calls the task's `flush()` on **Output file** and returns the supplied offsets. A stream flush is not a guarantee that the file survives a host failure.
5. **Sink worker** asks **Consumer** to commit the returned next-read positions. The consumer sends the request to the broker **Group coordinator**, which persists successful commits in `__consumer_offsets`.

A sink that buffers writes asynchronously must not let offsets pass writes that have only been queued. It can wait for writes in `flush()` or override `preCommit()` to report only work the destination has confirmed. If it reports too much, a restart can skip undelivered records. If it writes successfully and dies before the offset commit, the next task can deliver those records again. The sink's default consumer group in the lab is `connect-orders-file-sink`, not the Connect worker group `orders-connect-lab`.

### See It Yourself

Inspect both connector checkpoints after records have moved and a flush cycle has had time to run. The source response describes file progress. The sink response describes topic-partition progress. The consumer-group command independently shows the sink's committed positions and how far they are from the ends of the partitions.

```bash
curl -fsS "$connect/connectors/orders-file-source/offsets"
curl -fsS "$connect/connectors/orders-file-sink/offsets"

"$KAFKA_HOME/bin/kafka-consumer-groups.sh" --bootstrap-server localhost:9092 \
  --describe --group connect-orders-file-sink
```

If you attach a debugger to the lab worker, break on `FileStreamSourceTask.poll()` and `SinkTask.preCommit()`. The first lets you inspect the source records and their positions. The second lets you inspect the Kafka positions being considered for commit. The difference is easier to remember when you have seen both.

**Key points**
- Connector and task assignments come from shared configuration; they are not tied to the REST server you called.
- A source transforms before conversion; a sink converts before transformation.
- Source checkpoints and sink consumer offsets are separate, and neither is a receipt from the other end.

## Operate It Under Load

Start an investigation by asking which boundary stopped moving. *Consumer lag* is the distance between the sink group's committed offset and the end of a partition. Lag tells you about records already in Kafka. It does not tell you whether the source has fallen behind the Java service or whether the finance store has finished processing a write.

```mermaid
flowchart TD
    Alert["Export is late"] --> Check["Compare progress at both ends"]
    Check --> Source["Source checkpoint is stalled"]
    Check --> Sink["Sink lag is growing"]
    Check --> Reject["Rejected records are growing"]
    Source --> Input["Inspect input and publish errors"]
    Sink --> Store["Inspect destination and task load"]
    Reject --> Queue["Inspect error metrics and any DLQ"]
```

1. **Export is late** triggers **Compare progress at both ends**. Check the upstream event age, the source checkpoint, and the sink group's lag rather than relying on `RUNNING` alone.
2. If **Source checkpoint is stalled**, **Inspect input and publish errors**. The input might be idle or inaccessible, or the source might have records waiting for Kafka acknowledgments.
3. If **Sink lag is growing**, **Inspect destination and task load**. A slow destination or one disproportionately busy partition can dominate delivery time even while other tasks keep up.
4. If **Rejected records are growing**, **Inspect error metrics and any DLQ**. Check available worker logs as well. The pipeline can consume quickly while skipping records, and a quarantine copy is not guaranteed.

Extra sink tasks help only when there are partitions they can take and the destination can handle more concurrent writes. If the export database is already saturated, more tasks can increase pressure on it. Also compare backlog age with topic retention, the period for which Kafka keeps records. A sink that recovers after its unread records have expired cannot drain that backlog from Kafka.

### Quarantine Bad Input Without Hiding It

A *dead-letter queue*, or DLQ, is a topic that holds records rejected from the normal path. This lab adds a separate diagnostic sink whose value converter expects JSON. Its settings do not change the original text sink. The diagnostic sink's output is for inspection only: the file plugin renders the converted value as text and does not preserve the original JSON representation.

```bash
# Wrong: errors.tolerance=all alone can skip a bad record with no quarantine copy.
# Right: create a DLQ and configure the diagnostic sink to send rejected records there.
"$KAFKA_HOME/bin/kafka-topics.sh" --bootstrap-server localhost:9092 \
  --create --topic orders.export.dlq --partitions 1 --replication-factor 1

cat > orders-json-check.json <<'JSON'
{
  "name": "orders-json-check",
  "config": {
    "connector.class": "org.apache.kafka.connect.file.FileStreamSinkConnector",
    "tasks.max": "1",
    "topics": "orders.export.v1",
    "file": "/tmp/connect-orders/checked.txt",
    "value.converter": "org.apache.kafka.connect.json.JsonConverter",
    "value.converter.schemas.enable": "false",
    "errors.tolerance": "all",
    "errors.deadletterqueue.topic.name": "orders.export.dlq",
    "errors.deadletterqueue.context.headers.enable": "true"
  }
}
JSON

curl -fsS -H 'Content-Type: application/json' \
  --data-binary @orders-json-check.json "$connect/connectors"
curl -fsS "$connect/connectors/orders-json-check/status"
```

Once the diagnostic task is running, append an invalid JSON line. The text sink can write it because it never parses it. The diagnostic sink rejects it during conversion, and Connect can send the original record bytes and error context to the DLQ.

```bash
printf '%s\n' 'not-json' >> /tmp/connect-orders/input.ndjson

"$KAFKA_HOME/bin/kafka-console-consumer.sh" --bootstrap-server localhost:9092 \
  --topic orders.export.dlq --from-beginning --max-messages 1 \
  --timeout-ms 15000 --property print.headers=true
```

A DLQ is not a catch-all for destination failures. A converter can identify one bad record; a failed batch request to a database may not identify which writes succeeded. Check whether your sink can report individual bad records and what it does with uncertain batch results. Give the DLQ an owner, alert on new entries, and restrict access: it can contain the same payloads as the input topic.

After you fix a failed task's cause, you can request a targeted restart. This resumes from committed progress; it does not repair a rejected record or rewind the connector.

```bash
curl -fsS -X POST \
  "$connect/connectors/orders-json-check/restart?includeTasks=true&onlyFailed=true"
```

**Key points**
- A `RUNNING` task can be stalled, overloaded, or skipping rejected records.
- Check source freshness, sink lag, and rejections together.
- A DLQ preserves evidence for supported record failures; it does not make an uncertain destination write safe.

## What Kafka Connect Is NOT

```mermaid
flowchart TD
    Need["What does the pipeline need?"]
    Need --> Join["Join related events"]
    Need --> Replay["Make repeated delivery safe"]
    Need --> Plugin["Add a new integration"]
    Join --> App["Stateful application"]
    Replay --> Receipt["Idempotent destination effect"]
    Plugin --> Install["Install plugin on workers"]
```

1. **What does the pipeline need?** separates application logic, destination write semantics, and plugin deployment.
2. **Join related events** leads to **Stateful application** because a join needs to retain information across records. A single-message transform sees one record at a time.
3. **Make repeated delivery safe** leads to **Idempotent destination effect**. A write can be inherently safe to repeat, or the destination can use an event ID to suppress a second application.
4. **Add a new integration** leads to **Install plugin on workers** because assigning work does not distribute the plugin code that performs it.

### Not a Workflow Engine

`RegexRouter` is a good fit because the new topic depends only on the current record's topic. Deciding that an order is eligible for export only after payment, fulfillment, and fraud review is different: the decision needs to combine events and handle any that arrive late. Keep that work in an application or a stateful stream processor, which can retain information across events. Let Connect transport the result. Doing remote lookups for each record in a custom transform also couples transfer throughput to that remote service's latency.

### Not an End-to-End Exactly-Once Guarantee

Connect can use Kafka transactions for supported source connectors in distributed mode. With exactly-once source support enabled and a compatible connector, output records and their source offsets can be committed in the same Kafka transaction. Consumers configured with `read_committed` exclude aborted transactional records. That closes a gap on the Kafka side; it does not make a separate destination write part of the same transaction.

For a PostgreSQL export, suppose the required effect is one stored row per paid-order event. Make the write *idempotent*: repeating the same event produces the same stored result. First give the destination a unique identity for each event.

```sql
CREATE TABLE delivered_order_events (
    event_id bigint PRIMARY KEY,
    order_id bigint NOT NULL,
    status text NOT NULL
);

-- Wrong for replay: running this insert twice raises a unique-key error.
INSERT INTO delivered_order_events (event_id, order_id, status)
VALUES (7001, 501, 'PAID');
```

Use the following write for a sink whose required effect is the row itself. On the first delivery of `7002` it inserts one row. On the second it inserts none and succeeds. A sink built around this write can report the offset as safe after `COMMIT` succeeds, not when the statement is merely submitted.

```sql
BEGIN;

-- Right for immutable events: a repeated event ID adds no second row.
INSERT INTO delivered_order_events (event_id, order_id, status)
VALUES (7002, 502, 'PAID')
ON CONFLICT (event_id) DO NOTHING;

COMMIT;
```

This is a destination design, not a feature of the FileStream sink. It assumes the producer never reuses an `eventId` for different content. If delivery also changes a balance, record the event identity and change the balance in the same database transaction. Otherwise a crash between those actions can leave a receipt for work you never did.

### Not a Plugin Package Manager

Connect discovers plugins from the worker's installation and `plugin.path`. Registering a connector through REST does not download a JAR or distribute it. A connector can work on one worker and fail after reassignment if another worker is missing the plugin or a compatible dependency.

Build each worker from the same pinned set of plugin artifacts. Verify the installed plugins on each worker before moving traffic. `GET /connector-plugins` describes the worker that serves the request; one successful response is not a cluster-wide inventory.

**Key points**
- Keep multi-event business decisions out of single-message transforms.
- Make replay safe where the external effect occurs, even if source publication is transactional.
- Deploy plugin code consistently before routing tasks to new workers.

## Putting It All Together

Before calling the orders pipeline ready, prove three things: a valid event reaches the destination, an invalid event is visible to the operator, and a repeated event cannot duplicate a business effect. Each test crosses a different boundary. Seeing a payload in a topic proves none of the other two.

```mermaid
flowchart LR
    Deploy["Verify worker plugins"] --> Send["Send a known event"]
    Send --> Check["Check output and offsets"]
    Check --> Fail["Exercise rejection and restart"]
    Fail --> Decide["Decide if replay is safe"]
```

1. **Verify worker plugins** checks that each worker eligible for assignment can load the connector classes.
2. **Send a known event** gives you an event ID to trace from the Java app through Kafka to the destination.
3. **Check output and offsets** confirms both the visible effect and the progress reported by the two connectors.
4. **Exercise rejection and restart** checks that malformed data is visible and that a task can resume after a restart.
5. **Decide if replay is safe** requires checking the actual destination behavior with the same event ID more than once. A healthy status and a moving offset cannot substitute for that test.

In the lab, list the available connector plugins and request a restart of the file sink.

```bash
curl -fsS "$connect/connector-plugins"
curl -fsS -X POST "$connect/connectors/orders-file-sink/restart?includeTasks=true"
```

The restart response acknowledges the request, not its completion. Confirm in the worker log that the sink task stopped and started again, then check that the new task reports `RUNNING`. Capture its committed offsets before sending the test event.

```bash
curl -fsS "$connect/connectors/orders-file-sink/status"
curl -fsS "$connect/connectors/orders-file-sink/offsets"
java -cp classes com.example.connect.OrderExportApp /tmp/connect-orders/input.ndjson 7003 503
```

Check the output until event `7003` appears, then recheck the committed offsets until they advance from the baseline.

```bash
tail -n 5 /tmp/connect-orders/output.ndjson
curl -fsS "$connect/connectors/orders-file-sink/offsets"
```

A graceful restart proves the task can return to service. It does not force a crash between a destination write and an offset commit. Test that gap separately against the actual destination before rollout. In production, replace the local files with systems reachable from any eligible worker, replicate the internal topics, and set an alert for stalled progress before the backlog approaches retention.

**Key points**
- Verify the destination effect as well as connector status and committed offsets.
- Treat restart, rejection, and replay as separate tests.
- Use Connect to manage transfer and progress; design the destination to survive repeated delivery.
