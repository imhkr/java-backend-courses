# Schema Migrations with Flyway and Liquibase

On Monday, the orders service stores a customer reference and a total in cents. On Tuesday, checkout starts accepting multiple currencies, so the Java code needs a `currency_code` column. The developer adds it to a local database, runs the tests, and ships. The first production request fails: PostgreSQL has no such column.

A teammate adds the column manually. The service recovers, but now the team has two questions: which databases got the change, and what happens the next time they deploy into an empty environment? Neither the Java commit nor the database can answer both questions.

The team puts the SQL in Git and adopts a migration runner: a program that applies database changes and records which ones succeeded. For the versioned Flyway migrations and ordinary Liquibase changesets shown here, a new database runs the full sequence and a previously migrated database applies only pending changes. Flyway repeatable migrations and Liquibase changesets configured to rerun are exceptions to the once-applied rule. Nobody has to remember which SQL to paste into a production console.

That solves repeatability, not release safety. During a rolling deployment, where old and new application instances serve traffic at the same time, the old code still inserts orders without a currency. The team adds a database default for those inserts, then verifies that both application versions can use the new schema.

**A schema migration is a tracked change to a database’s structure that a migration runner applies and records.**

## Put the Change in Git

A schema is the set of database objects your application depends on: tables, columns, indexes, and constraints such as `NOT NULL`. A schema migration changes those objects. Migration runners can also apply data-only changes, such as a backfill, or change structure and data together.

Flyway and Liquibase both keep a **history table** in the target database. The files in Git say what should run; the history table says what the runner has recorded. A checksum, a fingerprint computed from migration content, helps the runner detect changes to previously recorded migrations. That is why fixing an applied versioned migration or ordinary changeset usually means adding a new one, not editing the old one.

```mermaid
flowchart TD
    F["Packaged migration files from Git"] --> R["Migration runner"]
    H["Database history"] --> R
    R --> P["Pending changes"]
    P --> D["Database schema or data"]
    P --> H
```

1. **Packaged migration files from Git** give the **Migration runner** the changes it can apply.
2. **Database history** tells the **Migration runner** which changes this database has already recorded.
3. The **Migration runner** identifies **Pending changes** by comparing the two. It may stop first if validation detects an inconsistency.
4. Successful **Pending changes** can update the **Database schema or data**, or both.
5. The runner records successful **Pending changes** in **Database history**. For the versioned migrations and ordinary changesets shown here, the next run does not reapply them.

Choose one tool to own a set of tables. Flyway fits a team that wants to review PostgreSQL SQL in numbered files. Liquibase fits a team that wants a structured list of changes with explicit identities and, where useful, conditions or rollback instructions. Liquibase can run SQL too. Changing tools does not make a PostgreSQL-specific change portable, and using both on the same tables gives you two histories that cannot explain each other.

Before writing the currency change, establish the business rule for old data. In this lesson, every order that predates multi-currency checkout was charged in US dollars. That makes `USD` correct for historical rows and for orders written by the old application. If the old currency actually depends on the customer or payment record, a single default would corrupt the meaning of the totals. A migration runner cannot detect that mistake.

**Key points**
- Git records intended changes; the target database records what ran.
- Use one migration history for a set of application tables.
- Check the business rule before assigning values to existing rows.

## Build It with Either Tool

Start with one Maven project and choose **one** of the following migration setups. Both examples use Spring Boot 4.2.0’s dependency management and PostgreSQL. The web starter serves the example endpoint, and the JDBC starter gives Boot a pooled `DataSource`, the Java interface for acquiring database connections.

```mermaid
flowchart TD
    P["Orders project"] --> F["Flyway option"]
    P --> L["Liquibase option"]
    F --> S["Same orders schema"]
    L --> S
    S --> A["Orders endpoint"]
```

1. The **Orders project** takes either the **Flyway option** or the **Liquibase option**, not both.
2. The **Flyway option** runs numbered SQL files to reach the **Same orders schema**.
3. The **Liquibase option** runs identified changes in a changelog to reach the **Same orders schema**.
4. The **Orders endpoint** reads and writes that schema without depending on which tool created it.

### Flyway: Numbered SQL Files

Use this `pom.xml` for the Flyway option. `flyway-database-postgresql` supplies Flyway’s PostgreSQL support; `postgresql` supplies the JDBC driver used to connect to the server. The Boot starter integrates the runner with application startup.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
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
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-flyway</artifactId>
        </dependency>
        <dependency>
            <groupId>org.flywaydb</groupId>
            <artifactId>flyway-database-postgresql</artifactId>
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

Put the first migration in `src/main/resources/db/migration/V1__create_purchase_order.sql`. The `V` marks a versioned migration, and the double underscore separates its version from its description.

```sql
CREATE TABLE purchase_order (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_ref text NOT NULL,
    total_cents bigint NOT NULL CHECK (total_cents >= 0)
);
```

Put the next migration in `src/main/resources/db/migration/V2__add_order_currency.sql`. A database default is used when an insert omits the column, not when it explicitly supplies `NULL`.

```sql
ALTER TABLE purchase_order
    ADD COLUMN currency_code varchar(3) NOT NULL DEFAULT 'USD';
    -- The default covers both historical rows and old inserts.
```

Use `src/main/resources/application.yml` for the connection configuration. The credentials here are for a disposable local database.

```yaml
spring:
  datasource:
    url: ${ORDERS_DB_URL:jdbc:postgresql://localhost:5432/orders}
    username: ${ORDERS_DB_USER:orders}
    password: ${ORDERS_DB_PASSWORD:orders-local}
  flyway:
    enabled: true
    locations: classpath:db/migration
```

On an empty database, Flyway applies `V1` and `V2` in version order. On a database that already recorded `V1`, the runner applies `V2` without recreating the table. Boot does not need Hibernate for either operation.

### Liquibase: Identified Changes in a Changelog

For the Liquibase option, remove the Flyway starter and PostgreSQL Flyway module from `pom.xml`. Add this dependency inside the existing `<dependencies>` element. Keep the JDBC driver and the other application dependencies.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-liquibase</artifactId>
</dependency>
```

Replace the `flyway` section in `application.yml` with the following `liquibase` configuration under `spring`. Keep the `datasource` section alongside it.

```yaml
spring:
  liquibase:
    enabled: true
    change-log: classpath:db/changelog/db.changelog-master.yaml
```

A **changelog** is an ordered list of changes; a **changeset** is one identified unit in that list. Put this file at `src/main/resources/db/changelog/db.changelog-master.yaml`. Liquibase identifies each changeset using its `id`, `author`, and changelog path. The `id` is part of the identity, not a numeric sort key.

```yaml
databaseChangeLog:
  - changeSet:
      id: create-purchase-order
      author: orders-team
      changes:
        - sql:
            sql: |
              CREATE TABLE purchase_order (
                  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                  customer_ref text NOT NULL,
                  total_cents bigint NOT NULL CHECK (total_cents >= 0)
              );
  - changeSet:
      id: add-order-currency
      author: orders-team
      changes:
        - addColumn:
            tableName: purchase_order
            columns:
              - column:
                  name: currency_code
                  type: varchar(3)
                  defaultValue: USD
                  constraints:
                    nullable: false
```

The first changeset uses raw SQL so you can see exactly how PostgreSQL creates the table. The second describes the column as data, and Liquibase generates database-specific SQL from it. The finished schema provides the same contract to the Java application. Try the two tools on **separate empty databases**; an existing Flyway history does not tell Liquibase that the table already exists.

### Exercise the New Schema from Java

Put the application entry point in `src/main/java/com/example/orders/OrdersApplication.java`.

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

Put the controller in `src/main/java/com/example/orders/OrderController.java`. The first SQL statement deliberately omits the currency to model what the old application sends. The second supplies the currency explicitly. Both use parameters for values, and PostgreSQL’s `RETURNING` clause gives the controller the values actually stored.

```java
package com.example.orders;

import java.util.Objects;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {
    private final JdbcClient jdbc;

    public OrderController(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @PostMapping("/orders/legacy")
    public StoredOrder createLegacy(@RequestBody LegacyOrder request) {
        return jdbc.sql("""
                INSERT INTO purchase_order (customer_ref, total_cents)
                VALUES (:customerRef, :totalCents)
                RETURNING id, currency_code
                """)
                .param("customerRef", request.customerRef())
                .param("totalCents", request.totalCents())
                .query(OrderController::mapOrder)
                .single();
    }

    @PostMapping("/orders")
    public StoredOrder create(@RequestBody NewOrder request) {
        return jdbc.sql("""
                INSERT INTO purchase_order
                    (customer_ref, total_cents, currency_code)
                VALUES (:customerRef, :totalCents, :currencyCode)
                RETURNING id, currency_code
                """)
                .param("customerRef", request.customerRef())
                .param("totalCents", request.totalCents())
                .param("currencyCode", Objects.requireNonNull(request.currencyCode()))
                .query(OrderController::mapOrder)
                .single();
    }

    private static StoredOrder mapOrder(java.sql.ResultSet row, int rowNumber)
            throws java.sql.SQLException {
        return new StoredOrder(row.getLong("id"), row.getString("currency_code"));
    }

    public record LegacyOrder(String customerRef, long totalCents) {}
    public record NewOrder(String customerRef, long totalCents, String currencyCode) {}
    public record StoredOrder(long id, String currencyCode) {}
}
```

Start PostgreSQL, wait for it to accept connections, and then start the application. The legacy endpoint is a teaching stand-in for an old application instance, not an endpoint you need to ship.

```bash
docker run --rm --name orders-pg \
  -e POSTGRES_DB=orders \
  -e POSTGRES_USER=orders \
  -e POSTGRES_PASSWORD=orders-local \
  -p 127.0.0.1:5432:5432 -d postgres:19

until docker exec orders-pg pg_isready -h 127.0.0.1 -U orders -d orders; do
  sleep 1
done
mvn spring-boot:run
```

From another terminal, send one old-style insert and one new-style insert. The important result is the currency, not the generated identifier: the first response reports `USD`, the second `EUR`.

```bash
curl --fail-with-body -sS http://localhost:8080/orders/legacy \
  -H 'Content-Type: application/json' \
  -d '{"customerRef":"customer-42","totalCents":1299}'

curl --fail-with-body -sS http://localhost:8080/orders \
  -H 'Content-Type: application/json' \
  -d '{"customerRef":"customer-43","totalCents":1599,"currencyCode":"EUR"}'
```

**Key points**
- Flyway orders versioned migrations by version; Liquibase follows changelog order.
- Liquibase’s changeset identity includes the changelog path.
- Test old and new writes on the migrated schema, not just application startup.

## Under the Hood

Setting `spring.flyway.enabled: true` does not itself run SQL. It allows Boot’s Flyway auto-configuration to participate if the required classes and connection configuration are present. Auto-configuration is Spring Boot’s way of registering beans, objects managed by the application context, based on what the project includes and how it is configured.

```mermaid
sequenceDiagram
    participant B as Boot
    participant I as Init
    participant R as Runner
    participant P as Postgres
    B->>I: Initialize bean
    I->>R: Run migrations
    R->>R: Resolve packaged changes
    R->>P: Read history and coordinate migration work
    Note over R,P: Discovery, history checks, and locking can interleave or repeat.
    loop Each pending migration or changeset on the success path
        R->>P: Execute this unit's SQL
        R->>P: Record this unit's success
    end
    R-->>I: Return normally
    I-->>B: Finish initialization
```

1. **Boot** initializes **Init**, the migration bean responsible for starting the work.
2. **Init** calls **Runner**, either Flyway or Liquibase, on the application startup path.
3. **Runner** resolves the packaged migration files or changelog into an ordered set of changes.
4. **Runner** uses **Postgres** to coordinate concurrent runs and compare recorded history with those changes. Discovery, validation, history checks, and locking can involve multiple calls; the diagram does not prescribe their exact order.
5. For each pending migration or changeset, **Runner** sends that unit’s SQL to **Postgres**, which executes it and takes the locks required by its statements.
6. **Runner** records each successful unit before starting the next in the default setup shown. The tools differ in when they acquire and release their coordination locks.
7. **Runner** returns normally to **Init** on success. An exception takes the failure path instead.
8. **Init** finishes, and **Boot** can finish starting the application.

### From a Resource to an Executed Statement

For Flyway, Boot creates a configured `org.flywaydb.core.Flyway` and a `FlywayMigrationInitializer`. The initializer’s `afterPropertiesSet()` is a Spring bean lifecycle callback. In the default setup, it invokes `Flyway.migrate()`. The default classpath location is `db/migration`; `classpath:` means the resources are loaded from the application’s runtime classpath, so packaged resources work the same way as resources in an IDE run.

Flyway discovers versioned files such as `V2__add_order_currency.sql` and represents them as resolved migrations. It reads `flyway_schema_history` and matches applied versioned migrations against the resolved versions. On the normal migrate path with validation enabled, changed checksums on previously applied migrations cause a validation failure rather than another execution. A pending `V2` supplies SQL for a JDBC statement; an already applied, unchanged `V2` does not.

For Liquibase, Boot configures an instance of `liquibase.integration.spring.SpringLiquibase`. Its `afterPropertiesSet()` obtains a database connection through the configured `DataSource` and starts the update. Liquibase parses the YAML into a `DatabaseChangeLog` containing `ChangeSet` objects. It uses `DATABASECHANGELOGLOCK` to coordinate runs and compares eligible changesets with the rows in `DATABASECHANGELOG`, matching by file path, author, and ID. For the `addColumn` change, Liquibase uses the connected database’s SQL generation rules before sending the statement over JDBC. The raw `sql` change already supplies the SQL.

These history rows do not describe the actual state of every table. If an operator manually drops `currency_code` after `V2` succeeds, Flyway does not conclude from the history row that it should recreate the column. Liquibase likewise does not reapply an ordinary recorded changeset just because its intended column is missing. Migration history is evidence of what the runner recorded, not a substitute for checking the database structure.

### Where the Work Waits

In this setup, migrations run synchronously on the thread starting the application context. SQL executes in PostgreSQL server processes handling the JDBC connections. If PostgreSQL has to wait for a table lock, the startup thread waits for the JDBC call to return. Moving the migration into a separate deployment job changes which process waits; it does not make the SQL cheaper.

On PostgreSQL, the `CREATE TABLE` and `ALTER TABLE` in this lesson can run in transactions. With normal settings, Flyway runs a versioned migration in its own transaction here; Liquibase runs a transactional changeset in its own transaction. This is not a transaction around the entire release: if the first change commits and the second fails, the first can remain applied. A later start should retry the failed change only after the failure is understood and the database state verified.

Runner coordination keeps two migration processes from applying the same change concurrently. It does not prevent a checkout request from taking a lock on `purchase_order`. These solve different problems: the runner coordinates migration ownership, while PostgreSQL enforces compatibility between concurrent operations on database objects.

Boot creates embedded Tomcat during context refresh, but it does not open the port at that point. The `WebServerStartStopLifecycle` starts the server listeners during `finishRefresh()`, after singleton initialization. In this application, a failed or blocked migration stops that startup from completing. Older instances already running against the same database stay up, but their queries can still be affected by locks taken or awaited by the migration.

### See It Yourself

Add the following logging configuration to `application.yml`. Restart against the same database after the first successful run. Compare the first run’s migration activity with the second run’s validation or status reporting. For a debugger, put a breakpoint in `FlywayMigrationInitializer.afterPropertiesSet()` or `SpringLiquibase.afterPropertiesSet()`, depending on the tool you chose.

```yaml
logging:
  level:
    org.flywaydb: DEBUG
    liquibase: DEBUG
```

Inspect the corresponding history table using `docker exec -it orders-pg psql -U orders -d orders`. Run only the query for the tool you installed. PostgreSQL folds unquoted identifiers to lowercase, so the Liquibase table is addressed as `databasechangelog` here.

```sql
-- Flyway
SELECT installed_rank, version, description, checksum, success
FROM flyway_schema_history
ORDER BY installed_rank;

-- Liquibase
SELECT dateexecuted, orderexecuted, id, author, filename, md5sum, exectype
FROM databasechangelog
ORDER BY dateexecuted, orderexecuted;
```

**Key points**
- Boot starts migration work during bean initialization, before the web port opens.
- The runner compares packaged changes with database history, not with every live object.
- Runner coordination and PostgreSQL table locks solve different concurrency problems.
- Inspect startup logs and the history table when a migration behaves unexpectedly.

## Keep Releases Safe Under Load

In PostgreSQL, adding a column with a constant default does not require rewriting every existing row. Existing rows read as having the default even without a per-row update. That makes the example’s `ADD COLUMN` cheaper than explicitly updating every order. The statement still needs an `ACCESS EXCLUSIVE` lock, PostgreSQL’s strongest table lock, which conflicts even with ordinary reads.

A long transaction that has touched `purchase_order` can delay that lock. Once the migration is queued, newer queries can queue behind it. A change that would finish quickly after getting the lock can therefore cause slow requests before it has changed a single row.

```mermaid
flowchart TD
    D["DDL requests table lock"] --> Q{"Lock available?"}
    Q -->|Yes| A["Apply and commit"]
    Q -->|No| W["Wait within lock budget"]
    W -->|Lock granted| A
    W -->|Budget expires| F["Fail and investigate"]
```

1. **DDL requests table lock** when the data definition language statement, `ALTER TABLE` here, reaches PostgreSQL.
2. **Lock available?** asks whether PostgreSQL can grant it without waiting for a conflicting lock.
3. On **Yes**, **Apply and commit** makes the change and releases the transaction’s lock at commit.
4. On **No**, **Wait within lock budget** gives existing transactions a limited time to finish.
5. If **Lock granted** comes first, **Apply and commit** proceeds; the wait budget did not make the DDL itself faster.
6. If **Budget expires** first, **Fail and investigate** stops this deployment attempt so you can identify the conflicting transaction before trying again.

### Fail on a Lock Wait You Cannot Afford

The wrong way to prepare the original change for a busy table is to rely on whatever lock timeout the database session happens to have. When it is zero, PostgreSQL imposes no lock-wait timeout. If you are writing **the initial, unapplied** `V2` for production, use the following version of that file with Flyway’s normal transactional execution on PostgreSQL:

```sql
SET LOCAL lock_timeout = '2s'; -- Limit each lock acquisition wait in this transaction.

ALTER TABLE purchase_order
    ADD COLUMN currency_code varchar(3) NOT NULL DEFAULT 'USD';
```

Two seconds is an example release budget, not a universal setting. `SET LOCAL` lasts only for the transaction. `lock_timeout` bounds time spent waiting for a lock, not the amount of work after the lock is acquired. A failing statement aborts this transaction; verify the migration result and look for the blocker before retrying. If the earlier `V2` has already run in a shared environment, do not replace it with this file.

From a separate PostgreSQL session, inspect blocked sessions while the wait is in progress. The result can disappear once the statement times out, so capture it during the incident.

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE datname = current_database()
  AND cardinality(pg_blocking_pids(pid)) > 0;
```

### Split Changes That Cannot Safely Happen at Once

Dropping the default at the moment the new application starts is the wrong order. The old version still omits `currency_code`, and PostgreSQL rejects those inserts because the column is `NOT NULL`.

```sql
-- Wrong while any deployed writer still omits currency_code.
ALTER TABLE purchase_order ALTER COLUMN currency_code DROP DEFAULT;
```

The better approach is to **expand** the schema while keeping old code working, switch traffic to new code, and **contract** the schema only when the old behavior is no longer needed. In this example, `V2` expands the schema. After all old writers are gone and the release can no longer roll back to them, add `V3__require_explicit_order_currency.sql` if you want the database to catch callers that omit currency. With Liquibase, append a new changeset containing the same statement instead.

```sql
-- Separate release: every writer supplies currency_code explicitly.
ALTER TABLE purchase_order ALTER COLUMN currency_code DROP DEFAULT;
```

If historical orders need different currencies, make the expansion nullable instead of assigning a convenient but incorrect default. Then backfill: update existing rows using the authoritative currency source, in bounded batches that commit separately. Make the job safe to resume by updating only rows whose currency is still missing. Before enforcing `NOT NULL`, confirm every active writer supplies a value and the backfill has completed. In that design, the new reader also needs a policy for rows it encounters before their backfill completes.

**Key points**
- Fast DDL can still cause slow traffic when it waits for an exclusive lock.
- Set a deliberate lock budget and identify blockers before retrying.
- Delay incompatible changes until old writers and rollback targets are gone.

## What Schema Migrations Are NOT

```mermaid
flowchart TD
    M["Migration history record"] -->|Can refer to| C["Explicit schema or data change"]
    M -->|Does not imply| S["Schema inference"]
    M -->|Does not imply| R["Data recovery"]
    M -->|Does not imply| A["Safe rollout"]
```

1. A **Migration history record** can refer to an **Explicit schema or data change**. Check the recorded status before assuming its SQL ran: for example, Liquibase can mark a changeset as ran without executing it.
2. It does not imply **Schema inference**: deciding what to alter by comparing Java mappings with the database.
3. It does not imply **Data recovery**: restoring values that a committed change destroyed.
4. It does not imply **Safe rollout**: preserving both traffic and compatibility while old and new processes overlap.

### Not Automatic Schema Inference

If the orders service later adopts JPA, do not turn on Hibernate’s schema update feature as a second source of schema changes. A Java mapping can say a column exists. It cannot tell Hibernate which historical value is correct or how long an old writer needs a default.

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: update # Wrong when migration files own the schema.
```

Use validation instead if you want Hibernate to check the objects required by its mappings. This setting applies to an application that uses Hibernate; the JDBC-only example does not need it. Validation can detect mapping mismatches, but it does not compare every database object or test old write behavior.

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: validate # Check mappings without issuing schema updates.
```

### Not a Backup

A failed transaction can undo uncommitted SQL. That is different from undoing a migration that committed last night. A Liquibase changeset can include explicit rollback instructions, but re-adding a dropped column does not restore its values.

```sql
-- Restores a column definition, not its original values.
ALTER TABLE purchase_order ADD COLUMN legacy_reference text;
```

Before a destructive change, decide how to recover the data and test the restore procedure. If recovery requires restoring the database to a point before the change, account for orders accepted afterward. For a bad but non-destructive change, a new corrective migration can preserve those writes and give you a clearer history than rewriting an old file.

### Not a Deployment Coordinator

A migration runner does not know which application versions are serving requests, whether a batch job still uses the old insert, or whether your rollback target can tolerate the new schema. It can serialize migration runs, not approve a release. For the currency change, the meaningful test is to run the old order insert on the expanded schema and verify that it still stores `USD`. A green migration history alone cannot tell you that.

**Key points**
- Use migration files to change the schema and ORM validation to check mappings.
- A reverse schema change does not recover deleted business data.
- Test compatibility against actual old and new database operations.

## Putting It All Together

The local setup runs migrations at application startup because that is convenient for a developer with one database and one process. In production, consider giving a single deployment job ownership of migrations and letting application replicas start without running them. A dedicated database role can hold privileges to change tables; application roles can be limited to the reads and writes they need.

```mermaid
flowchart TD
    T["Test empty and upgrade paths"] --> J["Run one migration job"]
    J --> V{"Migration succeeded?"}
    V -->|No| H["Hold application rollout"]
    V -->|Yes| R["Roll out new writers"]
    R --> C["Confirm old writers are gone"]
    C --> L["Schedule later cleanup"]
```

1. **Test empty and upgrade paths** proves that a fresh database builds and that an existing database preserves the meaning of old orders.
2. **Run one migration job** applies the reviewed expansion using the deployment job’s migration credentials.
3. **Migration succeeded?** gates application rollout on verified completion of that job.
4. On **No**, **Hold application rollout** keeps the new binaries from depending on a schema that may not be ready.
5. On **Yes**, **Roll out new writers** shifts traffic gradually while the old writers can still omit the column.
6. **Confirm old writers are gone** includes any background jobs and any version you might still deploy as a rollback.
7. **Schedule later cleanup** removes the compatibility default only if it is no longer needed.

Test the upgrade with data, not just an empty database. Apply only the first migration to a disposable database, insert a historical order using the old statement, then apply the full migration set. Start it again to check that the runner does not repeat the changes. Finally, exercise both inserts through the Java application and inspect their stored values. The historical row and legacy insert should both read as `USD`; the new insert should retain its supplied currency.

When a separate job owns schema changes, the production application must not also run them. For the Flyway variant, set this in the production application configuration, not in the migration job’s configuration. For the Liquibase variant, use `spring.liquibase.enabled: false` instead.

```yaml
spring:
  flyway:
    enabled: false # Application replicas do not own DDL in this deployment.
```

This setting disables migrations; it does not verify that the deployment job ran. Make job success an explicit prerequisite for rolling out the application. Keep the migration files and application revision tied to the same release so a successful job cannot accidentally certify the wrong artifact.

The original request failed because production lacked a column the new code required. Git and a migration runner make that schema change repeatable across environments. Keeping old writers working is a separate rollout requirement: use a compatible schema change, test the upgrade with old data, and remove the compatibility default in a later release.

**Key points**
- Test empty installation, real-data upgrade, and a second migration run.
- Gate new application instances on the result of one production migration job.
- Keep the compatibility path until you no longer need to roll back to it.
