# Change Data Capture with Debezium

The Orders API marks order `1` as `PAID` in PostgreSQL. A support dashboard needs to show that change, but it reads from a separate database so that dashboard traffic cannot slow down checkout.

Your first implementation updates PostgreSQL and then sends a Kafka message. It works until the process dies between those operations. The payment is recorded, but the dashboard still says `PLACED`. Moving the send before the database commit just reverses the failure: now the dashboard can show a payment that rolled back.

PostgreSQL already records changes in its write-ahead log, or WAL, so it can recover after a crash. Instead of asking the Orders API to report each change separately, you can read a logical stream of committed changes from that log.

Debezium reads that stream and publishes row changes to Kafka. The dashboard updates its own query table from those records. The API still completes when its database transaction commits; the dashboard catches up independently.

**Change data capture (CDC) is the process of turning committed database changes into a stream that other systems can consume without asking the writing application to publish each change.**

## Choose What to Capture

The dashboard needs the latest status of every order. It does not need to know who authorized a payment or why it was approved. That makes a row-change feed a good fit: the `orders` table already contains the state the dashboard wants. The dashboard's copy is a *projection*: data derived from another system and shaped for a particular query.

```mermaid
flowchart LR
    API["Orders API"] --> DB["Orders table"]
    DB --> CDC["Debezium"]
    CDC --> Topic["Orders topic"]
    Topic --> View["Order view"]
```
1. **Orders API** writes to **Orders table**, the source of truth for order status.
2. **Debezium** receives committed changes to **Orders table** through PostgreSQL logical replication, which exposes table changes rather than raw disk modifications.
3. **Debezium** publishes those changes to **Orders topic**, a named Kafka log that the dashboard can read independently of the API.
4. The dashboard's consumer reads **Orders topic** and updates **Order view**, its own query table. A slow dashboard does not hold the API transaction open.

A row-change feed also captures writes made outside the Java application. If an operator corrects an order with SQL, Debezium sees the correction. That's useful for keeping copies in sync. It also means the feed cannot tell whether a change came from a customer request, a repair script, or a migration just by looking at the new status.

Use a raw feed when consumers need a copy of state and can tolerate a deliberate dependency on the source schema. If consumers need to act on an explicit business decision, publish a named event through an *outbox*: a table where the application writes the event in the same transaction as the business change. Debezium can capture that table instead. If all you need is a daily export, a scheduled query may be easier to operate than a replication pipeline.

**Key points**
- Capture a business table to copy state; capture an outbox table to distribute explicit business events.
- CDC removes the second write from the API request, not the delay before another system sees the change.
- A raw feed exposes source schema decisions to its consumers.

## Build the Orders Feed

This lab uses two PostgreSQL databases, `orders` and `order_views`, a Kafka broker running in KRaft mode, and a distributed Kafka Connect worker with the Debezium PostgreSQL connector installed. Kafka Connect is the runtime that loads the connector and sends its records to Kafka. Use a Debezium release that supports your PostgreSQL server and Kafka Connect worker; the Java application does not load Debezium as a library.

Configure PostgreSQL with `wal_level=logical` and capacity for at least one additional replication slot and WAL sender. A *publication* selects which tables and operations PostgreSQL exposes. A *logical replication slot* tracks the position of a reader and can retain WAL the reader still needs. Create the publication yourself so the connector does not decide which tables to publish.

Run `orders.sql` as an administrator in `orders`. The example assumes you have already provisioned `orders_app` as a login role and `orders_cdc` as a login role with logical replication access. Allow the Connect worker to connect to `orders` using that role.

```sql
CREATE TABLE public.orders (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('PLACED', 'PAID', 'CANCELLED')),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);

ALTER TABLE public.orders REPLICA IDENTITY FULL; -- Keep the old revision on delete.
CREATE PUBLICATION orders_cdc_pub FOR TABLE public.orders;

GRANT CONNECT ON DATABASE orders TO orders_app, orders_cdc;
GRANT USAGE ON SCHEMA public TO orders_app, orders_cdc;
GRANT SELECT ON public.orders TO orders_app, orders_cdc;
GRANT UPDATE (status, revision) ON public.orders TO orders_app;

INSERT INTO public.orders (status) VALUES ('PLACED');
```

A *revision* is an application-owned number that increases on every change to an order. The projection uses it to reject stale records. All writers, including maintenance scripts, must increment it when they update a row, and deleted IDs must not be reused. Remove orders with `DELETE`, not `TRUNCATE`: truncation does not produce a delete envelope for each removed row, and this projection does not handle it. A primary key identifies a row; it does not enforce these rules.

*Replica identity* tells PostgreSQL what old row information to include for logical decoding. The default identity for this table uses its primary key, which isn't enough to recover the old revision on delete. `FULL` is a deliberate choice for this small table. It can increase WAL volume and expose old values that downstream readers otherwise would not receive. Don't copy it onto a wide or sensitive table without checking what the feed needs.

### Keep Kafka Out of the Write Transaction

This is the wrong version. Even if Spring opens a PostgreSQL transaction around `pay`, waiting for a Kafka acknowledgment does not enlist Kafka in that transaction.

```java
package com.example.orders;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.transaction.annotation.Transactional;

public class DualWriteOrderService {
    private final JdbcTemplate jdbc;
    private final KafkaTemplate<String, String> kafka;

    public DualWriteOrderService(JdbcTemplate jdbc, KafkaTemplate<String, String> kafka) {
        this.jdbc = jdbc;
        this.kafka = kafka;
    }

    @Transactional
    public void pay(long orderId) {
        int changed = jdbc.update("""
                UPDATE public.orders
                SET status = 'PAID', revision = revision + 1
                WHERE id = ? AND status = 'PLACED'
                """, orderId);
        if (changed != 1) {
            throw new IllegalStateException("Order is missing or not PLACED");
        }
        kafka.send("orders.paid.v1", Long.toString(orderId), "PAID").join(); // Can publish before SQL commits.
    }
}
```

Use the following Maven project for both the writer and the projection. The Boot parent manages the Java library versions; the Connect worker is deployed separately.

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
    <artifactId>orders-cdc</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.kafka</groupId>
            <artifactId>spring-kafka</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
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

Use separate Spring profiles to run the HTTP writer and the projection worker as different processes. Put this configuration in `src/main/resources/application.yml`:

```yaml
spring:
  datasource:
    url: ${JDBC_URL}
    username: ${JDBC_USER}
    password: ${JDBC_PASSWORD}
---
spring:
  config:
    activate:
      on-profile: projection
  main:
    web-application-type: none
app:
  kafka:
    bootstrap-servers: ${KAFKA_BOOTSTRAP_SERVERS:localhost:9092}
```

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

The right version does one database write and lets Debezium report the committed result. The `WHERE` clause and revision increment run in the same statement, so two concurrent requests cannot both take an order from `PLACED` to `PAID`.

```java
package com.example.orders;

import org.springframework.context.annotation.Profile;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@Profile("writer")
@RestController
public class OrdersController {
    private final JdbcTemplate jdbc;

    public OrdersController(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @PostMapping("/orders/{id}/pay")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Transactional
    public void pay(@PathVariable("id") long orderId) {
        int changed = jdbc.update("""
                UPDATE public.orders
                SET status = 'PAID', revision = revision + 1
                WHERE id = ? AND status = 'PLACED'
                """, orderId); // State and revision commit together.
        if (changed != 1) {
            throw new ResponseStatusException(
                    HttpStatus.CONFLICT, "Order is missing or not PLACED");
        }
    }
}
```

```mermaid
flowchart TD
    Request["Pay request"] --> Update["Update order"]
    Update --> Result["One row changed?"]
    Result -->|Yes| Commit["Commit revision"]
    Result -->|No| Rollback["Roll back"]
    Commit --> Success["204 No Content"]
    Rollback --> Conflict["409 Conflict"]
```
1. **Pay request** enters the controller and runs **Update order** inside a database transaction.
2. **One row changed?** checks whether the order existed in status `PLACED`.
3. On **Yes**, **Commit revision** makes the new status and revision visible. Only then does the successful request complete with **204 No Content**.
4. On **No**, the controller throws an exception, Spring chooses **Roll back**, and MVC returns **409 Conflict**. This branch produces no order change.

### Register the Connector

Save `orders-connector.json` on the machine from which you call Connect. `postgres` is the database hostname as seen by the **worker**, not necessarily from your shell. The password shown is a lab placeholder; use your Connect deployment's secret mechanism in production.

```json
{
  "connector.class": "io.debezium.connector.postgresql.PostgresConnector",
  "tasks.max": "1",
  "database.hostname": "postgres",
  "database.port": "5432",
  "database.dbname": "orders",
  "database.user": "orders_cdc",
  "database.password": "lab-only-change-me",
  "plugin.name": "pgoutput",
  "slot.name": "orders_cdc",
  "slot.drop.on.stop": "false",
  "publication.name": "orders_cdc_pub",
  "publication.autocreate.mode": "disabled",
  "table.include.list": "public.orders",
  "topic.prefix": "ordersdb",
  "snapshot.mode": "initial",
  "tombstones.on.delete": "true",
  "key.converter": "org.apache.kafka.connect.json.JsonConverter",
  "key.converter.schemas.enable": "false",
  "value.converter": "org.apache.kafka.connect.json.JsonConverter",
  "value.converter.schemas.enable": "false"
}
```

The default topic naming scheme combines the prefix, schema, and table into `ordersdb.public.orders`. Create the topic before registering the connector. This example uses a single local broker, so its replication factor is `1`; don't use that as a production durability setting.

```bash
psql "$ORDERS_ADMIN_URL" -v ON_ERROR_STOP=1 -f orders.sql

kafka-topics.sh --bootstrap-server localhost:9092 \
  --create --topic ordersdb.public.orders --partitions 3 \
  --replication-factor 1 --config cleanup.policy=delete

curl --fail-with-body -X PUT \
  http://localhost:8083/connectors/orders-cdc/config \
  -H 'Content-Type: application/json' \
  --data-binary @orders-connector.json
```

**Key points**
- Keep the state update and revision increment in one PostgreSQL transaction.
- A publication selects changes; a replication slot tracks a logical reader's progress.
- Treat the table filter, replica identity, key, and converters as parts of the feed contract.

## Under the Hood

### Startup: Establish a Starting Point

Kafka Connect loads `PostgresConnector`, which supplies the configuration for a `PostgresConnectorTask`. That task owns one PostgreSQL capture pipeline. Increasing Kafka topic partitions gives downstream consumers more room to parallelize; it does not split this connector's PostgreSQL stream across several tasks.

The task uses the configured publication and slot and checks for saved source progress. On a fresh start with `snapshot.mode=initial`, `PostgresSnapshotChangeEventSource` reads the selected table from a consistent database view coordinated with a WAL position. This pairing matters: a table scan followed by a connection to the *current* end of WAL could miss an update committed during the scan.

Each existing row becomes a read record with `op: "r"`. It represents state at the snapshot, not an earlier insert being played back. `PostgresStreamingChangeEventSource` then continues from the coordinated position, so changes committed while the snapshot ran can still arrive. If a connector with a completed initial snapshot restarts with valid saved progress and the required WAL, it resumes rather than scanning the table again.

### Runtime: Follow One Committed Update

```mermaid
sequenceDiagram
    participant App as Orders API
    participant PG as Postgres
    participant Capture as Debezium capture loop
    participant Task as Debezium task
    participant CW as Connect worker
    participant K as Kafka
    App->>PG: Update and request commit
    Note over PG: PostgreSQL commits the transaction
    par SQL response
        PG-->>App: Commit succeeds
    and Logical replication
        PG-->>Capture: Stream committed change
        Capture->>Task: Queue source record for polling
    end
    CW->>Task: Poll source records
    Task-->>CW: Return batch containing queued record
    CW->>K: Produce data record
    K-->>CW: Acknowledge produce
    CW->>K: Save source offset later
    K-->>CW: Confirm offset write
    CW->>Task: Notify offset commit
    Task->>PG: Report flush position
```
1. **Orders API** sends the SQL update and commits. **Postgres** records the change and the commit in WAL.
2. **Postgres** reports commit success to **Orders API** without waiting for Debezium or Kafka.
3. Independently of the SQL response, **Postgres** uses `pgoutput` to stream the committed change over the replication connection. The **Debezium capture loop** turns it into a source record and queues it for the **Debezium task** to return when polled.
4. On its own schedule, **Connect worker** polls **Debezium task** for available source records.
5. **Debezium task** returns a batch containing the queued record. Each record has its own source partition and source offset metadata.
6. **Connect worker** converts the key and value to bytes and asks **Kafka** to append the data record to the destination partition.
7. **Kafka** acknowledges the produce according to the producer's acknowledgment policy. This says nothing about whether the dashboard processed it.
8. **Connect worker** saves source progress to an internal topic in **Kafka**. These saves can cover a batch of records.
9. **Kafka** confirms the offset write to **Connect worker**, making that progress available for restart.
10. **Connect worker** notifies **Debezium task** of the offset commit; that is separate from returning records in a poll.
11. **Debezium task** reports a flushed position to **Postgres** through replication feedback, allowing the slot to advance as PostgreSQL's retention rules permit.

The diagram shows one path through independent execution loops, not one call stack. A Java request thread runs the SQL transaction. A PostgreSQL WAL sender serves the replication connection. Debezium's capture work hands records to the polling Kafka Connect worker through a bounded in-memory `ChangeEventQueue`. If publishing slows enough to fill that queue, capture cannot keep reading at the original rate. More of the backlog stays in PostgreSQL's retained WAL.

Connect's `SourceTask.poll()` returns a `List<SourceRecord>` when records are available. Each `SourceRecord` carries a key, a value, and separate maps for the source partition and source offset. Here the source partition identifies the database stream. It is not the Kafka partition that stores the resulting record. The source offset carries restart information; it is not the Kafka offset a consumer commits after reading a message.

`JsonConverter` serializes the key and value. With schemas disabled, the change still has Debezium's *envelope*: a wrapper that includes the operation and the row images. Here is an abridged update value; the record key is `{"id":1}`.

```json
{
  "before": {"id": 1, "status": "PLACED", "revision": 1},
  "after": {"id": 1, "status": "PAID", "revision": 2},
  "op": "u"
}
```

A create has `op: "c"`, an update has `op: "u"`, and a snapshot read has `op: "r"`. Use `after` for all three when building the view. A physical delete has `op: "d"` and uses `before`. With tombstones enabled, Debezium also sends a record with the same key and a Kafka `null` value. That second record is a *tombstone*, a marker Kafka log compaction can use to remove a key's older records. It is not a second delete envelope, and the lab topic uses time- or size-based deletion rather than compaction.

### Keep the Three Positions Separate

A WAL *log sequence number* (LSN) is a position in PostgreSQL's log. `confirmed_flush_lsn` is the position a logical reader has confirmed to PostgreSQL; `restart_lsn` is the oldest WAL position the slot might still need. They need not advance together. Neither tells you what the dashboard has processed.

Kafka Connect saves connector restart progress in the worker's `offset.storage.topic`. In ordinary at-least-once operation, a crash can occur after a data record reaches Kafka but before Connect saves the corresponding source offset. On restart, Debezium can publish the same change at a **new Kafka offset**. Remember that failure window when you design the consumer.

The dashboard's consumer group, an identified set of cooperating consumers, saves its own next Kafka offset per partition. Kafka can deliver records in partition order, but it does not give this application one total order across the three partitions. With stable key serialization and partitioning, changes for order `1` go to the same partition. That still does not make a transaction affecting several orders appear atomically in the dashboard.

### See It Yourself

Check the connector status and start a console consumer. On a fresh feed, let the initial `r` record for order `1` appear before you send the pay request in the final section. Then compare the record key, operation, and revision with the later update.

```bash
curl -fsS http://localhost:8083/connectors/orders-cdc/status

kafka-console-consumer.sh --bootstrap-server localhost:9092 \
  --topic ordersdb.public.orders --from-beginning \
  --property print.key=true \
  --property print.partition=true \
  --property print.offset=true
```

Run this SQL on the source server. The last column is a WAL-distance estimate, not a measurement of files on disk. Under steady write traffic, a rising value while positions stay still is a reason to investigate.

```sql
SHOW wal_level;

SELECT slot_name, active, restart_lsn, confirmed_flush_lsn,
       pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)
           AS bytes_since_restart
FROM pg_replication_slots
WHERE slot_name = 'orders_cdc';
```

**Key points**
- The initial snapshot and its coordinated WAL position close the gap between copying current state and streaming live changes.
- The request thread, capture loop, and Connect polling loop run independently.
- PostgreSQL slot positions, Connect source offsets, and consumer offsets answer different questions.
- A record already present in Kafka can be published again at a new offset after a restart.

## Keep the Projection Correct

A consumer can fail after updating `order_view` but before committing its Kafka offset. It can also see an old change republished at a different offset. An offset-based duplicate check only solves the first case. The projection below compares the order revision instead, so neither failure can move an order backward.

Run `order-view.sql` in `order_views`. The view keeps a *delete marker*: a row with the last known revision and `deleted = true`. It records that the order is absent, even after the delete envelope has left Kafka.

```sql
CREATE TABLE public.order_view (
    order_id bigint PRIMARY KEY,
    status text,
    revision bigint NOT NULL CHECK (revision > 0),
    deleted boolean NOT NULL,
    CHECK ((status IS NULL) = deleted)
);

GRANT CONNECT ON DATABASE order_views TO projection_app;
GRANT USAGE ON SCHEMA public TO projection_app;
GRANT SELECT, INSERT, UPDATE ON public.order_view TO projection_app;
```

An unconditional *upsert*, which inserts a row or updates it on a key conflict, is the wrong version. This statement would put order `1` back into `PLACED` if a revision `1` record arrived after revision `2`.

```sql
INSERT INTO public.order_view (order_id, status, revision, deleted)
VALUES (1, 'PLACED', 1, false)
ON CONFLICT (order_id) DO UPDATE
SET status = EXCLUDED.status, revision = EXCLUDED.revision,
    deleted = EXCLUDED.deleted; -- Wrong: the last arrival wins, even if older.
```

The right version compares `(revision, deleted)` in the same SQL statement. A higher revision wins; at equal revisions, `true` sorts after `false`, so the delete wins. This matters because the delete's `before` image contains the revision of the row it removed, not a new revision.

```mermaid
flowchart TD
    Record["Kafka record"] --> Null["Tombstone?"]
    Null -->|Yes| Skip["Return normally"]
    Null -->|No| Valid["Supported row change?"]
    Valid -->|No| Stop["Stop listener container"]
    Valid -->|Yes| Apply["Apply revision guard"]
    Apply -->|Write succeeds| DB["Commit view transaction"]
    Apply -->|Write throws| Stop
    DB -->|Commit succeeds| Offset["Commit Kafka offset"]
    DB -->|Commit throws| Stop
    Skip --> Offset
```
1. **Kafka record** enters the listener, which checks **Tombstone?** by testing for a null value.
2. On **Yes**, **Return normally** skips the tombstone because the delete envelope already carries the needed row information. The container can **Commit Kafka offset**.
3. On **No**, **Supported row change?** checks that the operation and row data fit the projection's contract. On **No**, **Stop listener container** leaves the failing record for investigation instead of silently skipping it.
4. On **Yes**, **Apply revision guard** inserts a new row, updates a newer state, or leaves the stored row unchanged if the incoming change is stale.
5. **Commit view transaction** completes before the listener returns. Only then can the container **Commit Kafka offset**. If the database write or commit throws, processing goes to **Stop listener container** instead.

```java
package com.example.orders;

import java.util.Map;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.kafka.annotation.EnableKafka;
import org.springframework.kafka.config.ConcurrentKafkaListenerContainerFactory;
import org.springframework.kafka.core.DefaultKafkaConsumerFactory;
import org.springframework.kafka.listener.CommonContainerStoppingErrorHandler;
import org.springframework.kafka.listener.ContainerProperties;

@Configuration
@EnableKafka
@Profile("projection")
public class ProjectionKafkaConfiguration {
    @Bean
    public ConcurrentKafkaListenerContainerFactory<String, String> projectionKafkaFactory(
            @Value("${app.kafka.bootstrap-servers}") String bootstrapServers) {
        var factory = new ConcurrentKafkaListenerContainerFactory<String, String>();
        factory.setConsumerFactory(new DefaultKafkaConsumerFactory<>(Map.of(
                ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers,
                ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, false,
                ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest",
                ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class,
                ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class)));
        factory.getContainerProperties().setAckMode(ContainerProperties.AckMode.RECORD);
        factory.setCommonErrorHandler(new CommonContainerStoppingErrorHandler());
        return factory;
    }
}
```

```java
package com.example.orders;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;

@Component
@Profile("projection")
public class OrderProjectionListener {
    private static final String UPSERT = """
            INSERT INTO public.order_view AS stored (order_id, status, revision, deleted)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (order_id) DO UPDATE
            SET status = EXCLUDED.status, revision = EXCLUDED.revision,
                deleted = EXCLUDED.deleted
            WHERE (EXCLUDED.revision, EXCLUDED.deleted) >
                  (stored.revision, stored.deleted)
            """;

    private final ObjectMapper json;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    public OrderProjectionListener(
            ObjectMapper json, JdbcTemplate jdbc, PlatformTransactionManager transactionManager) {
        this.json = json;
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(transactionManager);
    }

    @KafkaListener(
            topics = "ordersdb.public.orders",
            groupId = "orders-projection-v1",
            containerFactory = "projectionKafkaFactory")
    public void onChange(ConsumerRecord<String, String> record) {
        if (record.value() == null) {
            return;
        }
        Change change = json.readValue(record.value(), Change.class);
        if (change == null || change.op() == null) {
            throw new IllegalArgumentException("Missing CDC operation");
        }
        boolean deleted = switch (change.op()) {
            case "d" -> true;
            case "c", "u", "r" -> false;
            default -> throw new IllegalArgumentException("Unsupported operation: " + change.op());
        };
        Row row = deleted ? change.before() : change.after();
        if (record.key() == null || row == null || row.id() == null || row.revision() == null
                || (!deleted && row.status() == null)) {
            throw new IllegalArgumentException("Incomplete order change");
        }
        transactions.executeWithoutResult(transaction ->
                jdbc.update(UPSERT, row.id(), deleted ? null : row.status(),
                        row.revision(), deleted)); // Commit before returning to the listener container.
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Change(String op, Row before, Row after) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Row(Long id, String status, Long revision) {}
}
```

Normal reads filter out delete markers:

```sql
SELECT order_id, status, revision
FROM public.order_view
WHERE order_id = 1 AND NOT deleted;
```

Stopping is a correctness choice, not a complete recovery policy. A schema change or an unavailable target database can stop this listener while the Java process stays alive. Monitor listener health and consumer lag, then restart after fixing the failure. Under load, the lab also pays for one target transaction per row. If you batch writes, keep the revision guard and acknowledge only offsets whose effects have committed.

**Key points**
- Apply the projection change before acknowledging the Kafka record.
- Guard by source revision, not merely by Kafka offset.
- Keep delete markers long enough to reject stale records; this example does not expire them.
- A stopped listener needs an alert even if its process is still running.

## What Change Data Capture Is NOT

```mermaid
flowchart LR
    Row["Row mutation"] --> Raw["Raw change"]
    Raw --> View["Read model"]
    Decision["Business decision"] --> Event["Outbox event"]
    Event --> Subscriber["Business subscriber"]
```
1. **Row mutation** produces a **Raw change**, which describes what happened to a database row.
2. **Raw change** supplies a **Read model**, a query-oriented copy of state such as the dashboard's order view.
3. **Business decision** produces an **Outbox event** when the application records an explicit outcome and its event in the same transaction.
4. **Outbox event** gives a **Business subscriber** a named fact to act on without inferring intent from a table update.

### Not a Domain Event Contract

`op: "u"` and `status: "PAID"` tell you that a stored value changed. They do not tell you that a payment provider accepted a charge, that an operator reconciled an old payment, or that an accounting action should run. Use an explicit event for those promises. Keep raw CDC topics tied to consumers that need the row state.

### Not End-to-End Exactly-Once Effects

The revision guard makes repeated delivery safe for this projection. It does not make it safe to send an email or charge a card from the listener. Those actions are outside the target database transaction. They need their own durable deduplication or an idempotency key accepted by the destination. Making a Kafka offset commit does not make an external side effect atomic.

### Not a Backup or a Replay Archive

The slot retains WAL for a reader, not for indefinite recovery. Kafka applies its own retention policy. If a projection misses the only delete for an order and that record expires, resetting its consumer offsets cannot teach the old projection that the order is gone. A new snapshot can establish a fresh view of current state; it cannot recreate lost history.

**Key points**
- Row changes describe state, not business intent.
- Repeat-safe SQL does not make external side effects repeat-safe.
- Set retention and rebuild procedures explicitly; neither a slot nor a topic replaces backups.

## Putting It All Together

Build the project and start the two profiles in separate shells. `ORDERS_ADMIN_URL` and `VIEWS_ADMIN_URL` are connection strings for `psql`; `JDBC_URL` is the Java connection string. Point the two processes at different databases.

```bash
psql "$VIEWS_ADMIN_URL" -v ON_ERROR_STOP=1 -f order-view.sql
mvn package

# Writer shell
JDBC_URL=jdbc:postgresql://localhost:5432/orders \
JDBC_USER=orders_app JDBC_PASSWORD="$ORDERS_APP_PASSWORD" \
java -jar target/orders-cdc-0.0.1-SNAPSHOT.jar --spring.profiles.active=writer

# Projection shell
JDBC_URL=jdbc:postgresql://localhost:5432/order_views \
JDBC_USER=projection_app JDBC_PASSWORD="$PROJECTION_APP_PASSWORD" \
java -jar target/orders-cdc-0.0.1-SNAPSHOT.jar --spring.profiles.active=projection
```

On a clean lab database, the seeded order has ID `1`. After observing its initial snapshot record, pay it and wait for the projection to show `PAID` at revision `2`. A second request returns `409 Conflict`; it does not increase the revision.

```bash
curl -i -X POST http://localhost:8080/orders/1/pay
```

Now verify rollback and deletion separately. Run the first transaction as the source administrator. There should be no `CANCELLED` change in the feed. Then delete the row and watch the `d` envelope and the following tombstone. The projection retains revision `2` with `deleted = true`, so the normal read returns no row.

```sql
BEGIN;
UPDATE public.orders
SET status = 'CANCELLED', revision = revision + 1
WHERE id = 1;
ROLLBACK;

DELETE FROM public.orders WHERE id = 1;
```

### Find the Backlog Before Changing Anything

```mermaid
flowchart TD
    Stale["Order view is stale"] --> Source["Source progress stalled?"]
    Source -->|Yes| Capture["Check slot and Connect"]
    Source -->|No| Group["Check consumer lag"]
    Group --> Target["Check listener and view database"]
```
1. **Order view is stale** is the symptom. Check **Source progress stalled?** while confirming that new order changes really are committing. An idle pipeline need not move.
2. On **Yes**, **Check slot and Connect**: inspect the slot positions, connector task status, worker errors, and whether Kafka accepts new records.
3. On **No**, **Check consumer lag**: compare the projection group's offsets with the ends of the Kafka partitions.
4. **Check listener and view database** if the group falls behind or the expected row is still missing. Look for a stopped container, target lock contention, or a feed that never contained the expected change.

```bash
kafka-consumer-groups.sh --bootstrap-server localhost:9092 \
  --describe --group orders-projection-v1
```

A Connect outage during heavy writes can grow retained WAL until the source runs short of disk. A retention cap such as `max_slot_wal_keep_size` limits that exposure but can leave the slot unable to resume once required WAL is gone. A projection outage is different: if Connect keeps publishing, the backlog grows in Kafka, not necessarily in PostgreSQL. Alert on source disk and slot lag separately from consumer lag.

Before deploying, rehearse database failover and loss of the required WAL. Verify that the promoted server has a usable slot at a compatible position rather than assuming a working JDBC endpoint means CDC can resume. If the old stream cannot be recovered, rebuild from a fresh snapshot into a new topic and an empty projection, validate it, and then switch readers. Dropping the old slot or resetting offsets is not a repair plan.

**Key points**
- Verify a committed update, a rollback, and a delete before trusting the feed.
- Diagnose source lag and consumer lag separately; they consume different storage.
- Rehearse connector restart, database failover, and a full projection rebuild before an outage.
