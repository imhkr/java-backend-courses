# Database Migrations with Flyway

The orders service needs a new field: a display reference that support staff can share without changing the order number. You add the field to the Java application, but the new instance fails to start. PostgreSQL has no `display_reference` column. The Java code changed; the database schema—the tables, columns, and rules that hold the data—did not.

You add the column by hand. The new instance starts, but production requires a reference and staging does not. During a rolling deployment, when old and new instances serve traffic together, the old instances start failing on inserts because they don’t supply the new field.

You put the database change in a SQL file. An empty database runs both the table creation and the column addition. A database that already ran the first file runs only the second. If someone deploys an edited first file whose Flyway checksum has changed, default validation reports the mismatch.

You also change the rollout order: add a column that accepts nulls, deploy writers that supply a value, fill older rows, then make the value mandatory. The SQL says what changes. The rollout determines when it is safe to change it.

**Flyway is a database migration tool that runs ordered schema and data changes, records what ran, and checks previously applied files against that record.**

## Put the Schema in Version Control

A *migration* is a deliberate database change. A versioned Flyway migration has a unique version, such as `V2__add_display_reference.sql`. The two underscores separate the version from the description. Flyway compares versions numerically, so `V2` precedes `V10`. Commit the file with the application change so reviewers can assess both what the Java code expects and what PostgreSQL must do.

```mermaid
flowchart LR
    Files["Migration files"] --> Plan["Compare files with history"]
    History["Schema history"] --> Plan
    Plan --> Versions["Apply pending versions"]
    Versions --> Repeatables["Apply changed or new repeatables"]
    Versions --> History
    Repeatables --> History
```
1. **Migration files** tell Flyway which changes are available. **Schema history**, a table in the target database, tells it what already ran. **Compare files with history** uses both inputs to decide what work remains.
2. **Apply pending versions** runs eligible versioned changes in version order and records each success in **Schema history**. A successful version does not run again.
3. **Apply changed or new repeatables** runs after the pending versions. It records each successful run in **Schema history**, so Flyway can tell whether that file needs to run again next time.

A *checksum* is a value Flyway computes from a migration file and records when the file runs. Editing an applied version changes the file, not the deployed database. Restore the original file and put the change in a new version. For example, the widening below would be `V3` on top of the two-file lab. If you also adopt the production sequence later in this lesson, that sequence owns `V3` through `V5`, so widening would be `V6`. The widening is an illustration, not a lab step.

```sql
ALTER TABLE purchase_order
    ALTER COLUMN display_reference TYPE varchar(128); -- Leave applied V2 unchanged.
```

A *repeatable migration* has a description but no version. Flyway reruns it when its checksum changes; it does not rerun it merely because the service restarts. Use one for a view or stored procedure whose complete definition is easier to review in one file. Make the SQL safe to run again. This optional example, `R__order_display_view.sql`, depends on the column added by `V2`:

```sql
CREATE OR REPLACE VIEW order_display AS
SELECT order_number,
       COALESCE(display_reference, order_number) AS display_reference
FROM purchase_order;
```

Use a versioned migration instead if a view change requires dropping dependent objects or coordinating an incompatible change with its callers. PostgreSQL’s `CREATE OR REPLACE VIEW` does not accept every change to an existing view’s output. For a procedure, a signature change can create a different overload rather than replace the old one. Version those transitions explicitly.

### Parallel Branches and Late Versions

If two pull requests both add `V7`, resolving the Git merge is not enough. Both filenames can coexist, but Flyway rejects duplicate resolved versions. Rename the migration that has not run in a shared environment and test the merged set. If different environments already ran different files as `V7`, they have diverged. Inventory their history and actual objects before choosing a reconciliation plan; renaming one file does not reconcile them.

If production already has `V8` and `V7` arrives later, Flyway does not apply the lower version with its default ordering. It reports it as ignored, and default validation on migration can fail on that unresolved work. If `V7` has never shipped, give it the next unused version and test it after `V8`. If the version must stay, `spring.flyway.out-of-order: true` in Boot (`flyway.outOfOrder` in Flyway configuration) allows it to run after `V8`. Test both that upgrade order and the clean install, which runs `V7` first. `repair` neither resolves duplicate files nor runs a late migration. Prevent collisions by checking versions against the target branch in CI and reviewing against the latest shipped release.

**Key points**
- Keep applied versioned SQL unchanged; use a new version for a new change.
- Use repeatables for replaceable definitions, not for one-time data changes.
- Test a late version in both apply orders before allowing it out of order.

## Build the First Two Migrations

The sample exposes one endpoint that reads an order. Flyway creates the schema, Hibernate checks that it supports the Java mapping, and the endpoint falls back to the order number when the stored display reference is null. There is no write endpoint; you will insert rows with SQL.

```mermaid
flowchart LR
    Java["Java sources"] --> Jar["Boot application JAR"]
    SQL["SQL resources"] --> Jar
    Libraries["Runtime libraries"] --> Jar
    Jar --> Service["Orders service"]
```
1. Maven compiles **Java sources** into classes that go into the **Boot application JAR**.
2. Maven copies **SQL resources** into the **Boot application JAR** so Flyway can find them on the classpath, the locations from which the application loads classes and resources.
3. The Boot Maven plugin packages **Runtime libraries** into the **Boot application JAR**. Flyway’s PostgreSQL module handles database-specific behavior; the PostgreSQL JDBC driver provides the Java connection.
4. Running the **Boot application JAR** starts the **Orders service** with the migrations packaged for that release.

Use JDK 25 and Maven 3.9 or later. The lab pins Spring Boot `4.0.0` and the Docker image `postgres:17.6` so it does not depend on the course’s `4.2.0` parent or a `postgres:19` tag being published. These are lab pins, not recommendations for production patch levels. The POM uses Boot 4’s `spring-boot-starter-webmvc` and `spring-boot-starter-flyway`; don’t paste it into a Boot 3 project. On Boot 3, the corresponding dependencies are `spring-boot-starter-web` and `org.flywaydb:flyway-core`, with PostgreSQL support matched to that project’s managed Flyway version.

Create `pom.xml` in a new project:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.0.0</version>
        <relativePath/>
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
            <artifactId>spring-boot-starter-data-jpa</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-flyway</artifactId>
        </dependency>
        <dependency>
            <groupId>org.flywaydb</groupId>
            <artifactId>flyway-database-postgresql</artifactId>
            <scope>runtime</scope>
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

Put this in `src/main/resources/application.yml`. A `DataSource` supplies JDBC connections. Locally, the application and Flyway share one. `ddl-auto: validate` tells Hibernate to check the mapping without changing the database.

```yaml
spring:
  datasource:
    url: "${ORDERS_DB_URL:jdbc:postgresql://localhost:5432/orders}"
    username: "${ORDERS_DB_USER:orders}"
    password: "${ORDERS_DB_PASSWORD}"
  flyway:
    locations: classpath:db/migration
  jpa:
    hibernate:
      ddl-auto: validate
```

Create `src/main/resources/db/migration/V1__create_purchase_order.sql`:

```sql
CREATE TABLE purchase_order (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_number varchar(64) NOT NULL UNIQUE
);
```

Create `src/main/resources/db/migration/V2__add_display_reference.sql`:

```sql
SET LOCAL lock_timeout = '2s';

ALTER TABLE purchase_order
    ADD COLUMN display_reference varchar(64); -- Old inserts may omit it.
```

The new column has no default and accepts nulls. PostgreSQL does not need to rewrite existing rows for this addition. The two-second `lock_timeout` limits each lock wait, not the execution time of the entire migration. `SET LOCAL` scopes the setting to this script’s transaction.

Place the four Java files in `src/main/java/com/example/orders`. Start with `OrdersApplication.java`:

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

`PurchaseOrder.java` maps a row and implements the fallback:

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {
    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "order_number", nullable = false, length = 64)
    private String orderNumber;

    @Column(name = "display_reference", length = 64)
    private String displayReference;

    protected PurchaseOrder() {
    }

    public String getOrderNumber() {
        return orderNumber;
    }

    public String effectiveDisplayReference() {
        return displayReference == null ? orderNumber : displayReference;
    }
}
```

`PurchaseOrderRepository.java` defines a lookup by the unique order number:

```java
package com.example.orders;

import java.util.Optional;

import org.springframework.data.jpa.repository.JpaRepository;

public interface PurchaseOrderRepository extends JpaRepository<PurchaseOrder, Long> {
    Optional<PurchaseOrder> findByOrderNumber(String orderNumber);
}
```

`OrderController.java` returns the two values the caller needs, or HTTP 404 if the order is absent:

```java
package com.example.orders;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {
    private final PurchaseOrderRepository orders;

    public OrderController(PurchaseOrderRepository orders) {
        this.orders = orders;
    }

    @GetMapping("/orders/{orderNumber}")
    public ResponseEntity<OrderResponse> findOrder(
            @PathVariable("orderNumber") String orderNumber) {
        return ResponseEntity.of(orders.findByOrderNumber(orderNumber)
                .map(order -> new OrderResponse(
                        order.getOrderNumber(), order.effectiveDisplayReference())));
    }

    public record OrderResponse(String orderNumber, String displayReference) {
    }
}
```

**Key points**
- Use the Boot 4 starters and include both PostgreSQL support for Flyway and the JDBC driver.
- Put the lab’s two SQL files under `src/main/resources/db/migration`.
- Keep the new column nullable while old writers can still omit it.

## Under the Hood

`SpringApplication.run(...)` starts the application context, which creates and initializes Spring-managed objects called *beans*. During configuration, `FlywayAutoConfiguration` contributes bean definitions for `Flyway` and `FlywayMigrationInitializer` in this setup. A definition is a recipe for creating a bean. Registering it does not execute a migration.

`DatabaseInitializationDependencyConfigurer` establishes dependencies between database initializers and the beans that need an initialized database. In this application, that makes the JPA factory wait for the Flyway initializer. Without that dependency, Hibernate could inspect the table before `V2` adds the column already named in `PurchaseOrder`.

```mermaid
sequenceDiagram
    participant Boot as Spring
    participant Init as Initializer
    participant Fly as Flyway
    participant PG as PostgreSQL
    participant ORM as Hibernate
    Boot->>Init: Initialize bean
    Init->>Fly: Call migrate
    Fly->>PG: Obtain database connection
    Fly->>Fly: Resolve SQL resources
    Fly->>PG: Read applied migration history, if present
    Fly->>Fly: Validate resolved metadata against history
    Fly->>PG: Coordinate and apply changes
    Fly-->>Init: Return result
    Init-->>Boot: Finish initialization
    Boot->>ORM: Build JPA factory
    ORM->>PG: Inspect schema metadata
    ORM-->>Boot: Complete validation
```
1. **Spring** initializes **Initializer**, the `FlywayMigrationInitializer` bean. Its configured `Flyway` object has connection settings and migration locations but has not run any SQL.
2. **Initializer** invokes **Flyway** through `Flyway.migrate()` from its `afterPropertiesSet()` callback. There is no custom migration strategy in the sample, and the call is synchronous.
3. **Flyway** obtains a JDBC connection to **PostgreSQL**. The connection selects the database whose objects and history will be changed. Check this target before diagnosing a surprising migration result.
4. **Flyway** resolves the SQL resources into migration metadata, including versions, descriptions, and checksums. It compares that available set with the history rows from **PostgreSQL**. An unchanged applied version is not pending. If an applied version’s resolved checksum differs from the recorded checksum, default validation fails before pending migrations run.
5. **Flyway** creates the history table if needed and coordinates application of pending changes with **PostgreSQL**. PostgreSQL advisory locks are locks that cooperating clients agree to take. Flyway uses them to coordinate migration runs and checks progress under that coordination instead of trusting a stale list of pending scripts. It runs the SQL and records success.
6. **Flyway** returns to **Initializer**, which completes and returns control to **Spring**. If migration throws instead, initialization fails and the application does not finish startup.
7. **Spring** initializes `LocalContainerEntityManagerFactoryBean`, which starts **Hibernate** to build the JPA factory. **Hibernate** inspects schema metadata in **PostgreSQL**, verifies that the mapped table and columns are present and compatible, and returns control to **Spring** when validation completes.

For the two ordinary PostgreSQL scripts in the lab, Flyway runs each version in its own transaction by default. A transaction commits or rolls back its work as a unit. If `V1` commits and `V2` times out on a table lock, PostgreSQL rolls back `V2`; it does not undo `V1`. Once the blocker is gone, a restart can retry `V2`. This is different from a migration that cannot run inside a transaction.

The context refresh thread waits for migration and Hibernate validation. Boot opens the embedded HTTP port later in startup, so a slow migration delays the new instance. Old instances may still accept requests, but they can wait on the same database table locks as the migrator. A migration lock coordinates migrators, not customer queries.

### See It Yourself

Set `LOGGING_LEVEL_ORG_FLYWAYDB=DEBUG` for a local run or break at `org.flywaydb.core.Flyway.migrate()`. Compare a fresh startup with a restart, then query the history table in the lab’s `public` schema:

```sql
SELECT installed_rank, version, description, checksum, success
FROM public.flyway_schema_history
ORDER BY installed_rank;
```

Expect one successful entry for each of versions `1` and `2` after the first complete run. A restart should add neither entry again. `installed_rank` shows the order in which entries were recorded, which is not necessarily version order if you allow out-of-order execution.

**Key points**
- Spring initializes Flyway before Hibernate validates this application’s mapping.
- Flyway compares packaged migration metadata with rows in the target database.
- A failed transactional version can roll back without undoing earlier committed versions.

## Roll Out Changes Without Breaking Running Replicas

A *replica* is another running instance of the service. Old and new replicas can write to the same table. Use *expand and contract*: widen what the database accepts first, then tighten the rule only after every writer can meet it.

```mermaid
flowchart LR
    Expand["Add nullable column"] --> Deploy["Deploy compatible writers"]
    Deploy --> Retire["Retire old writers"]
    Retire --> Fill["Fill existing rows"]
    Fill --> Enforce["Enforce the constraint"]
```
1. **Add nullable column** is `V2`. Old writers can omit it and new readers can select it.
2. **Deploy compatible writers** supplies a reference on every new insert. Readers still handle older rows with nulls.
3. **Retire old writers** means removing or upgrading every process that can insert or restore a null, including background jobs and imports.
4. **Fill existing rows** gives old orders a stored reference. Run this bulk work separately so you can pause and resume it.
5. **Enforce the constraint** makes PostgreSQL reject null references once the data and the writers meet that rule.

The wrong expansion is to require a value immediately. It fails on a populated table where existing rows have no value; on an empty table it can succeed and then break the old writers.

```sql
ALTER TABLE purchase_order
    ADD COLUMN display_reference varchar(64) NOT NULL; -- Too early for old writers.
```

A *backfill* fills a field on rows that predate it. Once old writers are gone, capture `max(id)` and use it as the upper bound. Walk the ID ranges to that bound, committing each separately and recording progress only after commit. This is the first sample range, not the entire job:

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';

UPDATE purchase_order
SET display_reference = order_number
WHERE id > 0 AND id <= 1000
  AND display_reference IS NULL; -- Preserve values already set by the application.

COMMIT;
```

Small commits limit how long each batch holds its row locks. They do not eliminate write load or replication lag, so pace the job against database load. At the end, check whether any row still has a null reference. Proving there are none may require a scan.

```sql
SELECT EXISTS (
    SELECT 1 FROM purchase_order WHERE display_reference IS NULL
) AS has_unfilled_orders;
```

On a large table, a direct `SET NOT NULL` can scan while holding `ACCESS EXCLUSIVE`, a lock that conflicts even with ordinary reads. Separate the scan from that lock. These are three **later** files, not part of the two-file lab. Ship them only when the rollout and backfill are ready, and keep each version in its own transaction.

```sql
-- V3__guard_display_reference.sql
SET LOCAL lock_timeout = '2s';
ALTER TABLE purchase_order
    ADD CONSTRAINT purchase_order_display_reference_present
    CHECK (display_reference IS NOT NULL) NOT VALID;
```

`NOT VALID` skips the initial scan but enforces the check on new or updated rows. `V4` checks the existing rows with a weaker lock that permits ordinary reads and writes.

```sql
-- V4__validate_display_reference.sql
SET LOCAL lock_timeout = '2s';
ALTER TABLE purchase_order
    VALIDATE CONSTRAINT purchase_order_display_reference_present;
```

`V5` keeps the validated check in place while PostgreSQL uses it to prove there are no nulls. Drop the redundant check in a separate statement, after `SET NOT NULL`.

```sql
-- V5__require_display_reference.sql
SET LOCAL lock_timeout = '2s';
ALTER TABLE purchase_order
    ALTER COLUMN display_reference SET NOT NULL;

ALTER TABLE purchase_order
    DROP CONSTRAINT purchase_order_display_reference_present;
```

Short schema changes still need strong locks. A long transaction can block the migration, and a queued exclusive lock can make later queries wait. Investigate the blocker before retrying. `lock_timeout` limits lock waits; it does not limit the duration of the `V4` scan.

### Recover a Failed Concurrent Index Build

`CREATE INDEX CONCURRENTLY` lets writes continue during an index build, at the cost of more work and waits for existing transactions. PostgreSQL does not allow it inside a transaction block. Keep it alone in its migration and, for Flyway’s PostgreSQL advisory lock, use session-level locking for this migration run: `FLYWAY_POSTGRESQL_TRANSACTIONAL_LOCK=false` when using the Flyway CLI. The script configuration makes the execution mode explicit:

```sql
-- V6__index_display_reference.sql, if V3 through V5 have shipped
CREATE INDEX CONCURRENTLY purchase_order_display_reference_idx
    ON public.purchase_order (display_reference);
```

```properties
# V6__index_display_reference.sql.conf
executeInTransaction=false
```

A failed concurrent build can leave a named but invalid index. PostgreSQL cannot use it for queries, but it can still add write overhead. Check the catalog instead of assuming the error removed it:

```sql
SELECT pg_index.indisvalid
FROM pg_index
WHERE pg_index.indexrelid =
    to_regclass('public.purchase_order_display_reference_idx');
```

Stop automatic retries and verify the target database and migration history. If the query returns `false` and the index is the remnant of this failed build, drop it outside a transaction with `DROP INDEX CONCURRENTLY public.purchase_order_display_reference_idx`. Resolve the original cause before retrying. If Flyway recorded a failed entry, run `repair` with the same target, schema, and migration locations as `migrate`, after checking that the other migration files match history. `repair` removes failed entries and can realign other metadata; it does not delete the index. Rerun `migrate` and verify both the valid index and the successful history entry. Adding `IF NOT EXISTS` to the index statement is not a recovery plan: it can skip the invalid object.

**Key points**
- Compatibility between old and new writers determines when a constraint is safe.
- Separate backfill, constraint validation, and final enforcement to control lock and write load.
- Clean up nontransactional leftovers before repairing history and retrying.

## What Flyway Is NOT

```mermaid
flowchart TD
    Need["What do you need?"]
    Need --> Mapping["Check the Java mapping"]
    Need --> Drift["Compare actual schemas"]
    Need --> Undo["Reverse a change or recover data"]
```
1. **What do you need?** separates three jobs that are not the same as applying the next migration.
2. For **Check the Java mapping**, use Hibernate validation. It checks the objects the mapping relies on.
3. For **Compare actual schemas**, inspect database objects or compare schema dumps. Migration history cannot tell you that someone dropped an index by hand.
4. For **Reverse a change or recover data**, choose a corrective migration, an explicit rollback, or recovery from a backup according to what changed and what was lost.

### Not Hibernate Schema Generation

Don’t set `spring.jpa.hibernate.ddl-auto: update` when Flyway owns the schema. That gives two tools permission to change the same objects, and the Hibernate changes have no reviewed Flyway version. Keep `validate` as in the sample. It catches missing mapped columns, not every index, constraint, or business rule.

### Not a Complete Schema Comparison

A matching checksum means the computed value matches the history entry. It does not prove the files are byte-for-byte identical or rule out later schema changes. Compare actual objects when you suspect drift. A *baseline* records a starting version for a database that already exists but has no Flyway history. Verify the schema before baselining. A baseline is a decision to treat earlier versions as already accounted for, not evidence that they ran.

### Not an Automatic Rollback

Reverting Java does not reverse SQL. After nullable `V2`, the old writer can still insert rows without `display_reference`. After `V5`, PostgreSQL rejects those inserts. If an application rollback is still your fastest recovery option, keep the old write contract available. If a migration destroyed data, a new migration cannot recover the lost values without another source, such as a backup.

This is also where **Flyway versus Liquibase** matters. Flyway is a good fit for a team that wants to review PostgreSQL SQL directly and move forward with new versions. Liquibase organizes changes into a *changelog* containing identifiable *changesets*. It supports XML, YAML, JSON, and formatted SQL. Choose it when structured changes and explicit rollback definitions are worth maintaining, or when you need its database-independent change types. Those types can reduce vendor-specific SQL, but they do not make a rollout portable without testing.

Liquibase can generate rollback for some structured changes; for formatted SQL or unsupported changes, provide rollback SQL yourself. Flyway’s paid Undo feature runs separately authored undo migrations for versioned changes; it does not infer inverse SQL. Both tools coordinate concurrent migrators: Flyway uses database-specific locking, while Liquibase coordinates through `DATABASECHANGELOGLOCK`. Neither prevents a DDL lock from blocking application traffic. Check licensing for the edition and features you plan to run: Flyway has a free Community edition and paid capabilities, and Liquibase has a Community offering and paid Secure capabilities. Don’t treat Community licensing as interchangeable or count a paid recovery feature as part of a free setup.

**Key points**
- Give one tool ownership of schema changes and use Hibernate to check mappings.
- Distinguish file validation from checking the actual database.
- Choose a migration tool based on how your team reviews, applies, and reverses changes.

## Putting It All Together

Test both an empty install and an upgrade with existing data. The first checks that the files compose from zero; the second checks whether the next version works against the state you actually have. Neither substitutes for measuring a costly change on representative data.

```mermaid
flowchart LR
    Inputs["Empty and V1 databases"] --> Migrate["Run the same release"]
    Migrate -->|Success| Verify["Check history and read an order"]
    Migrate -->|Failure| Stop["Stop and diagnose"]
```
1. **Empty and V1 databases** represent two starting states. **Run the same release** applies both versions to the empty database and only `V2` to the database already at `V1`.
2. On success, **Check history and read an order** verifies both what Flyway recorded and what the application can serve.
3. On failure, **Stop and diagnose** before retrying. A changed checksum, a lock timeout, and an unexpected database require different fixes.

Start a disposable container with port `5432` available. The loop probes TCP so it does not mistake the image’s temporary initialization server for the final server. If it keeps waiting, inspect `docker logs orders-postgres`.

```bash
docker run --rm -d --name orders-postgres \
  -e POSTGRES_DB=orders \
  -e POSTGRES_USER=orders \
  -e POSTGRES_PASSWORD=orders-local \
  -p 127.0.0.1:5432:5432 postgres:17.6

until docker exec orders-postgres pg_isready \
  -h 127.0.0.1 -U orders -d orders; do sleep 1; done

ORDERS_DB_PASSWORD=orders-local mvn spring-boot:run
```

After startup, use a second terminal. The two inserts stand in for old and new writers:

```bash
docker exec -i orders-postgres psql -v ON_ERROR_STOP=1 -U orders -d orders <<'SQL'
INSERT INTO purchase_order (order_number) VALUES ('ORDER-1042');
INSERT INTO purchase_order (order_number, display_reference)
VALUES ('ORDER-1043', 'Customer copy 1043');
SQL

curl --fail --silent --show-error http://localhost:8080/orders/ORDER-1042
curl --fail --silent --show-error http://localhost:8080/orders/ORDER-1043
```

The first read returns `ORDER-1042` as its display reference; the second returns `Customer copy 1043`. Restart without reseeding and check that neither migration was replayed.

For the upgrade check, stop the first application. Create a second database and rerun the **same Maven project with the same two migration files**, using a temporary Flyway target of `1`. Disable Hibernate validation for this preparatory run only: the current Java mapping requires the column that `V1` deliberately does not create.

```bash
docker exec orders-postgres createdb -U orders orders_upgrade

ORDERS_DB_URL=jdbc:postgresql://localhost:5432/orders_upgrade \
ORDERS_DB_PASSWORD=orders-local \
SPRING_FLYWAY_TARGET=1 \
SPRING_JPA_HIBERNATE_DDL_AUTO=none \
mvn spring-boot:run
```

Once that startup completes, don’t call the endpoint yet. Stop the application, insert a row in the `V1` shape, then start again without either override:

```bash
docker exec -i orders-postgres psql -v ON_ERROR_STOP=1 -U orders -d orders_upgrade <<'SQL'
INSERT INTO purchase_order (order_number) VALUES ('ORDER-1042');
SQL

ORDERS_DB_URL=jdbc:postgresql://localhost:5432/orders_upgrade \
ORDERS_DB_PASSWORD=orders-local \
mvn spring-boot:run
```

Query history in `orders_upgrade` and read `ORDER-1042` from another terminal. Only `V2` should be newly applied, and the existing row should return the fallback. To see checksum validation fail, edit the width in `V2` and restart against this disposable database. Restore the original file afterward; don’t repair away the mismatch.

### More Than One Migration Target

Boot’s default Flyway setup chooses one connection target, usually the primary `DataSource`. A dedicated Flyway connection can change that choice; it does not make Boot migrate every `DataSource` in the application. For two independently versioned databases, create one `Flyway` bean per qualified source and give each a separate script location. The following is an optional configuration, not part of the single-database lab. It assumes you have already defined beans named `ordersDataSource` and `billingDataSource`.

```java
package com.example.orders;

import javax.sql.DataSource;

import org.flywaydb.core.Flyway;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class MultiDatabaseMigrations {
    @Bean(initMethod = "migrate")
    Flyway ordersFlyway(@Qualifier("ordersDataSource") DataSource dataSource) {
        return Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/orders")
                .defaultSchema("orders")
                .load();
    }

    @Bean(initMethod = "migrate")
    Flyway billingFlyway(@Qualifier("billingDataSource") DataSource dataSource) {
        return Flyway.configure()
                .dataSource(dataSource)
                .locations("classpath:db/billing")
                .defaultSchema("billing")
                .load();
    }
}
```

`javax.sql.DataSource` is a JDK type, not a Jakarta EE API. With this wiring, set `spring.flyway.enabled: false` to disable Boot’s default setup; the explicitly declared beans still run their init methods. Make each manually configured JPA factory depend on its corresponding Flyway bean with `@DependsOn("ordersFlyway")` or `@DependsOn("billingFlyway")` on the factory’s bean definition. Each target gets its own `flyway_schema_history` in its default schema. For independent schemas in the **same** database, use the same `DataSource` for both Flyway instances but keep distinct default schemas and locations. One Flyway instance configured with multiple schemas still has one history table, not one per schema.

In production, a release job can run `migrate` once with schema-changing credentials before serving instances roll out. Serving instances can then keep Hibernate validation enabled and run with narrower permissions. With manual Flyway beans, omit that configuration from the serving instances too. The job is a gate, not an atomic change across databases: if orders succeeds and billing fails, stop the rollout, diagnose billing, and retry against the recorded state of each target.

**Key points**
- Use the same artifact to test a clean install and an upgrade from `V1`.
- Give independently versioned targets separate migration locations and history tables.
- Gate production rollout on migration success and keep schema-changing privileges off serving instances.
