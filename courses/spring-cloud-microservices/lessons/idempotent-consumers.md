# Idempotent Consumers

At 10:04, the rewards service reads an `OrderPaid` event for order `72`. The order earns 120 points. The service adds them to account `41` and commits the change to PostgreSQL. Then the process dies before it records its progress in Kafka.

A replacement process reads the same event. Kafka has no record that the first process finished with it. The replacement runs the same code and adds another 120 points. From Kafka’s point of view, delivering the record again was the right thing to do. From the customer’s point of view, the balance is wrong.

You could record progress in Kafka before updating the balance. That closes the window for awarding points twice, but opens a worse one: if the process dies after recording progress and before updating PostgreSQL, the customer may never get their points.

Instead, write the award and a receipt for the event in one database transaction: a group of changes that commit or roll back together. Now, when the replacement sees the event, it can tell whether the award already committed. Kafka can still deliver twice; the balance changes once.

**An idempotent consumer can process the same logical event more than once without repeating its intended effect.**

## Give the Event a Stable Identity

Kafka tracks progress with an *offset*, a record’s position within a partition. A partition is one ordered log within a topic. A *consumer group* is a set of cooperating consumers that share work and track progress for each partition. Committing an offset tells Kafka where that group should resume; it does not tell PostgreSQL what happened to account `41`.

The consumer therefore needs an identity for the **logical event**, not just the Kafka record. In this lesson, `eventId` is a UUID assigned by the producer when it creates `OrderPaid`. If publication is retried and the event appears at two different offsets, both records must carry the same `eventId`. Generating a UUID in the consumer on each delivery would make every copy look new.

```json
{
  "eventId": "bbf7039a-9cfe-4fa4-b0e9-4c53b9279946",
  "orderId": 72,
  "accountId": 41,
  "points": 120
}
```

The receipt key also includes a *consumer name*: a stable label for a particular business effect. `rewards-credit` and `sales-reporting` may both process the same event, and one must not suppress the other. Use a name that survives ordinary deployments. Renaming `rewards-credit` to `rewards-credit-v2` while keeping the same balance table would make old receipts invisible to the new code. A Kafka group ID controls delivery; a receipt’s consumer name controls which effect has already happened.

```mermaid
flowchart LR
    P["OrderPaid with event ID E"]
    A["Kafka record at offset 18"]
    B["Kafka record at offset 24"]
    K["One receipt key: rewards-credit and E"]
    R["One rewards credit"]
    P --> A
    P --> B
    A --> K
    B --> K
    K --> R
```
1. `OrderPaid with event ID E` is the producer’s logical event. Its identity does not change when publication is retried.
2. `Kafka record at offset 18` is the first publication. `Kafka record at offset 24` is a second publication in the same partition. They have different positions but contain the same event ID.
3. Both records map to `One receipt key: rewards-credit and E`. The key uses the effect name and the event ID, not the offset.
4. The first transaction that commits that receipt also commits `One rewards credit`. The other delivery cannot commit a second receipt for that key.

An event ID only detects repeats of that identity. If the producer emits two distinct events for order `72`, each with its own UUID, the consumer sees two events. If the business rule is “one award per order,” enforce that rule too, for example with a unique order ID in an award ledger. Such a ledger records each credit as a separate row. If its unique key captures the real invariant, the ledger row can itself be the receipt; you may not need a separate table.

**Key points**
- An offset identifies a Kafka record; an event ID identifies a logical event.
- Scope receipts to a stable business effect, not a process or deployment.
- Event deduplication does not replace a business rule such as one award per order.

## Put the Receipt and Credit in One Transaction

A tempting first version asks whether the receipt exists, then credits the account and records the receipt. Here is the decision in SQL; the named values in this example are fixed so you can read it without application code.

```sql
BEGIN;

SELECT EXISTS (
    SELECT 1
    FROM consumer_receipt
    WHERE consumer_name = 'rewards-credit'
      AND event_id = 'bbf7039a-9cfe-4fa4-b0e9-4c53b9279946'
); -- Wrong gate: two transactions can both observe no receipt.

UPDATE rewards_account
SET points = points + 120
WHERE account_id = 41;

INSERT INTO consumer_receipt (consumer_name, event_id)
VALUES ('rewards-credit', 'bbf7039a-9cfe-4fa4-b0e9-4c53b9279946')
ON CONFLICT (consumer_name, event_id) DO NOTHING; -- Too late: the credit ran.

COMMIT;
```

Assume the application skips the last two statements if the query returns `true`. Two transactions can still both see `false` before either commits. The updates to account `41` are serialized by PostgreSQL, but that just means the two transactions add 120 points in turn. The second receipt insert does nothing, and if the application commits anyway, both credits persist. The mistake is not a missing transaction; it is letting a read authorize the write.

Make the insert decide whether to proceed. The schema below gives the receipt table a composite primary key: the combination of `consumer_name` and `event_id` must be unique. The database enforces that rule for every service instance. Apply this as a database migration before starting the consumer. The example assumes account `41` already exists; creating rewards accounts belongs to a separate flow.

```sql
CREATE TABLE rewards_account (
    account_id bigint PRIMARY KEY,
    points bigint NOT NULL DEFAULT 0
);

CREATE TABLE consumer_receipt (
    consumer_name text NOT NULL,
    event_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (consumer_name, event_id)
);
```

Use `spring-boot-starter-jdbc`, `spring-boot-starter-kafka`, `spring-boot-starter-jackson`, and the PostgreSQL JDBC driver `org.postgresql:postgresql`. The Java types below live in the same package as the application’s entry point or a package it scans. The event type represents the contract above and rejects values that would make this credit meaningless.

```java
package com.example.rewards;

import java.util.Objects;
import java.util.UUID;

public record OrderPaid(UUID eventId, long orderId, long accountId, long points) {

    public OrderPaid {
        Objects.requireNonNull(eventId, "eventId");
        if (orderId <= 0 || accountId <= 0 || points <= 0) {
            throw new IllegalArgumentException(
                    "orderId, accountId, and points must be positive");
        }
    }
}
```

`JdbcTemplate` runs SQL and reports the number of affected rows. The receipt insert returns `1` for a new claim and `0` for a conflict on the specified key. Check the result before doing any business work. The account update adds points in the database rather than reading the balance into Java and writing back a computed total. That matters when two *different* events credit the same account concurrently.

```java
package com.example.rewards;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RewardsCreditService {

    private static final String CONSUMER_NAME = "rewards-credit";

    private final JdbcTemplate jdbc;

    public RewardsCreditService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void credit(OrderPaid event) {
        int claimed = jdbc.update("""
                INSERT INTO consumer_receipt (consumer_name, event_id)
                VALUES (?, ?)
                ON CONFLICT (consumer_name, event_id) DO NOTHING
                """, CONSUMER_NAME, event.eventId());

        if (claimed == 0) { // The insert, not a prior read, decides who proceeds.
            return;
        }

        int credited = jdbc.update("""
                UPDATE rewards_account
                SET points = points + ?
                WHERE account_id = ?
                """, event.points(), event.accountId());

        if (credited != 1) {
            throw new IllegalStateException(
                    "Rewards account not found: " + event.accountId());
        }
    }
}
```

The listener is a separate bean so its call to `credit` goes through Spring’s transaction proxy, a wrapper that starts and ends the transaction around the service method. It receives a Kafka string value and uses Jackson to decode it. It does not catch a decoding or database failure and then return normally. A failed listener invocation must reach the container’s error handling, which decides whether to retry or recover the record.

```java
package com.example.rewards;

import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

@Component
public class RewardsListener {

    private final JsonMapper json;
    private final RewardsCreditService rewards;

    public RewardsListener(JsonMapper json, RewardsCreditService rewards) {
        this.json = json;
        this.rewards = rewards;
    }

    @KafkaListener(topics = "${rewards.order-paid-topic}")
    public void onOrderPaid(String payload) {
        rewards.credit(json.readValue(payload, OrderPaid.class));
    }
}
```

For this example, use a single JDBC data source, Boot’s auto-configured JDBC transaction manager, and a nontransactional Kafka listener container. Set `RECORD` acknowledgment mode so the container commits progress after processing each successful record rather than waiting for the whole poll batch. Disable Kafka’s automatic offset commits. This arranges the order of the PostgreSQL and Kafka writes; it does not make them a single transaction.

```yaml
spring:
  datasource:
    url: "${REWARDS_DB_URL:jdbc:postgresql://localhost:5432/rewards}"
    username: "${REWARDS_DB_USER:rewards}"
    password: "${REWARDS_DB_PASSWORD}"
  kafka:
    bootstrap-servers: "${KAFKA_BOOTSTRAP_SERVERS:localhost:9092}"
    consumer:
      group-id: rewards-credit
      enable-auto-commit: false
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.apache.kafka.common.serialization.StringDeserializer
    listener:
      ack-mode: record

rewards:
  order-paid-topic: orders.paid
```

```mermaid
flowchart TD
    L["RewardsListener decodes OrderPaid"]
    I["Insert receipt"]
    D["Receipt inserted?"]
    U["Update rewards account"]
    C["Commit database transaction"]
    F["Roll back on failed update"]
    O["Container may commit offset"]
    L --> I
    I --> D
    D -->|No| C
    D -->|Yes| U
    U -->|One row| C
    U -->|Missing account or SQL error| F
    C --> O
```
1. `RewardsListener decodes OrderPaid` before calling the transactional service. A decode failure stops before any receipt is attempted.
2. `Insert receipt` runs inside the database transaction. `Receipt inserted?` checks the affected-row count.
3. `No` means the key already exists, so control goes straight to `Commit database transaction` with no credit.
4. `Yes` runs `Update rewards account`. `One row` leads to `Commit database transaction`, making the receipt and credit durable together.
5. `Missing account or SQL error` leads to `Roll back on failed update`. The receipt is not left behind, and the listener reports failure to the container.
6. After `Commit database transaction` succeeds and the listener returns, `Container may commit offset`. If that commit fails, the receipt still protects the balance on redelivery.

**Key points**
- Insert the receipt first and branch on the insert’s result.
- Use one database transaction for the receipt and every local effect it protects.
- Let the listener return successfully only after the database transaction succeeds.

## Under the Hood

At startup, Boot configures the data source, `JdbcTemplate`, the Kafka consumer factory, and the listener container factory used by this example. Spring’s transaction infrastructure wraps `RewardsCreditService` in a proxy. Separately, `KafkaListenerAnnotationBeanPostProcessor` finds `@KafkaListener` and registers a listener endpoint. The factory creates a `ConcurrentMessageListenerContainer`, which manages one or more `KafkaMessageListenerContainer` instances. Each child runs a consumer loop on its own thread. Creating the bean and registering the endpoint do not claim any events; each receipt is written at run time.

A child container calls `KafkaConsumer.poll` to get records. For this synchronous listener, the consumer thread also runs the listener and waits for JDBC. Spring Kafka’s `RecordMessagingMessageListenerAdapter` invokes `onOrderPaid` with the string value. Jackson builds the `OrderPaid` record and runs its constructor. The listener then calls the proxied `RewardsCreditService.credit` method; calling an annotated method directly on `this` inside the service would not take that path.

```mermaid
sequenceDiagram
    participant K as Kafka
    participant C as Container
    participant L as Listener
    participant T as Credit transaction
    participant P as PostgreSQL
    C->>K: Poll
    K-->>C: Record at offset 18
    C->>L: Invoke onOrderPaid
    L->>T: Call credit through proxy
    T->>P: Insert receipt
    P-->>T: Inserted one row
    T->>P: Add 120 points
    P-->>T: Updated one row
    T->>P: Commit
    P-->>T: Commit succeeded
    T-->>L: Return
    L-->>C: Listener succeeded
    C->>K: Commit next offset 19
```
1. `Container` polls `Kafka`. `Kafka` supplies `Record at offset 18`; fetching it does not commit progress for that record.
2. `Container` invokes `onOrderPaid` on `Listener`. `Listener` decodes the payload and calls `Credit transaction` through the service proxy.
3. `Credit transaction` asks `PostgreSQL` to insert the receipt. `Inserted one row` gives this transaction permission to credit the account.
4. `Credit transaction` asks `PostgreSQL` to add 120 points. `Updated one row` confirms that the account exists and the credit ran.
5. `Credit transaction` requests `Commit`. `PostgreSQL` confirms `Commit succeeded`, at which point the receipt and account change are durable together.
6. `Credit transaction` returns to `Listener`, and `Listener` reports success by returning to `Container`. Only then does `Container` ask `Kafka` to commit the next offset, `19`, for that partition.

At the service proxy, Spring’s `TransactionInterceptor` uses the configured transaction manager to establish the transaction. With Boot’s JDBC setup, `JdbcTransactionManager`, a subclass of `DataSourceTransactionManager`, manages the JDBC connection. Spring binds a connection holder to the listener thread for that data source. `JdbcTemplate` obtains the connection through `DataSourceUtils`, so both SQL statements use the same transaction rather than two independent auto-committed writes. The interceptor requests commit when the target method returns normally. If the update throws a runtime exception, the interceptor rolls back instead. The connection is then unbound and released.

PostgreSQL backs the composite primary key with a unique index, a lookup structure that prevents two committed rows from having the same key. With the default `READ COMMITTED` isolation, an insert with `ON CONFLICT DO NOTHING` can wait on another transaction attempting to insert the same key. If that transaction commits, the waiting insert reports zero rows, even if the winning row was not visible in the waiting statement’s original read snapshot. If the other transaction rolls back, the waiting insert can proceed. That is why the affected-row count is a better gate than asking whether a receipt is currently visible.

A commit failure is not always proof of rollback. If a connection drops while PostgreSQL is responding to a commit, the service may not know whether the database committed. Treat the invocation as failed rather than declaring success. If the receipt and credit did commit, redelivery finds the receipt; if they did not, redelivery can apply the credit. The same reasoning covers a crash between the two successful commits in the diagram: PostgreSQL has the effect, but Kafka may not have the group’s new position.

### See It Yourself

Set a breakpoint on the first line of `onOrderPaid` and another on the `UPDATE` call in `credit`. In a disposable environment, publish the same JSON payload twice. The listener breakpoint can fire twice; the update breakpoint should fire once. For the crash window, use a fresh event ID and stop the process at the listener’s closing brace after `credit` returns but before the listener returns to the container. Restart with the same group. Use a test partition where that group already has a committed offset at or before the test record, or set `spring.kafka.consumer.auto-offset-reset` to `earliest` for a test group with no committed offset on that partition. Keep the pause short, or use an isolated group so a debugger pause does not bring unrelated consumer rebalances into the experiment.

You can also watch JDBC transaction boundaries by adding these logging levels locally. Avoid enabling verbose transaction logs across a busy fleet just to investigate one event.

```yaml
logging:
  level:
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

For an account initialized at zero, after the two successful deliveries the first query should show one receipt and the second should show 120 points. Check both facts: one receipt by itself does not prove the credit happened only once.

```sql
SELECT count(*) AS receipts
FROM consumer_receipt
WHERE consumer_name = 'rewards-credit'
  AND event_id = 'bbf7039a-9cfe-4fa4-b0e9-4c53b9279946';

SELECT points
FROM rewards_account
WHERE account_id = 41;
```

**Key points**
- The synchronous listener runs on the Kafka consumer thread; the JDBC transaction is bound to that thread.
- PostgreSQL’s unique index arbitrates competing inserts, including claims that have not committed yet.
- The database commit and the Kafka offset commit are separate; redelivery bridges the gap.

## Design for Failure and Load

A replay is an intentional reread of old records. Redelivery after a crash and replay after an operator resets offsets look the same to the receipt check. Decide how far back either can reach before deleting receipts. Kafka topic retention is only one input: records may also come back from a dead-letter topic, which stores failed records for later handling, or from a restored archive. If you delete a receipt and later process its event again, the consumer treats it as new.

```mermaid
flowchart TD
    R["Record reaches consumer"]
    V["Can decode and validate?"]
    T["Run receipt and credit transaction"]
    S["Transaction succeeded?"]
    A["Commit offset on success"]
    B["Retry within a limit"]
    Q["Recover or stop for investigation"]
    R --> V
    V -->|Yes| T
    V -->|No| Q
    T --> S
    S -->|Yes| A
    S -->|Transient failure| B
    B -->|Attempts remain| T
    B -->|Limit reached| Q
    S -->|Permanent failure| Q
```
1. `Record reaches consumer`, which asks `Can decode and validate?` before opening a database transaction.
2. `Yes` leads to `Run receipt and credit transaction`. `No` goes to `Recover or stop for investigation`: replaying the same malformed bytes does not repair them.
3. `Transaction succeeded?` includes both a new credit and an already-recorded event. `Yes` leads to `Commit offset on success`.
4. `Transient failure`, such as a brief connection outage, leads to `Retry within a limit`. `Attempts remain` starts a fresh transaction; do not keep the failed transaction open during the wait.
5. `Limit reached` or `Permanent failure` goes to `Recover or stop for investigation`. A recovery path may move the record to a dead-letter topic; a stop keeps the failure visible without silently treating it as a successful credit.

The diagram describes a policy to choose, not an error handler configured by the sample YAML. Before deploying, make that policy explicit. For example, decide whether an account that has not been created yet indicates a temporary ordering problem or an invalid account reference. Throwing from the listener passes control to the container; it is not a guarantee that the offset will remain uncommitted forever. A handler can recover a failed record and allow progress to advance. If recovery relies on publishing the failed record elsewhere, verify that publication succeeds before treating the record as recovered, and preserve its original event ID for any later replay.

Under load, each new event requires a receipt index write, an account update, and a database commit. Duplicate deliveries skip the account update but still make a database round trip. Two different events for account `41` can contend on its account row, and duplicate claims can wait on the same receipt key. Raising listener concurrency can make both problems worse if PostgreSQL or the connection pool is already busy. Because processing runs on the consumer thread, long waits also delay polling. If the interval between polls exceeds `max.poll.interval.ms`, the group can reassign its partitions, creating more redeliveries while the database is already under pressure.

Measure time in the database transaction separately from consumer lag, the gap between Kafka’s log position and the group’s progress. Watch duplicate counts, database lock waits, and the age of records awaiting recovery. Use a bounded label such as `rewards-credit` for metrics, not an event ID per time series. Put event IDs in logs where you can investigate a particular award without creating a metric series for every purchase.

Before adding receipt cleanup or tuning concurrency, inspect where entries accumulate. This query reports daily receipt volume for the last seven days. It does not tell you when a row is safe to delete; that decision depends on the longest replay window you support.

```sql
SELECT date_trunc('day', recorded_at, 'UTC') AS utc_day,
       count(*) AS receipts
FROM consumer_receipt
WHERE consumer_name = 'rewards-credit'
  AND recorded_at >= CURRENT_TIMESTAMP - INTERVAL '7 days'
GROUP BY 1
ORDER BY 1;
```

**Key points**
- Keep receipts at least as long as events can return through any supported replay path.
- Retry temporary failures within a limit; make permanent failures visible.
- Diagnose database waits and poll delays before increasing consumer concurrency.

## What an Idempotent Consumer Is NOT

```mermaid
flowchart LR
    D["Duplicate deliveries"]
    I["Idempotent database effect"]
    E["External payment or email"]
    O["Event ordering"]
    D -->|Handled for this effect| I
    I -.->|Needs its own protection| E
    I -.->|Does not establish order| O
```
1. `Duplicate deliveries` are handled for `Idempotent database effect`: multiple copies can arrive, but the credit and its receipt share one commit.
2. `External payment or email` needs its own protection. The dashed connection marks a boundary the PostgreSQL transaction cannot cross.
3. `Event ordering` is not established by the receipt. The other dashed connection shows that recognizing a repeated ID does not reveal which distinct event should run first.

### Not Exactly-Once Delivery

The listener can be invoked many times. What happens once in this example is the committed credit for a given receipt key, while that receipt is retained. Kafka transactions can coordinate writes to Kafka with consumer offsets in a consume-and-produce flow; enabling them does not pull a separate PostgreSQL commit into that transaction. Replacing the receipt with a Kafka setting would leave the database effect exposed to redelivery.

### Not a Transaction for External Calls

Suppose you add an email API call after updating the balance but before the database commit. The email can succeed and the database can roll back; on retry, another email can go out. Moving the call after commit creates the inverse gap: a crash may leave no email sent, and the existing receipt may cause the next delivery to skip the call.

If the email is required, write a pending notification row in the same transaction as the credit. A separate sender can retry from that row. This is the *outbox* idea: store the intent locally before delivering it elsewhere. The sender still needs the receiving system to honor a stable request key if duplicates matter, because it too can crash after sending and before recording success.

### Not an Ordering Rule

Adding points for two distinct paid orders gives the same final balance regardless of which order arrives first. Setting a balance from a snapshot is different: a stale snapshot can overwrite a newer one even when both event IDs are new. If snapshots carry a strictly increasing account version, make that version part of the update condition. The following SQL is an alternative for a snapshot projection, a table that stores the latest reported state; it is not a replacement for adding credits.

```sql
CREATE TABLE rewards_snapshot (
    account_id bigint PRIMARY KEY,
    points bigint NOT NULL,
    last_event_version bigint NOT NULL
);

INSERT INTO rewards_snapshot (account_id, points, last_event_version)
VALUES (41, 240, 9)
ON CONFLICT (account_id) DO UPDATE
SET points = EXCLUDED.points,
    last_event_version = EXCLUDED.last_event_version
WHERE rewards_snapshot.last_event_version < EXCLUDED.last_event_version;
-- A snapshot at version 8 cannot overwrite a stored version 9.
```

The version check works because version `9` is a complete replacement for version `8`. Do not apply the same rule to credits that are differences rather than snapshots. Skipping a late version `8` credit after applying version `9` could drop points the customer earned.

**Key points**
- The guarantee is about committed effects, not the number of deliveries.
- External calls need a durable handoff and their own duplicate protection.
- Use an ordering rule only when it matches how the business effect combines events.

## Putting It All Together

Start with the business invariant: an `OrderPaid` event may arrive many times, but `rewards-credit` should add its points once. Keep its ID stable from publication through recovery. Let the database claim the key, make the award, and commit both together. Record Kafka progress afterward. This design deliberately chooses the failure mode it can repair: another delivery rather than an unrecorded award.

```mermaid
flowchart TD
    E["Event arrives"]
    K["Attempt receipt insert"]
    N["Skip credit"]
    U["Update rewards account"]
    C["Credit and receipt commit together"]
    F["Transaction rolls back"]
    E --> K
    K -->|Zero rows| N
    K -->|One row| U
    K -->|Insert fails| F
    U -->|Update and commit succeed| C
    U -->|Transaction rolls back| F
    C -->|Record returns| E
    F -->|Record returns| E
```
1. On every delivery, attempt to insert the receipt using the same `rewards-credit` key for that event.
2. Zero inserted rows means skip the credit. One inserted row means attempt the account update. A successful commit makes both changes durable together.
3. A rollback leaves neither change from that attempt. If the record returns, repeat the insert: the next attempt can credit the account only if it claims the key.

Verify more than the happy path. Run the SQL against PostgreSQL, not a substitute database, so you exercise its actual conflict behavior. Send the same event ID twice at different offsets. Simulate a database failure after the receipt insert, then make the update succeed on another attempt. Finally, try two concurrent service calls with the same event ID and separate transactions; a serial listener test cannot show what happens when two transactions compete for one receipt. Check both the receipt count and the account balance in each test.

For the rewards service, the receipt table is useful because the balance row alone cannot tell you which events contributed to it. If you already keep an immutable award ledger with a unique business key, prefer using that row as the receipt rather than writing two records that prove the same thing. Either way, draw the transaction boundary around the evidence and the effect. If they can commit separately, a crash can still make your consumer choose between losing work and repeating it.

**Key points**
- Test duplicate publication, rollback, and competing claims against PostgreSQL.
- Prefer an existing business record as the receipt when it already enforces the right identity.
- Commit proof and effect together; advance Kafka progress afterward.
