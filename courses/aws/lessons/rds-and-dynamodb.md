# RDS and DynamoDB

At 9 a.m., two checkout requests try to reserve the last red mug. The Java service reads `available = 1` in both requests. Both write `available = 0`, and both tell a customer the mug is theirs. The stock count looks right. The two reservation records tell a different story.

Later that morning, a carrier sends a delivery update for shipment `ship-123`. Customers refresh the tracking page, and those reads compete with checkout for connections to the same database. Each tracking request already knows the shipment ID. It needs one record, not a search across orders.

The team fixes checkout in Amazon Relational Database Service (RDS) for PostgreSQL. It makes the stock change and the reservation one transaction: either both changes commit, or neither does. PostgreSQL, not a check in Java, decides which request gets the last mug.

The team gives carrier tracking its own Amazon DynamoDB table. A lookup names one shipment, and a carrier update replaces the stored status only if it is newer. Tracking can now handle a rush of reads without borrowing PostgreSQL connections.

**Amazon RDS runs managed relational databases such as PostgreSQL for SQL queries and related records, while Amazon DynamoDB is a managed key-value and document database that serves items through keys you design around your application's requests.**

## Start With the Access Pattern

An *access pattern* describes what a request knows when it arrives, what it must read or change, and what must still be true when it finishes. Write that description before choosing a database. “We store orders” tells you little. “Reserve one unit of a known SKU without selling the same unit twice” tells you where the work is.

```mermaid
flowchart LR
    C["Checkout command"] --> R["RDS for PostgreSQL"]
    E["Carrier update"] --> D["DynamoDB status table"]
    T["Tracking lookup"] --> D
```
1. **Checkout command** sends a reservation ID and a SKU, the code for a stock item, to **RDS for PostgreSQL**. PostgreSQL commits the reservation and stock decrement together so checkout cannot record one without the other.
2. **Carrier update** sends a shipment ID, a status, and a revision to the **DynamoDB status table**. The revision is a number that increases for each update to that shipment, so delayed updates cannot undo newer ones.
3. **Tracking lookup** sends the shipment ID to the **DynamoDB status table**. The ID is the table's *partition key*: here it is the entire primary key and uniquely identifies one item, DynamoDB's name for a record.

There are two different correctness rules. Checkout enforces an *invariant*, a condition that must remain true across concurrent requests: each successful new reservation consumes one available unit. Tracking enforces an ordering rule within one item: once revision `42` is stored, revision `41` cannot replace it. Neither rule requires checking the other database. In this design, the carrier feed owns the tracking status; checkout does not write a copy.

RDS manages database infrastructure, but your application still chooses indexes, transaction boundaries, and how many connections to open. DynamoDB removes the application-facing database connection limit, not all limits. Your application still chooses which keys to access, how much data to read, and how much traffic can land on one key.

Do not split a working system just because one endpoint looks like a key lookup. A PostgreSQL primary-key lookup is often the simplest solution. A separate table in DynamoDB is worth considering when the data has clear ownership, requests can name their keys, and the workload needs to scale independently enough to justify a second system.

**Key points**
- Describe the inputs, reads, writes, and correctness rule for each request.
- Keep related changes in one transaction when they must succeed together.
- Give DynamoDB a key that callers actually know at request time.

## Build Both Paths in Java

Use Spring JDBC for checkout so the SQL that enforces the invariant stays visible. Use the synchronous AWS SDK for Java v2 client for tracking. These classes are application components, not HTTP endpoints; call them from a separate Spring-managed handler or job.

In `pom.xml`, set `AWS_SDK_VERSION` in the build environment to an exact, approved SDK v2 release. The SDK's *bill of materials*, or BOM, keeps its modules on the same version. Spring Boot manages the versions of Spring JDBC, the connection pool, and the PostgreSQL driver.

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
    <artifactId>fulfillment</artifactId>
    <version>0.1.0</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>software.amazon.awssdk</groupId>
                <artifactId>bom</artifactId>
                <version>${env.AWS_SDK_VERSION}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
        <dependency>
            <groupId>software.amazon.awssdk</groupId>
            <artifactId>dynamodb</artifactId>
        </dependency>
        <dependency>
            <groupId>software.amazon.awssdk</groupId>
            <artifactId>apache-client</artifactId>
        </dependency>
    </dependencies>
</project>
```

In `src/main/resources/application.yml`, configure the two destinations separately. The JDBC URL should use the actual RDS endpoint and `sslmode=verify-full`, which makes the PostgreSQL driver verify the server certificate and hostname against the configured trust material. Supply the database credentials at deployment, not in source control. For DynamoDB, the SDK can get temporary AWS credentials from the application's workload role, an AWS identity assigned to the running application.

```yaml
spring:
  datasource:
    url: ${RDS_JDBC_URL}
    username: ${RDS_USERNAME}
    password: ${RDS_PASSWORD}
    hikari:
      maximum-pool-size: 8
      minimum-idle: 2
      connection-timeout: 1000

app:
  shipments:
    region: ${AWS_REGION}
    table: ${SHIPMENTS_TABLE}
```

The connection pool reuses open JDBC connections and limits how many the application can hold. Its `connection-timeout` is how long a caller waits to borrow a connection, in milliseconds. It does not stop slow SQL. The DynamoDB client has its own HTTP connection pool and separate deadlines. The values here are examples, not sizing recommendations.

```java
package com.example.fulfillment;

import java.time.Duration;
import javax.sql.DataSource;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;

@SpringBootApplication
@EnableTransactionManagement(proxyTargetClass = true)
public class FulfillmentApplication {

    public static void main(String[] args) {
        SpringApplication.run(FulfillmentApplication.class, args);
    }

    @Bean
    JdbcTransactionManager transactionManager(DataSource dataSource) {
        return new JdbcTransactionManager(dataSource);
    }

    @Bean(destroyMethod = "close")
    DynamoDbClient dynamoDbClient(@Value("${app.shipments.region}") String region) {
        return DynamoDbClient.builder()
                .region(Region.of(region))
                .overrideConfiguration(settings -> settings
                        .apiCallAttemptTimeout(Duration.ofSeconds(1))
                        .apiCallTimeout(Duration.ofMillis(2500)))
                .build();
    }
}
```

### Reserve Stock in PostgreSQL

Put the following in `schema.sql` and apply it as a migration before running checkout. A primary key prevents duplicate identifiers. The foreign key requires a reservation to reference a registered SKU, and the check constraint prevents negative stock. Neither constraint alone ensures that every new reservation consumes a unit.

```sql
CREATE TABLE stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

CREATE TABLE reservation (
    reservation_id uuid PRIMARY KEY,
    sku text NOT NULL REFERENCES stock (sku)
);

INSERT INTO stock (sku, available) VALUES ('MUG-RED', 1);
```

The wrong approach is to read stock, compute the new count in Java, and send that count back unconditionally. In this reproduction, two transactions use different reservation IDs. If both reads see `1` before either update, both can commit. The second writer may wait for the first, but its assignment to `0` is still valid SQL.

```sql
BEGIN;
SELECT available FROM stock WHERE sku = 'MUG-RED';
UPDATE stock SET available = 0 WHERE sku = 'MUG-RED'; -- Uses the earlier read.
INSERT INTO reservation (reservation_id, sku)
VALUES ('1dc8e660-f87d-4f88-ab19-b33e994f7fb2', 'MUG-RED');
COMMIT;
```

Instead, let a request claim its reservation ID first, then let PostgreSQL check and decrement stock in one statement. The stable ID makes a successful request *idempotent*: repeating it with the same ID and SKU does not consume another unit.

```mermaid
flowchart TD
    A["Reserve one unit"] --> B["Claim reservation ID"]
    B -->|"Existing ID"| C["Check stored SKU"]
    B -->|"New ID"| D["Decrement if positive"]
    C -->|"Same SKU"| E["Commit"]
    C -->|"Different SKU"| F["Roll back"]
    D -->|"One row changed"| E
    D -->|"No row changed"| F
```
1. **Reserve one unit** opens a transaction and tries to **Claim reservation ID**. The unique primary key lets only one request create that ID.
2. For an **Existing ID**, **Check stored SKU** distinguishes a retry from an ID reused for different input. **Same SKU** reaches **Commit** without consuming stock. **Different SKU** reaches **Roll back** and reports a conflict to the caller.
3. For a **New ID**, **Decrement if positive** checks the current stock in PostgreSQL. **One row changed** reaches **Commit**, making both changes durable. **No row changed** reaches **Roll back**, removing the new reservation as well.

```java
package com.example.fulfillment;

import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReservationService {

    private final JdbcTemplate jdbc;

    public ReservationService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public Result reserve(UUID reservationId, String sku) {
        int inserted = jdbc.update("""
                INSERT INTO reservation (reservation_id, sku)
                VALUES (?, ?)
                ON CONFLICT (reservation_id) DO NOTHING
                """, reservationId, sku);

        if (inserted == 0) {
            String storedSku = jdbc.queryForObject("""
                    SELECT sku FROM reservation WHERE reservation_id = ?
                    """, String.class, reservationId);
            if (!sku.equals(storedSku)) {
                throw new IllegalArgumentException("Reservation ID belongs to another SKU");
            }
            return Result.ALREADY_RESERVED;
        }

        // PostgreSQL checks availability and decrements in the same statement.
        int changed = jdbc.update("""
                UPDATE stock
                SET available = available - 1
                WHERE sku = ? AND available > 0
                """, sku);

        if (changed == 0) {
            throw new SoldOutException(sku);
        }
        return Result.RESERVED;
    }

    public enum Result {
        RESERVED, ALREADY_RESERVED
    }

    public static final class SoldOutException extends RuntimeException {
        public SoldOutException(String sku) {
            super("No stock available for " + sku);
        }
    }
}
```

This method takes a registered SKU and starts the checkout transaction when called from a bean with no active transaction. For a new reservation ID, an unknown SKU fails the foreign-key check rather than producing a sold-out result. For an existing ID, the service rejects a mismatched SKU when it compares it with the stored SKU. Keep successful reservation records for as long as callers can retry. A sold-out attempt rolls back its ID, so a later attempt with that ID can succeed after restocking. If the product requires rejected results to be replayed too, that is a different contract.

### Read and Update Shipment Status in DynamoDB

Create a table with `shipmentId` as a string partition key and no sort key. A *sort key* is the optional second part of a DynamoDB primary key, useful when several items must share a partition-key value. This table needs exactly one item per shipment. The other attributes are `status`, a string, and `revision`, a number.

```java
package com.example.fulfillment;

import java.util.Map;
import java.util.Optional;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.ConditionalCheckFailedException;
import software.amazon.awssdk.services.dynamodb.model.ReturnConsumedCapacity;

@Service
public class ShipmentStatusStore {

    private final DynamoDbClient client;
    private final String table;

    public ShipmentStatusStore(
            DynamoDbClient client,
            @Value("${app.shipments.table}") String table) {
        this.client = client;
        this.table = table;
    }

    public Optional<Snapshot> find(String shipmentId, boolean strongRead) {
        var response = client.getItem(request -> request
                .tableName(table)
                .key(Map.of("shipmentId", text(shipmentId))) // Supply the entire key.
                .consistentRead(strongRead)
                .returnConsumedCapacity(ReturnConsumedCapacity.TOTAL));

        Map<String, AttributeValue> item = response.item();
        if (item.isEmpty()) {
            return Optional.empty();
        }
        return Optional.of(new Snapshot(
                item.get("shipmentId").s(),
                item.get("status").s(),
                Long.parseLong(item.get("revision").n())));
    }

    public boolean putIfNewer(Snapshot snapshot) {
        AttributeValue incoming = AttributeValue.builder()
                .n(Long.toString(snapshot.revision()))
                .build();
        try {
            client.putItem(request -> request
                    .tableName(table)
                    .item(Map.of(
                            "shipmentId", text(snapshot.shipmentId()),
                            "status", text(snapshot.status()),
                            "revision", incoming))
                    .conditionExpression("attribute_not_exists(#id) OR #rev < :incoming")
                    .expressionAttributeNames(Map.of("#id", "shipmentId", "#rev", "revision"))
                    .expressionAttributeValues(Map.of(":incoming", incoming)));
            return true;
        } catch (ConditionalCheckFailedException rejected) {
            return false;
        }
    }

    private static AttributeValue text(String value) {
        return AttributeValue.builder().s(value).build();
    }

    public record Snapshot(String shipmentId, String status, long revision) {
    }
}
```

The carrier must supply a revision that increases per shipment and never changes meaning. `PutItem` replaces the entire item, which is appropriate because each carrier update here is a complete snapshot. A `false` result says the condition failed: an equal or newer revision is already present. It does not say which delivery first stored that revision. Let transport and permission failures propagate instead of treating them as stale updates.

**Key points**
- A transaction does not fix a stale read followed by an unconditional write.
- A stable reservation ID protects stock when checkout retries a committed request.
- Use `GetItem` for a full key and a conditional write to enforce update order.

## Under the Hood

### Checkout: From the Spring Proxy to the Commit

At startup, Boot supplies the JDBC `DataSource` and `JdbcTemplate`. The configured `JdbcTransactionManager` uses that same data source. `@EnableTransactionManagement` installs transaction advice, code that runs around selected method calls. Spring exposes `ReservationService` through a class-based *proxy*, a generated subclass that intercepts calls to the annotated method. Keep the method non-final and call it through the Spring-managed bean. Calling it from another method on the same object bypasses the proxy.

```mermaid
sequenceDiagram
    participant Caller
    participant Tx as Spring Tx
    participant Service as Reservation service
    participant Pool as Hikari pool
    participant Db as PostgreSQL
    Caller->>Tx: Reserve one unit
    Tx->>Pool: Borrow a JDBC connection
    Tx->>Service: Run reserve
    Service->>Db: Insert reservation ID
    Service->>Db: Decrement positive stock
    Service-->>Tx: Return reserved result
    Tx->>Db: Commit transaction
    Tx->>Pool: Return JDBC connection
    Tx-->>Caller: Return committed result
```
1. **Caller** enters **Spring Tx** through the proxy. `TransactionInterceptor` reads the transaction settings for `reserve` and asks the transaction manager to start a transaction.
2. **Spring Tx** borrows a connection from **Hikari pool**. The setup in `DataSourceTransactionManager`, the superclass of `JdbcTransactionManager`, configures the connection and binds a `ConnectionHolder` to the current thread using `TransactionSynchronizationManager`. The transaction has one connection; it does not use a new one for every statement.
3. **Spring Tx** calls **Reservation service** on that thread. `JdbcTemplate` gets the bound connection through `DataSourceUtils`, so both SQL calls participate in the same transaction.
4. **Reservation service** sends the insert to **PostgreSQL** through the JDBC driver. PostgreSQL checks the reservation primary-key index. If a competing transaction holds the same ID, the insert can wait for its outcome. If the competing insert commits, `ON CONFLICT DO NOTHING` inserts nothing, and the following `SELECT` at Read Committed can see that committed row.
5. **Reservation service** sends the decrement to **PostgreSQL** for a new ID. If a concurrent checkout has updated the same stock row, PostgreSQL waits as needed. After the other transaction commits, PostgreSQL rechecks `available > 0` against the updated row. If the first buyer took the last unit, the second update affects zero rows.
6. On the successful path shown, **Reservation service** returns `RESERVED` to **Spring Tx**. The result has not reached the caller yet. On the sold-out path, the unchecked exception instead tells Spring to roll back, including the insert. By default Spring rolls back on `RuntimeException` and `Error`, not on checked exceptions.
7. **Spring Tx** calls JDBC `commit`, sending the transaction commit to **PostgreSQL**. The database decides the outcome; constructing `RESERVED` in Java does not commit anything.
8. **Spring Tx** unbinds the connection and returns it to **Hikari pool**. Closing this pooled JDBC handle normally releases it for reuse rather than closing the physical database connection.
9. **Spring Tx** returns the committed result to **Caller** only after commit and cleanup. If the connection drops before the commit response arrives, a caller may see an error even though the transaction committed. The reservation ID lets the next attempt resolve that uncertainty without another decrement.

### Tracking: From the SDK Request to the Item

At startup Spring builds one `DynamoDbClient`, and the SDK selects `ApacheHttpClient` from the runtime classpath. Reuse the client across requests: creating one per lookup creates new pools and prevents effective reuse of HTTP connections. The SDK's default credentials provider chain looks for credentials from sources such as environment settings and workload roles. Building the client does not prove the table exists or that the runtime identity can read it.

```mermaid
sequenceDiagram
    participant Store as Status store
    participant SDK as DynamoDB client
    participant HTTP as Apache HTTP
    participant DB as DynamoDB
    Store->>SDK: Get item by shipment ID
    SDK->>HTTP: Send signed JSON request
    HTTP->>DB: Send HTTPS request
    DB-->>HTTP: Return item or no item
    HTTP-->>SDK: Return response
    SDK-->>Store: Return GetItemResponse (item map and metadata)
```
1. **Status store** gives **DynamoDB client** the table name, key map, and read consistency setting. `GetItem` needs the full key. There is no filter to apply to unrelated items.
2. **DynamoDB client** serializes the request and signs it before handing it to **Apache HTTP**. AWS Signature Version 4 uses the resolved credentials and configured Region to sign the request so AWS can verify who sent it and what they sent.
3. **Apache HTTP** borrows or opens a connection and sends the request over HTTPS to **DynamoDB**. The Java caller waits for the synchronous SDK call, including any eligible SDK retries within the call budget.
4. **DynamoDB** evaluates authorization and uses the partition-key value to route the lookup to the partition that holds the item. A *partition* is a portion of the table's data maintained by the service. On success, the service returns the item or indicates that no item was found. An eventually consistent read can briefly return an older value or miss a recent write; a strongly consistent read on this single-Region table reflects prior successful writes.
5. **Apache HTTP** passes the response back to **DynamoDB client**. The HTTP connection can be reused; the SDK turns service errors into exceptions rather than returning an empty item for every failure.
6. **DynamoDB client** returns a `GetItemResponse` to **Status store**. The item is a map of attribute names to typed `AttributeValue` objects. The store converts it to a `Snapshot`, or returns `Optional.empty()` for a successful lookup with no item.

The write uses the same HTTP path but a different operation. The SDK sends the condition expression as part of `PutItem`; it does not fetch and compare the revision in Java. DynamoDB evaluates the condition and applies the replacement as one operation on the item. If revision `42` wins first, an in-flight request for revision `41` fails its condition even if its Java code started earlier.

### See It Yourself

Temporarily add this logging configuration in a development profile to see the transaction manager borrow, commit or roll back, and release a connection.

```yaml
logging:
  level:
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
```

In a development database, use one SQL session to begin a transaction and run a stock update without committing. Then call `reserve` for the same SKU. From a third session, inspect wait events and the IDs of blocking PostgreSQL sessions. Roll back the first session promptly and watch the checkout proceed. Set `ApplicationName=fulfillment` in the JDBC URL to identify the app sessions.

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocked_by
FROM pg_stat_activity
WHERE application_name = 'fulfillment';
```

For tracking, put a breakpoint after `getItem`. Inspect `response.item()`, `response.consumedCapacity()`, and `response.responseMetadata().requestId()`. Then write revision `42` and try revision `41`. A breakpoint on the `ConditionalCheckFailedException` handler shows the rejected write without requiring you to infer it from logs.

**Key points**
- The Spring proxy completes the transaction before the caller gets the result.
- PostgreSQL checks the stock predicate again after a competing update commits.
- DynamoDB evaluates the write condition at the service, not in the SDK.

## Plan for Failures and Load

The first symptom of overload is often more waiting, not more useful work. In checkout, the app can wait for a pool connection or the database can wait for a conflicting row update. For tracking, DynamoDB can *throttle* a request, declining to serve it because a service capacity limit has been reached. Measure where the wait happens before increasing any limits.

```mermaid
flowchart TD
    S["Rising request latency"] --> R["Check Hikari and PostgreSQL waits"]
    S --> D["Check DynamoDB throttles"]
    R -->|"Waiting for a pool connection"| P["Bound checkout concurrency"]
    R -->|"Stock row locked"| L["Shorten the transaction"]
    D -->|"One key dominates"| H["Reduce repeated reads"]
    D -->|"Traffic spread across keys"| C["Review capacity and quotas"]
```
1. **Rising request latency** leads you to **Check Hikari and PostgreSQL waits** for checkout and **Check DynamoDB throttles** for tracking.
2. **Waiting for a pool connection** shows up in Hikari's acquisition metrics. **Bound checkout concurrency** so the app does not keep admitting requests that cannot get a connection before their deadlines.
3. **Stock row locked** shows up in PostgreSQL wait and blocking information. **Shorten the transaction** so the lock protects only the necessary SQL work.
4. At **Check DynamoDB throttles**, **One key dominates** points to concentrated traffic. **Reduce repeated reads**, for example by limiting how often clients poll for the same shipment.
5. At **Check DynamoDB throttles**, **Traffic spread across keys** points you to **Review capacity and quotas**. Look at table-level limits and request volume rather than redesigning a key that is already distributing load.

### Budget Connections and Retries

Twelve application instances with an eight-connection pool can hold up to 96 PostgreSQL connections, before migration jobs, monitoring, and administrative sessions. An autoscaling event grows that budget even if database capacity does not change. A bigger pool can turn a queue in Java into more lock waits and more work for PostgreSQL. Watch pool acquisition time, active connections, transaction duration, and lock waits together. Never make a carrier HTTP call while holding the checkout transaction open.

A connection failure can leave the outcome of either write unknown. After an RDS failover, existing database sockets can break and new connections need to reach the current writer. Retry a checkout with the **same** reservation ID, not a new one. After a DynamoDB timeout, retry the **same** snapshot revision; if it is rejected as equal or older, do not invent a higher revision to force it through. The SDK may already have retried transient failures. Set an application deadline that accounts for those attempts instead of stacking several independent retry loops.

### Do Not Scan for a Known Key

A `Scan` reads items across a table or index. A filter on a scan is applied **after** those items are read; returning one shipment does not mean DynamoDB read or billed for one item. Under load, a scan per page refresh consumes capacity on behalf of customers who each asked for one record. These AWS CLI commands show the difference. Use the scan only to demonstrate the mistake on a small development table.

```bash
# Wrong: the filter removes nonmatching items after the scan reads them.
aws dynamodb scan \
  --region "$AWS_REGION" --table-name "$SHIPMENTS_TABLE" \
  --filter-expression '#id = :id' \
  --expression-attribute-names '{"#id":"shipmentId"}' \
  --expression-attribute-values '{":id":{"S":"ship-123"}}'

# Right: GetItem sends the complete key and reads one shipment.
aws dynamodb get-item \
  --region "$AWS_REGION" --table-name "$SHIPMENTS_TABLE" \
  --key '{"shipmentId":{"S":"ship-123"}}' \
  --return-consumed-capacity TOTAL
```

Even with `GetItem`, a *hot key*, one key receiving a disproportionate share of traffic, can cause throttling while aggregate traffic looks manageable. On-demand billing does not make one key unlimited. Set a reasonable polling interval before adding a cache. If you do cache, decide how long clients can see an old status. Use a strong read when a workflow must verify a just-acknowledged write; do not switch every tracking refresh to strong reads. For an item up to 4 KB, a strong read uses one read unit and an eventual read uses half a unit.

**Key points**
- Size the PostgreSQL connection budget across the whole fleet, not one process.
- Retry ambiguous writes with the original reservation ID or carrier revision.
- Check for hot keys even when aggregate DynamoDB traffic looks reasonable.

## What Choosing RDS or DynamoDB Is NOT

### Not a Read-Scaling Switch

A PostgreSQL *read replica* is a separate database instance that replays changes from the writer and can serve read queries. Replication can lag, so a replica can be a good place for a report and the wrong place to confirm an immediate checkout result. In an RDS Multi-AZ **DB instance deployment**, the standby is for failover, not for serving reads. Do not count that standby as reporting capacity.

```mermaid
flowchart LR
    C["Checkout write"] --> W["PostgreSQL writer"]
    W -->|"Asynchronous replication"| R["Read replica"]
    Q["Lag-tolerant report"] --> R
    I["Immediate confirmation read"] --> W
```
1. **Checkout write** goes to **PostgreSQL writer**, the database that commits the stock and reservation changes.
2. **PostgreSQL writer** sends changes to **Read replica** through **Asynchronous replication**. The replica can replay a change after the writer has already acknowledged it.
3. **Lag-tolerant report** reads from **Read replica** because a small delay in the data is acceptable.
4. **Immediate confirmation read** goes to **PostgreSQL writer** because it must be able to see the committed reservation.

### Not the Same Query Model in Two Products

In PostgreSQL you can ask a new question with SQL and then decide whether it needs an index. In DynamoDB, adding “find every delayed shipment for this carrier” is a new access pattern. The `shipmentId` key cannot answer it directly. A *secondary index* provides a different key for looking up the same data. It adds storage and write work, and a DynamoDB global secondary index supports only eventually consistent reads. Design an index for a required request, not as insurance against every future question.

### Not a Transaction Across Both Databases

DynamoDB supports transactions across DynamoDB items. Spring's JDBC transaction manager does not enlist the DynamoDB client. If one Java method writes to both services, one write can succeed and the other can fail. Putting `@Transactional` on the method does not change that.

If tracking later needs data derived from checkout, keep PostgreSQL as the authoritative source for checkout. One option is an *outbox*, a row describing work to publish that is committed in the same PostgreSQL transaction as the business change. A separate worker can deliver that work to DynamoDB. Delivery then has a delay and can repeat, so the DynamoDB write still needs a key and an update rule that make replay safe. The carrier-owned table in this lesson does not need that extra machinery.

**Key points**
- Separate standby failover capacity from read-replica capacity.
- A new DynamoDB access pattern may require a new index and a new consistency decision.
- A Spring JDBC transaction does not make an AWS SDK write atomic with SQL.

## Putting It All Together

For the red mug, the transaction is the center of the design. For `ship-123`, the key and the revision are the center. Keep those decisions visible in code and test the cases that can actually break them: two buyers, one lost response, and carrier events arriving out of order.

```mermaid
flowchart TD
    A["New data path"] --> B["Write the correctness rule"]
    B -->|"Related rows must agree"| R["Start with PostgreSQL"]
    B -->|"Known key and independent item"| D["Consider DynamoDB"]
    R --> V["Verify contention and retries"]
    D --> V
```
1. **New data path** starts with **Write the correctness rule**. Describe what must be true after a successful operation, even when requests run concurrently or repeat.
2. When **Related rows must agree**, **Start with PostgreSQL**. A transaction can preserve the relationship between stock and reservations without the application coordinating separate service calls.
3. When there is a **Known key and independent item**, **Consider DynamoDB**. Check that the update rule fits that item and that traffic is distributed well enough for the workload.
4. Both **Start with PostgreSQL** and **Consider DynamoDB** lead to **Verify contention and retries**. A single successful request tells you little about locks, dropped responses, stale reads, or out-of-order writes.

To set up a development environment, use an RDS for PostgreSQL database reachable from your shell. Supply `RDS_HOST`, `RDS_CA_BUNDLE` as the absolute path to a downloaded RDS CA bundle, and `RDS_MIGRATION_USER` before running the commands. The application should have its own database credentials. Use a setup identity with `dynamodb:CreateTable` and `dynamodb:DescribeTable` permissions for the development table. The application role needs `dynamodb:GetItem` and `dynamodb:PutItem` on that table.

```bash
export AWS_REGION=us-east-1
export SHIPMENTS_TABLE=shipment-status-dev
export RDS_JDBC_URL="jdbc:postgresql://${RDS_HOST}:5432/fulfillment?sslmode=verify-full&sslrootcert=${RDS_CA_BUNDLE}&ApplicationName=fulfillment"

psql "host=$RDS_HOST port=5432 dbname=fulfillment user=$RDS_MIGRATION_USER sslmode=verify-full sslrootcert=$RDS_CA_BUNDLE" \
  -v ON_ERROR_STOP=1 -f schema.sql

aws dynamodb create-table \
  --region "$AWS_REGION" --table-name "$SHIPMENTS_TABLE" \
  --attribute-definitions AttributeName=shipmentId,AttributeType=S \
  --key-schema AttributeName=shipmentId,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST

aws dynamodb wait table-exists \
  --region "$AWS_REGION" --table-name "$SHIPMENTS_TABLE"

mvn compile
```

Call `reserve` concurrently from two separate transactions with two IDs against the one seeded mug. Expect one `RESERVED` and one `SoldOutException`, then verify there is one reservation and stock is zero. Retry with the winning ID and expect `ALREADY_RESERVED` without another decrement. Reuse that ID with a different SKU and expect rejection.

For shipment status, call `putIfNewer` with revision `42` for `ship-123`, then call it with revision `41`. The second write should return `false`. Use `find("ship-123", true)` to verify revision `42`; use the strong read for this assertion so replication delay cannot muddy the test. Repeat with revision `42` to check duplicate delivery too.

**Key points**
- Prove the invariant with concurrent requests, not just happy-path tests.
- Verify each retry using the identifier the original request carried.
- Add the second database only when it serves a distinct access pattern worth operating separately.
