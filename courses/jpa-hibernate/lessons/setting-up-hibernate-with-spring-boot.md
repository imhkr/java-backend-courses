# Setting Up Hibernate with Spring Boot

You are building an inventory service for a stationery shop. Before you add an HTTP endpoint, you want Java to answer one question: how many units of `PEN-01` are in PostgreSQL?

The database already has the answer: 12. But the Java application still needs a server address, a login, and a way to match the fields in a Java class to the columns in the table.

You give the application those settings and tell it to check the table at startup, not change it. If the application cannot connect or Hibernate finds a missing mapped column, startup stops before the lookup. A reachable but unintended database with a compatible schema can pass validation.

On the next run, the application logs `Inventory check: PEN-01 has 12 units` and exits. You now have a check you can repeat on a fresh database or in CI, where a build server runs your tests automatically.

**Setting up Hibernate with Spring Boot means configuring Boot to connect Hibernate, the library that maps Java objects to database rows, to an existing database and make those mappings available to the application.**

## The Pieces You Need

What has to work for `findById("PEN-01")` to return a Java object? Java needs a way to request the row, rules for turning it into an object, and a connection to PostgreSQL. Those are separate jobs.

**Jakarta Persistence**, or **JPA**, is the standard that defines the mapping annotations and the `EntityManager` interface for working with mapped objects. A class mapped this way is an **entity**. Its **identifier** distinguishes one entity from another. Here it is the stock code: `PEN-01` identifies one row.

**Hibernate** is the JPA provider: it implements `EntityManager`, interprets the mapping, and generates SQL. **Spring Data JPA** provides a higher-level API. You declare a **repository** interface for an entity, and Spring Data supplies operations such as `findById`.

**JDBC** is Java’s database access API. The PostgreSQL JDBC driver communicates with the server. **HikariCP** is a connection pool: it lets callers borrow and return connections instead of making a new network connection for each query. **Spring Boot auto-configuration** supplies the wiring when it finds the relevant libraries and settings and you have not supplied your own replacement.

```mermaid
flowchart LR
    Probe["Inventory probe"] --> Repo["Stock item repository"]
    Repo -->|Starts lookup transaction| Tx["JPA transaction manager"]
    Tx -->|Begins transaction| ORM["Hibernate EntityManager"]
    ORM -->|Borrows at transaction start| Pool["HikariCP pool"]
    Repo -->|Finds entity via JPA| ORM
    ORM -->|Executes SQL on borrowed connection| Driver["PostgreSQL JDBC driver"]
    Driver --> DB["PostgreSQL"]
```
1. The **Inventory probe** asks the **Stock item repository** for `PEN-01`.
2. The repository proxy asks the **JPA transaction manager** to start a transaction. Hibernate borrows a connection from the **HikariCP pool** at this point.
3. The repository calls `EntityManager.find` through the JPA API. JPA defines the contract; Hibernate performs the lookup.
4. Hibernate executes SQL using the borrowed JDBC connection. The **PostgreSQL JDBC driver** sends it to **PostgreSQL** and carries the result back.

A repository is a good fit when the application works with identified objects. If your entire program runs one SQL report and returns an aggregate, direct JDBC may be easier to read and maintain than an entity mapping.

**Key points**
- JPA defines the API, Hibernate implements it, and Spring Data JPA supplies the repository.
- The pool lends connections; the driver communicates with PostgreSQL.
- Boot wires the parts together, but you still choose the database and own the mapping.

## Build and Run the Inventory Check

This is a one-shot Java 25 application. Put its Java files under `src/main/java/com/example/inventory`. It needs no web starter and opens no HTTP port.

```mermaid
flowchart LR
    Build["Maven dependencies"] --> Check["Inventory check"]
    Seed["PostgreSQL table and row"] --> Check
    Config["Application settings"] --> Check
```
1. **Maven dependencies** make the JPA integration, provider, pool, and driver available to the application.
2. **Application settings** tell those libraries which server to connect to and tell Hibernate to check the mapping.
3. The **PostgreSQL table and row** provide an existing table and a known result, independently of Java.
4. The **Inventory check** uses those settings to validate the table and read the row.

### Choose versions you can resolve

The course target is Spring Boot `4.2.0` and PostgreSQL `19`. The runnable baseline below uses Spring Boot `4.0.0` and PostgreSQL `18` so the exercise does not depend on the course target artifacts having shipped. The configuration and APIs used here work on both baselines. To use the course targets, change the Maven parent and the PostgreSQL image tag once both are available to you. Use the same Boot parent for the app and tests, and the same PostgreSQL major locally and in CI.

Create `pom.xml`. A Boot **starter** declares the dependencies for a job; Boot’s parent manages their versions. Do not pin Hibernate separately just to make the dependency tree match the course target. An unresolved parent is a build problem, not a Hibernate configuration problem.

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
    <artifactId>inventory</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-jpa</artifactId>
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

Use Maven 3.9 or later and check `mvn -version` before you start. It should report Java 25; it can use a different JDK from your editor. The driver has `runtime` scope because your source code does not import driver classes, but the application needs it when it connects.

### Start the database

Create `compose.yml`. The host uses port `55432`; PostgreSQL inside the container uses `5432`. The named volume retains database files after the container is removed.

```yaml
services:
  db:
    image: postgres:18
    environment:
      POSTGRES_DB: inventory
      POSTGRES_USER: inventory
      POSTGRES_PASSWORD: "${DB_PASSWORD:?Export DB_PASSWORD first}"
    ports:
      - "127.0.0.1:55432:5432"
    volumes:
      - inventory-data:/var/lib/postgresql
      - ./db/init:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "inventory", "-d", "inventory"]
      interval: 2s
      timeout: 3s
      retries: 20

volumes:
  inventory-data: {}
```

Create `db/init/001-stock.sql`. A PostgreSQL **schema** groups named objects inside a database; `public` is the schema this example uses. The primary key makes each stock code unique, and the check constraint rejects negative quantities.

```sql
CREATE TABLE public.stock_item (
    stock_code varchar(32) PRIMARY KEY,
    quantity integer NOT NULL CHECK (quantity >= 0)
);

INSERT INTO public.stock_item (stock_code, quantity)
VALUES ('PEN-01', 12);
```

The image runs this script only when initializing an empty data directory. Editing the SQL or changing `DB_PASSWORD` does not update a table or reset a password in an existing volume. The health check reports whether the server accepts connections, not whether your application can log in or find the row.

Create `src/main/resources/application.yml`. A **data source** is the object Java asks for JDBC connections. `ddl-auto` controls whether Hibernate checks or changes the table definition; `validate` checks the mapping without changing the table.

```yaml
spring:
  datasource:
    url: "jdbc:postgresql://127.0.0.1:55432/inventory"
    username: inventory
    password: "${DB_PASSWORD}"
  jpa:
    hibernate:
      ddl-auto: validate
    open-in-view: false
```

`open-in-view` concerns web applications, so it has no effect on this command-line run. Boot normally enables it in servlet web applications with JPA. It keeps an entity manager available for the request even after a service transaction ends, which can let JSON serialization trigger extra queries. Set it to `false` when you add HTTP endpoints so database reads happen where you deliberately arrange them.

### Add the entity, repository, and runner

Create `StockItem.java`. `@Id` marks the identifier. Putting it on the field tells Hibernate to read and write mapped fields directly. The protected no-argument constructor lets Hibernate instantiate the entity when it reads a row.

```java
package com.example.inventory;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "stock_item", schema = "public")
public class StockItem {

    @Id
    @Column(length = 32)
    private String stockCode;

    @Column(nullable = false)
    private int quantity;

    protected StockItem() {
    }

    public String getStockCode() {
        return stockCode;
    }

    public int getQuantity() {
        return quantity;
    }
}
```

Create `StockItemRepository.java`. The two type arguments identify the entity and the Java type of its identifier.

```java
package com.example.inventory;

import org.springframework.data.jpa.repository.JpaRepository;

public interface StockItemRepository extends JpaRepository<StockItem, String> {
}
```

Create `InventoryProbe.java`. Boot calls an `ApplicationRunner` after it has initialized the **application context**, the container that creates and manages application objects. The constructor makes the repository a required dependency. A missing row fails the check rather than reporting zero units.

```java
package com.example.inventory;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

@Component
public class InventoryProbe implements ApplicationRunner {

    private static final Logger LOGGER = LoggerFactory.getLogger(InventoryProbe.class);

    private final StockItemRepository items;

    public InventoryProbe(StockItemRepository items) {
        this.items = items;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        StockItem item = items.findById("PEN-01")
                .orElseThrow(() -> new IllegalStateException("Missing seed row PEN-01"));

        LOGGER.info("Inventory check: {} has {} units", item.getStockCode(), item.getQuantity());
    }
}
```

Create `InventoryApplication.java`. The runner has finished by the time `SpringApplication.run` returns. Closing the context then is right for a one-shot check, not for a server that must keep accepting requests.

```java
package com.example.inventory;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args).close();
    }
}
```

Run these commands from the project root in the same shell. Look for `Inventory check: PEN-01 has 12 units`.

```bash
export DB_PASSWORD='local-demo-password'
docker compose up -d --wait db
mvn spring-boot:run
```

### Know which scan finds which type

Boot uses the application class’s package and its subpackages as the default search area. For example, `com.example.inventory.model` is inside that area; `com.example.catalog` is not. These are three separate searches: component scanning finds `InventoryProbe`, entity scanning finds `StockItem`, and repository scanning finds `StockItemRepository`. Widening component scanning alone does not widen the other two.

Here is an alternative configuration for an application entry point in the sibling package `com.example.launcher`. It keeps the three searches explicit and uses classes as package markers. Use it instead of `InventoryApplication`, not alongside it as a second entry point.

```java
package com.example.launcher;

import com.example.inventory.InventoryProbe;
import com.example.inventory.StockItem;
import com.example.inventory.StockItemRepository;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.persistence.autoconfigure.EntityScan;
import org.springframework.data.jpa.repository.config.EnableJpaRepositories;

@SpringBootApplication(scanBasePackageClasses = InventoryProbe.class) // Components only.
@EntityScan(basePackageClasses = StockItem.class)
@EnableJpaRepositories(basePackageClasses = StockItemRepository.class)
public class SplitPackageApplication {

    public static void main(String[] args) {
        SpringApplication.run(SplitPackageApplication.class, args).close();
    }
}
```

When the repository is found but the entity is not, repository creation can fail because `StockItem` is not a managed type. When only the repository is outside the search area, the runner instead has no repository bean to inject. Check which search failed before changing package settings.

**Key points**
- Start with a resolvable Boot parent, JDK 25, and a PostgreSQL image you can pull.
- Initialize the table before Java starts, and let Hibernate validate it.
- Use `@EntityScan` for entities and `@EnableJpaRepositories` for repositories outside the defaults.

## Under the Hood

There are two operations to explain: startup builds the mapping and repository once, and a call to `findById` uses them for one transaction. A **transaction** groups database work so it can be committed or rolled back as a unit.

### Startup builds and checks the mapping

`SpringApplication.run` refreshes the application context. During refresh, Spring registers definitions for application components and applicable auto-configurations, then creates the objects they describe. With the starter and settings shown here, `DataSourceAutoConfiguration` supplies a `HikariDataSource`. Boot infers the JDBC driver from the URL, and Hibernate can determine the PostgreSQL **dialect**, its rules for generating SQL for this database, from JDBC metadata.

Spring’s `LocalContainerEntityManagerFactoryBean` hands the managed entity classes, data source, and provider settings to Hibernate through `PersistenceProvider.createContainerEntityManagerFactory`. Hibernate builds a `SessionFactory`, its implementation of JPA’s `EntityManagerFactory`. This factory stores the entity mappings and is shared by lookups for the life of the context.

Hibernate starts with the **logical name**, the name inferred from a Java field or supplied in a mapping annotation. Boot’s default **physical naming strategy**, `PhysicalNamingStrategySnakeCaseImpl`, turns this example’s `stockCode` into the SQL column name `stock_code`. Hibernate validates that resulting name, not the spelling of the Java field. If the table has `sku` instead, startup fails with a missing-column error even though you never wrote `stock_code` in Java.

After the factory is available, `JpaRepositoryFactoryBean` uses `JpaRepositoryFactory` to create a repository backed by `SimpleJpaRepository`. The caller receives a **proxy**, an object that implements the repository interface and adds behavior before and after delegation. The runner is called only after startup succeeds.

### A repository call opens a unit of work

An entity manager maintains a **persistence context**, which tracks the entities it manages by type and identifier. For this lookup, the context is new and lives for the transaction.

```mermaid
sequenceDiagram
    participant Probe as Probe
    participant Repo as Repo
    participant Tx as Tx manager
    participant ORM as Hibernate
    participant Pool as HikariCP
    participant DB as PostgreSQL
    Probe->>Repo: Find PEN-01
    Repo->>Tx: Begin read-only transaction
    Tx->>ORM: Open entity manager and begin transaction
    ORM->>Pool: Borrow JDBC connection
    Pool-->>ORM: Supply connection
    Tx->>Tx: Bind entity manager to the calling thread
    Repo->>ORM: Find StockItem
    ORM->>DB: Select by primary key using the borrowed connection
    DB-->>ORM: Return row
    ORM-->>Repo: Return StockItem
    Repo->>Tx: Complete transaction
    Tx->>ORM: Commit and close
    Repo-->>Probe: Return optional result
```
1. **Probe** calls **Repo**, the repository proxy. The proxy’s `TransactionInterceptor` reads the transaction settings. For the inherited `findById`, read-only comes from `SimpleJpaRepository`’s class-level `@Transactional(readOnly = true)`, not from `application.yml`.
2. **Repo** asks **Tx manager**, a `JpaTransactionManager`, to begin a transaction because the runner has none. **Tx manager** opens a **Hibernate** entity manager and begins the transaction, during which Hibernate obtains a JDBC connection from **HikariCP**. The manager then binds the entity manager to the calling thread through `TransactionSynchronizationManager`.
3. **Repo** delegates to `SimpleJpaRepository.findById`. It calls `EntityManager.find` through a shared entity-manager proxy that routes the call to **Hibernate** on this thread.
4. **Hibernate** checks the persistence context for this identifier. It finds nothing in the new context and uses the transaction’s JDBC connection to send a parameterized primary-key lookup to **PostgreSQL**.
5. **PostgreSQL** returns the row. **Hibernate** fills the mapped fields and returns the `StockItem` to **Repo**.
6. **Repo** asks **Tx manager** to complete the transaction. **Tx manager** commits through **Hibernate**, unbinds and closes the entity manager, and the connection goes back to the pool.
7. **Repo** returns the optional result to **Probe**. The runner can read the already-loaded stock code and quantity without another query.

The read-only flag is a hint, not a write-authorization rule. In this setup Spring sets Hibernate’s flush mode to `MANUAL`. A **flush** sends pending entity changes to the database; manual mode suppresses automatic flushing. It does not forbid explicit SQL. If the connection is in a PostgreSQL read-only transaction, PostgreSQL itself rejects writes to ordinary tables. Those are different mechanisms. Also, if the call joins an existing service transaction, the outer transaction defines the boundary and its settings; `findById` does not turn it into a new read-only transaction.

The calling thread waits for both the connection and the JDBC result. A connection pool reuses connections; it does not run the query on a worker on the caller’s behalf.

### See It Yourself

Use SQL and parameter logging for one local run. Look for a `SELECT` against `public.stock_item` with a `stock_code` predicate, followed by the bound value `PEN-01` and the success message. Do not leave parameter logging enabled in shared environments; it can expose application data.

```bash
mvn spring-boot:run \
  -Dspring-boot.run.arguments='--logging.level.org.hibernate.SQL=DEBUG --logging.level.org.hibernate.orm.jdbc.bind=TRACE'
```

Set breakpoints in `LocalContainerEntityManagerFactoryBean.createNativeEntityManagerFactory` and `JpaTransactionManager.doBegin` to see the difference between building the factory and starting the lookup. To see the provider version actually selected by Maven, run `mvn dependency:tree -Dincludes=org.hibernate.orm:hibernate-core`.

**Key points**
- Hibernate resolves physical names and validates them when it builds the factory.
- The repository proxy manages the transaction around the call, not around the life of the application.
- Spring Data supplies the read-only default for inherited `findById`; it is not a database permission.

## Production Setup and Failure Modes

Follow the first failure. A reachable database can still be the wrong database, and a valid mapping can still read an empty table.

```mermaid
flowchart TD
    Start["Start application"] --> Conn{"Can Java connect?"}
    Conn -->|"No"| Login["Check endpoint and login"]
    Conn -->|"Yes"| Shape{"Does the mapping validate?"}
    Shape -->|"No"| Mapping["Check names and migrations"]
    Shape -->|"Yes"| Lookup["Look up PEN-01"]
    Lookup -->|"Missing"| Seed["Check the row"]
    Lookup -->|"Found"| Pass["Report quantity"]
```
1. **Start application** leads to **Can Java connect?** because Hibernate needs database metadata. On **No**, **Check endpoint and login** from the environment where Java is actually running.
2. On **Yes**, check **Does the mapping validate?** On **No**, **Check names and migrations**. A migration is a versioned database change; verify that the target received the one the mapping expects.
3. On **Yes**, **Look up PEN-01**. If it is **Missing**, **Check the row** in the target database. If it is **Found**, **Report quantity**. Metadata validation never checked the row.

### Fix the address or the mapping, not both at once

`jdbc:postgresql://db:5432/inventory` is wrong for Java running on the host in this exercise: `db` is the service name on the Compose network. `jdbc:postgresql://127.0.0.1:55432/inventory` is right for the host-side process. A refused connection points to the endpoint or server; an authentication failure points to the login. Neither calls for changing an entity.

A missing `stock_code` column points somewhere else. Inspect what Hibernate actually sees. If a legacy table intentionally calls the identifier `sku`, map that name explicitly; if a migration was supposed to create `stock_code`, fix the deployment instead.

```java
package com.example.inventory.legacy;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "stock_item", schema = "public")
public class LegacyStockItem {

    @Id
    @Column(name = "sku", length = 32) // Match the legacy column, not stock_code.
    private String stockCode;

    protected LegacyStockItem() {
    }
}
```

This is an alternative mapping for a legacy schema, not another entity to add to the running example.

### Choose who is allowed to change the schema

The settings below control Hibernate’s schema actions. They do not provision a PostgreSQL server or check that your sample row exists.

| `ddl-auto` | When to use it and what it does |
| --- | --- |
| `validate` | Check existing mappings at startup. Use it with managed schemas when you want startup to fail on mapping mismatches. It issues no schema changes and is not an audit of indexes, constraints, or permissions. |
| `none` | Skip Hibernate’s schema actions, including validation. Use it when another check owns that job or when you deliberately do not want validation on startup. Mapping errors can then surface on first use. |
| `create` | Drop and recreate the mapped schema objects at startup. Use only for a disposable database; a restart can destroy data. |
| `create-drop` | Create as above, then drop mapped objects on normal factory shutdown. Use only for disposable tests; both startup and shutdown can destroy data. |
| `update` | Ask Hibernate to alter an existing schema based on mapping differences. Do not use it as a production migration plan; it cannot infer what a rename means for existing rows or other deployed versions. |

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: update # Wrong for a shared database with controlled changes.
```

Keep `validate` as in the runnable configuration and apply changes first with Flyway or Liquibase, tools that record which migrations have run. Give the migration job permission to change the schema; give the application role only the access it needs at runtime.

Suppose you want to rename `quantity` to `on_hand` during a **rolling deployment**, where old and new instances run at the same time. A direct `RENAME COLUMN` would break the old instances. Use **expand-contract**: add a compatible shape first, move the data and callers, then remove the old shape.

```sql
ALTER TABLE public.stock_item
    ADD COLUMN on_hand integer; -- Expand without breaking old reads or inserts.
```

Keep `quantity` as the source of truth while old writers exist. For example, install a database trigger that copies inserts and updates of `quantity` to `on_hand`, then **backfill**, meaning copy the existing values into the new column in bounded batches. Verify that the columns agree before deploying readers of `on_hand`. Dual-writing in new application code alone would miss writes from old instances.

Switch the write path only after old instances are gone. While `quantity` is still `NOT NULL`, inserts must populate it, even if new code treats `on_hand` as the source of truth. Coordinate the switch with the trigger: for example, replace the old trigger with one that copies `on_hand` to `quantity` before inserts and updates. Keep the columns synchronized for any rollback version that still expects `quantity`. Once nothing needs the old column, enforce the required constraints on `on_hand` and remove `quantity` and the compatibility trigger in a later migration. Test write traffic during the transition: a large backfill can compete with live writes, and even a quick schema change can wait for a table lock.

### Make rollback rules explicit for writes

A **checked exception**, such as `IOException`, is one Java requires the caller to catch or declare. Spring rolls back by default when a `RuntimeException` or `Error` escapes a transactional method, but not just because a checked exception escapes. A write can commit even though the caller receives an exception. For a write operation that must roll back on `IOException`, compare these two annotations on an externally invoked service method:

```text
@Transactional                                      // Wrong if escaping IOException must undo the write.
@Transactional(rollbackFor = IOException.class)      // Right for that checked failure.
```

If you catch the exception and return normally, the proxy cannot apply that rule based on the exception. Spring also supports a project-wide decision through `@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)`; make that choice deliberately rather than assuming it is the default.

### Budget for connection waits

HikariCP’s limit applies to each pool. Assume one pool per application instance in this example. A limit of 10 across four instances can use 40 connections; a fifth instance during a rollout raises that to 50 before migration or administrative sessions. When all connections are borrowed, callers wait and can hit `spring.datasource.hikari.connection-timeout`. That timeout limits borrowing, not SQL execution. Check for slow queries and long transactions before increasing the pool size; a bigger pool can move the wait into PostgreSQL instead of removing it.

**Key points**
- Diagnose endpoint and login, then mapping, then data.
- `create` and `create-drop` can destroy data; use tracked migrations for shared databases.
- Keep old and new versions compatible until a rename is safe to finish.
- Read-only hints and rollback rules do not replace database permissions or an explicit transaction boundary.

## What Hibernate Setup Is NOT

```mermaid
flowchart LR
    Setup["Passing setup check"] --> DB["Needs an existing server"]
    Setup --> API["Leaves an API choice"]
    Setup --> Proof["Proves one read path"]
```
1. A **Passing setup check** **Needs an existing server**. A driver connects to PostgreSQL; it does not start it.
2. A **Passing setup check** **Leaves an API choice**. The configured provider is available whether you use a repository or call JPA directly.
3. A **Passing setup check** **Proves one read path**. It does not prove unrelated operations or behavior under load.

### Not a database installer

Even `create` needs a connection to a running database. Keep server provisioning separate so an unreachable PostgreSQL server is diagnosed as a connection problem, not a missing entity annotation.

### Not a requirement to use repositories

`EntityManager` is the JPA API. A repository is a useful way to avoid writing routine lookup code, not a restriction Hibernate imposes. Choose the API that makes the operation easiest to understand.

### Not proof that the service is ready

Reading `PEN-01` does not prove the application has write privileges, a migration can run safely during a rollout, or the pool can serve peak traffic. Test each of those claims independently. A database substitute does not establish that PostgreSQL accepts your SQL or resolves the same names.

**Key points**
- A driver needs a running database server.
- A repository is one entry point into JPA, not the only one.
- A successful read is specific evidence, not a readiness guarantee.

## Putting It All Together

Run the same mapping against a fresh PostgreSQL instance in CI. A **slice test** starts only the part of the application needed for a particular job. `@DataJpaTest` loads the JPA configuration, entities, and repositories without starting the inventory runner. Testcontainers starts PostgreSQL in Docker and supplies the actual endpoint, so the test needs neither the developer’s database password nor the Compose volume.

```mermaid
flowchart LR
    CI["Maven test"] --> DB["Fresh PostgreSQL container"]
    DB --> SQL["Shared setup SQL"]
    SQL --> Check["JPA test slice validates"]
    Check --> Read["Test asserts 12 units"]
```
1. **Maven test** runs the test class, which uses Testcontainers to start a **Fresh PostgreSQL container**.
2. The **Fresh PostgreSQL container** receives the **Shared setup SQL**, the same file the local database uses.
3. The **JPA test slice validates** the mapping against that initialized database, so a naming or table mismatch fails before the assertion.
4. The **Test asserts 12 units** after calling the repository to read `PEN-01`. This exercises the mapping and PostgreSQL driver rather than only checking that the application context loaded.

Add these entries inside `pom.xml`’s existing `<dependencies>` element. Boot manages the dependency versions.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-jpa-test</artifactId>
    <scope>test</scope>
</dependency>
<dependency>
    <groupId>org.testcontainers</groupId>
    <artifactId>testcontainers-postgresql</artifactId>
    <scope>test</scope>
</dependency>
```

Create `src/test/java/com/example/inventory/StockItemRepositoryTest.java`. `@DynamicPropertySource` supplies the container’s runtime connection settings in place of the host-side settings. `Replace.NONE` makes the intended database explicit. The test starts its container while registering those properties, before Hibernate needs a connection. The file copy keeps the setup SQL in one place.

```java
package com.example.inventory;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.postgresql.PostgreSQLContainer;
import org.testcontainers.utility.MountableFile;

import static org.junit.jupiter.api.Assertions.assertEquals;

@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
class StockItemRepositoryTest {

    private static final PostgreSQLContainer POSTGRES = new PostgreSQLContainer("postgres:18")
            .withCopyFileToContainer(MountableFile.forHostPath("db/init/001-stock.sql"),
                    "/docker-entrypoint-initdb.d/001-stock.sql");

    private final StockItemRepository items;

    @Autowired
    StockItemRepositoryTest(StockItemRepository items) {
        this.items = items;
    }

    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry properties) {
        POSTGRES.start();
        properties.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        properties.add("spring.datasource.username", POSTGRES::getUsername);
        properties.add("spring.datasource.password", POSTGRES::getPassword);
    }

    @Test
    void readsKnownStockItemFromPostgreSql() {
        StockItem item = items.findById("PEN-01").orElseThrow();
        assertEquals(12, item.getQuantity());
    }
}
```

Run `mvn -B test` from the project root on a CI worker with Java 25, Maven 3.9 or later, and Docker available. Testcontainers normally cleans up the container after the test process exits. There is no fixed host port or reused data volume. The slice starts a transaction for the test, which the repository joins, so this test proves the mapping and read work; it does not independently prove that a standalone `findById` opens a read-only transaction.

Once Flyway or Liquibase owns your schema, initialize the test container using those same migrations and add test data separately. Otherwise, the test can pass against a hand-built schema that production never gets. The extra time to start PostgreSQL is worthwhile for this check; ordinary tests for Java logic do not need a database.

For local cleanup, `docker compose down` removes the container but keeps the named volume. Use `docker compose down -v` only when you intend to delete that local database and replay its initialization on the next start.

**Key points**
- Test against fresh PostgreSQL in CI, not a developer’s database or an old Compose volume.
- Run the same schema setup in the test that you expect the deployment to use.
- Verify both startup validation and a known lookup; they catch different failures.
