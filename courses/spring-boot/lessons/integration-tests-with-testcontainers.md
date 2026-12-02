# Integration Tests with Testcontainers

Your reservation service is supposed to reject a second booking for the same seat. The repository test passes: it saves one reservation, saves another for a different seat, and reads both back. Then two requests for seat `A-17` arrive in production. Both succeed because the deployed schema never got the unique constraint.

You add the missing constraint to a Flyway migration, a versioned SQL file that changes the database schema. Now you need a test that starts with an empty PostgreSQL database, runs that migration, and asks the real application to book `A-17` twice. A test that substitutes an in-memory database or creates tables from entity mappings won't tell you whether that migration works.

You could tell every developer to install PostgreSQL and keep a test database ready. That gives you the right database engine, but it leaves you guessing about the starting schema, local port conflicts, and data left over from someone's last run.

Instead, the test starts its own PostgreSQL process in a Docker container. Spring Boot connects to the port Docker assigns, applies the application's migration, and sends both writes through the same repository and transaction code the service uses in production.

**A Testcontainers integration test runs application code against a real dependency that the test controls, with an explicit lifetime for the dependency and an explicit policy for the data inside it.**

## Choose the Boundary You Need

An integration test checks that components agree at a boundary. Here the boundary is the application's write to PostgreSQL. The test needs Spring Data JPA to save the entity, Hibernate to produce SQL, the PostgreSQL JDBC driver to send it, and PostgreSQL to enforce the constraint. JDBC is Java's database access API; the driver implements that API for a particular database.

The example uses `@SpringBootTest` with `webEnvironment = NONE`. It loads the application and its database configuration without starting an HTTP server. If your question is only about a repository query, a `@DataJpaTest` against containerized PostgreSQL can be a smaller test. If your question is whether the API reports duplicate reservations as HTTP `409`, include the HTTP layer. This test doesn't answer that question.

```mermaid
flowchart LR
    T["Reservation test"] --> S["Reservation service"]
    S --> R["JPA repository"]
    R --> P["PostgreSQL"]
    M["Flyway migration"] --> P
```
1. **Reservation test** calls **Reservation service** through Spring, so the test crosses the application's real transaction boundary.
2. **Reservation service** delegates the write to **JPA repository**, which uses Hibernate to turn the entity change into SQL.
3. **JPA repository** reaches **PostgreSQL** through JDBC, so PostgreSQL decides whether the insert is valid.
4. **Flyway migration** creates the table and unique constraint in **PostgreSQL** before the test runs. The test doesn't create a substitute schema.

A test-managed database removes the need for a shared installation, not the need for a Docker-compatible runtime. The JVM still needs access to that runtime, and the runtime needs access to the database image. An image packages the files needed to start a container. Starting a container from it gives the test a running PostgreSQL process with its own database state.

Decide what should fail before writing the test. For this example, removing the unique constraint should let the second write succeed and make the exception assertion fail. An invalid migration should stop the application from starting. Those are useful failures at different stages: one says the schema started but doesn't enforce the rule; the other says it couldn't be installed at all.

**Key points**
- Pick the boundary from the failure you need to catch.
- Use production migrations when the schema is part of the behavior under test.
- Don't start an HTTP server to test a database constraint.

## Build a Test That Proves the Constraint

Use a Maven project with the Spring Boot `4.2.0` parent and Java `25`. Add these dependencies to its `pom.xml`. The Boot parent supplies dependency and plugin management; the test doesn't need separate versions for each Testcontainers module.

```xml
<dependencies>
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
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-test</artifactId>
        <scope>test</scope>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-testcontainers</artifactId>
        <scope>test</scope>
    </dependency>
    <dependency>
        <groupId>org.testcontainers</groupId>
        <artifactId>testcontainers-postgresql</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

`spring-boot-testcontainers` supplies Boot's service-connection support. A service connection tells Boot how to reach a dependency from information provided by a container, rather than from a URL you type into a configuration file. This example lets Spring own the container, so it doesn't need the Testcontainers JUnit Jupiter extension.

For this standalone clean-install example, put the migration in `src/main/resources/db/migration/V1__create_reservation.sql`. For the production repair, leave any already-applied migration unchanged and add a new versioned migration that adds the constraint to the existing table. Account for existing duplicates before adding the constraint, and test that upgrade separately.

```sql
CREATE TABLE reservation (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    seat_code varchar(32) NOT NULL,
    CONSTRAINT uq_reservation_seat UNIQUE (seat_code) -- PostgreSQL owns the rule.
);
```

Set Hibernate to validate the mapped schema in `src/main/resources/application.yml`. Flyway creates the schema; Hibernate checks that it can use the mapped tables and columns. Hibernate's validation is not a proof that the unique constraint exists. The duplicate-write assertion supplies that proof.

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: validate
```

Put each Java type in its own file under `src/main/java/com/example/reservation`. The entry point establishes the package where Boot looks for application components and persistence types.

```java
package com.example.reservation;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ReservationApplication {

    public static void main(String[] args) {
        SpringApplication.run(ReservationApplication.class, args);
    }
}
```

The entity maps the generated identifier and the seat code. It doesn't declare uniqueness as a request for Hibernate to generate a constraint. The migration defines the database rule.

```java
package com.example.reservation;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "reservation")
public class Reservation {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "seat_code", nullable = false, length = 32)
    private String seatCode;

    protected Reservation() {
    }

    public Reservation(String seatCode) {
        this.seatCode = seatCode;
    }
}
```

The repository gives the test a way to count rows for one seat without making assumptions about other fixtures. A fixture is the data a test arranges before it exercises the behavior.

```java
package com.example.reservation;

import org.springframework.data.jpa.repository.JpaRepository;

public interface ReservationRepository extends JpaRepository<Reservation, Long> {

    long countBySeatCode(String seatCode);
}
```

The service owns the transaction: the database either commits a reservation or rolls back the failed write. A flush sends pending changes in the persistence context, where Hibernate tracks entities, to the database. A flush is not a commit. Here `saveAndFlush` gives the test an explicit point by which the insert must have been attempted. With an identity-generated identifier, Hibernate may already issue the insert during `save` to obtain the ID.

```java
package com.example.reservation;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReservationService {

    private final ReservationRepository reservations;

    public ReservationService(ReservationRepository reservations) {
        this.reservations = reservations;
    }

    @Transactional
    public void reserve(String seatCode) {
        reservations.saveAndFlush(new Reservation(seatCode)); // Send SQL before returning.
    }
}
```

Put the container configuration in `src/test/java/com/example/reservation/PostgresTestConfiguration.java`. A Spring bean is an object managed by the application context, the container for the application's configured objects. Declaring `PostgreSQLContainer` as a bean lets Boot start and stop PostgreSQL with that context.

```java
package com.example.reservation;

import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.springframework.context.annotation.Bean;
import org.testcontainers.postgresql.PostgreSQLContainer;

@TestConfiguration(proxyBeanMethods = false)
public class PostgresTestConfiguration {

    @Bean
    @ServiceConnection
    PostgreSQLContainer postgres() {
        return new PostgreSQLContainer("postgres:19"); // Boot owns its lifetime.
    }
}
```

Declare the concrete `PostgreSQLContainer` return type so Boot can identify the kind of service from the bean declaration. No host port is fixed in this code. The tag `postgres:19` selects a major release; use a reviewed patch tag or image digest when you need reproducible CI runs. A digest identifies exact image content, whereas a tag can be moved to another image.

Put the test in `src/test/java/com/example/reservation/ReservationIntegrationTest.java`. The test itself has no `@Transactional` annotation. Each service call therefore gets its own transaction, and the first has committed before the second begins. `23505` is PostgreSQL's SQLSTATE for a unique violation. A SQLSTATE is a machine-readable database error code that doesn't depend on the wording or language of the error message.

```java
package com.example.reservation;

import java.sql.SQLException;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.NONE)
@Import(PostgresTestConfiguration.class)
class ReservationIntegrationTest {

    private final ReservationService service;
    private final ReservationRepository reservations;
    private final JdbcTemplate jdbc;
    private final String seatCode = "IT-" + UUID.randomUUID().toString().substring(0, 24);

    @Autowired
    ReservationIntegrationTest(
            ReservationService service,
            ReservationRepository reservations,
            JdbcTemplate jdbc) {
        this.service = service;
        this.reservations = reservations;
        this.jdbc = jdbc;
    }

    @AfterEach
    void removeFixture() {
        jdbc.update("DELETE FROM reservation WHERE seat_code = ?", seatCode);
    }

    @Test
    void rejectsASecondCommittedReservationForTheSameSeat() {
        service.reserve(seatCode);

        DataIntegrityViolationException failure = assertThrows(
                DataIntegrityViolationException.class,
                () -> service.reserve(seatCode));

        assertThat(failure.getMostSpecificCause()).isInstanceOf(SQLException.class);
        SQLException databaseFailure = (SQLException) failure.getMostSpecificCause();
        assertThat(databaseFailure.getSQLState()).isEqualTo("23505"); // Unique violation.
        assertThat(reservations.countBySeatCode(seatCode)).isEqualTo(1L);
    }
}
```

Run the test with `mvn -Dtest=ReservationIntegrationTest test`. The assertion does not depend on the numeric ID, insertion order, or any other test method. The count also checks that the first transaction's row survives the second transaction's failure.

```mermaid
flowchart TD
    F["Flyway installs schema"] --> W["First reserve call"]
    W --> C["First row commits"]
    C --> D["Second reserve call"]
    D --> U["PostgreSQL returns 23505"]
    U --> R["Failed transaction rolls back"]
    R --> A["Test counts one row"]
    A --> X["Cleanup deletes fixture"]
```
1. **Flyway installs schema** before **First reserve call** so the first write uses the migrated table.
2. **First reserve call** succeeds, and **First row commits** before control returns to the test.
3. **Second reserve call** starts after **First row commits** and passes the same seat code.
4. **PostgreSQL returns 23505** to **Second reserve call** because the unique constraint already covers that seat.
5. When **PostgreSQL returns 23505**, Spring makes sure the **Failed transaction rolls back** instead of trying to continue using it.
6. After **Failed transaction rolls back**, **Test counts one row** using a fresh database operation.
7. After **Test counts one row**, **Cleanup deletes fixture** so the committed row doesn't accumulate across tests. JUnit also runs the cleanup when the assertion fails.

**Key points**
- `@ServiceConnection` replaces a hard-coded JDBC URL for this container.
- Flyway creates the schema; the test verifies behavior that mapping validation doesn't guarantee.
- Assert the database error code and the surviving state.

## Under the Hood

The first important line is `@Import(PostgresTestConfiguration.class)`. It changes the application context that Spring Test builds. The second is `@ServiceConnection`: it changes where Boot gets connection details. Neither annotation opens a connection at the point where you write it. The work starts when JUnit needs the Spring-managed constructor arguments for the test.

```mermaid
sequenceDiagram
    participant Test as JUnit / reservation test
    participant ST as Spring Test
    participant Boot as Boot application context
    participant TC as Testcontainers
    participant Docker as Docker
    participant DB as PostgreSQL
    participant Flyway as Flyway
    participant JPA as Hibernate
    participant JDBC as JDBC driver
    participant Proxy as Service transaction proxy
    participant Service as ReservationService
    participant Repo as Spring Data repository
    Test->>ST: Resolve test constructor arguments
    alt Context cache miss
        ST->>Boot: Load and refresh application context
        Boot->>TC: Start PostgreSQL container bean
        TC->>Docker: Create and start container with a dynamically published port
        Docker->>DB: Launch PostgreSQL via the container entrypoint
        Note over TC,DB: Testcontainers waits for its readiness check to pass
        TC-->>Boot: Container startup completes
        Boot->>Flyway: Initialize migrations
        Flyway->>DB: Apply pending migrations over JDBC
        Flyway-->>Boot: Migration initialization completes
        Boot->>JPA: Bootstrap EntityManagerFactory through Spring ORM
        JPA->>DB: Validate migrated schema over JDBC
        JPA-->>Boot: EntityManagerFactory initialized
        Boot-->>ST: Refreshed application context
    else Context cache hit
        Note over ST: Reuse existing context and container
    end
    ST-->>Test: Supply service, repository, and JdbcTemplate
    Test->>Proxy: First reserve call
    Note over Proxy,DB: The first insert succeeds and its transaction commits
    Proxy-->>Test: Return normally
    Test->>Proxy: Second reserve call
    Note over Proxy: Begin a separate transaction
    Proxy->>Service: Invoke reserve
    Service->>Repo: saveAndFlush
    Repo->>JPA: Persist new entity
    JPA->>JDBC: Execute IDENTITY insert
    JDBC->>DB: Send INSERT
    DB-->>JDBC: Unique violation, SQLSTATE 23505
    JDBC-->>JPA: Throw SQLException
    JPA-->>Repo: Propagate constraint violation
    Repo-->>Service: Throw translated DataIntegrityViolationException
    Service-->>Proxy: Propagate exception
    Note over Proxy: Roll back through JpaTransactionManager
    Proxy-->>Test: Propagate DataIntegrityViolationException
```
1. **Spring Test** resolves the constructor arguments using the application context. It asks **Boot** to load the context only on a cache miss.
2. During context startup, **Boot** starts the imported container bean. **Testcontainers** uses **Docker** to create and start the container with a dynamically published port, then waits for its readiness check. That check does not apply any migrations or guarantee that the test JVM can reach the mapped address.
3. Once the container is running, its effective address is available to Boot's connection details. Boot initializes **Flyway** before initializing the JPA `EntityManagerFactory` through Spring ORM, so **Hibernate** validates the migrated schema.
4. **Spring Test** supplies the service, repository, and `JdbcTemplate` to the test constructor from the refreshed or cached context.
5. Each `reserve` call enters the **Service transaction proxy**, which starts a separate transaction. The first call returns after committing. On the second call, the service invokes the **Spring Data repository**, and **Hibernate** attempts the identity insert through JDBC.
6. **PostgreSQL** reports the unique violation to the **JDBC driver**. The repository proxy translates the propagated persistence failure, and the service transaction proxy rolls back before the test receives `DataIntegrityViolationException`.

### Context Lookup and Container Startup

`@SpringBootTest` registers `SpringExtension` with JUnit Jupiter. Constructor resolution asks Spring's `TestContextManager` for the application context. Spring Test uses `MergedContextConfiguration` as the key for a context cache. The key describes the context, not the method name or the object's fixture fields. Two test classes can share a context if their effective configuration matches. If the match already exists in the current JVM, Spring can inject beans without restarting PostgreSQL or re-running Flyway.

On a cache miss, Boot starts a context with the application configuration and the imported test configuration. Boot uses the `@Bean` method declaration and the `@ServiceConnection` annotation to register connection details for a PostgreSQL container. `JdbcConnectionDetails` describes the JDBC URL and credentials Boot's data source configuration needs. That is preferable to discovering a mapped port in one test and storing it in a static variable that another context might read after the container has stopped.

The `PostgreSQLContainer` bean describes an image, credentials, and a container port. Testcontainers uses a Docker client to find the daemon, obtain the image if needed, and request container creation and startup. Port `5432` inside one container doesn't conflict with port `5432` inside another: the two run in separate container network environments. Docker publishes each to a host-side port, which the client obtains from the container's runtime mapping. The host may not be `localhost` when the daemon is remote.

The JUnit worker that asked Spring for the context cannot enter the test method until startup completes. PostgreSQL runs in its own process, not as a Java thread. The container start call waits for readiness because a daemon reporting that a process is running doesn't tell you whether the database accepts client work. Don't replace that wait with a fixed sleep: the necessary time changes with image pulls, disk speed, and CPU contention.

### Schema Setup and the Write Path

Boot configures the `DataSource`, the Java interface the application uses to obtain JDBC connections. The usual pool with the JPA starter here is HikariCP. A pool holds and lends database connections so callers don't have to establish a new connection for each operation. Flyway connects to the database, checks its schema history, and applies migrations that haven't been recorded. The history resides in PostgreSQL, not in the JVM's Spring context cache.

Boot arranges for database initialization to precede creation of the JPA `EntityManagerFactory`. Hibernate reads entity and mapping metadata and checks the schema against it because `ddl-auto` is `validate`. An invalid `CREATE TABLE` fails in Flyway. A mismatched mapped column can fail later in Hibernate validation. A missing unique constraint can pass both and fail only in the test body. Find the failing phase before changing the configuration.

At runtime, the service bean is called through a Spring proxy, an object that intercepts calls to add behavior before and after the target method. `TransactionInterceptor` invokes the transaction machinery around `reserve`, and `JpaTransactionManager` manages the JPA transaction. The entity manager for that transaction is bound to the calling thread. The ordinary JPA work in this example runs on the test caller's thread; it isn't sent to a background worker by `@Transactional`.

Spring Data's `SimpleJpaRepository.saveAndFlush` saves the new entity and flushes the persistence context. For a new entity, the save path calls `EntityManager.persist`. Hibernate issues the insert, asking for the database-generated ID. PostgreSQL enforces `uq_reservation_seat` using the unique index that supports the constraint. The duplicate insert is rejected by the database, not by a Java lookup before the write.

The JDBC driver reports the PostgreSQL error. Hibernate represents the integrity failure as a persistence exception, and Spring's repository exception translation exposes `DataIntegrityViolationException`. That exception is unchecked, so the service transaction rolls back by default. The first committed row remains because it belongs to a different transaction. On context shutdown, Boot stops the container after dependent application beans are destroyed, allowing the pool to close while PostgreSQL is still available.

### See It Yourself

Run the one test with Testcontainers logging, Hibernate SQL logging, and the Spring Test context-cache logger enabled:

```bash
mvn -Dtest=ReservationIntegrationTest \
  -Dlogging.level.org.testcontainers=DEBUG \
  -Dlogging.level.org.hibernate.SQL=DEBUG \
  -Dlogging.level.org.springframework.test.context.cache=DEBUG \
  test
```

Look for container readiness before Flyway migration messages, then look for both insert attempts in Hibernate's SQL log. The SQL log shows statements attempted, not whether they committed. Set breakpoints in `SimpleJpaRepository.saveAndFlush` and `JpaTransactionManager.doRollback` to distinguish the write path from the failed transaction's cleanup. To see a cache hit, run two test classes with matching context configuration in the same JVM; two separate Maven invocations won't demonstrate it.

**Key points**
- The context cache is keyed by configuration, not by test method.
- Container readiness, schema migration, and Hibernate validation are separate startup steps.
- The duplicate is rejected inside PostgreSQL; Spring translates the failure and rolls back.

## Keep the Suite Predictable Under Load

A container that is safe to share isn't necessarily a database that is safe to share without rules. Spring's context cache keeps the application and its dependency running. It doesn't reset the rows in that dependency. If a test commits data, another test using the same database can observe it.

```mermaid
flowchart TD
    C["Cached context"] --> P["One running Postgres"]
    P --> A["Test books its own seat"]
    P --> B["Other test books its own seat"]
    A --> D["Delete only owned rows"]
    B --> D
```
1. **Cached context** keeps **One running Postgres** available across tests that use the same context configuration.
2. With **One running Postgres**, **Test books its own seat** instead of choosing a value another test might already have committed.
3. With **One running Postgres**, **Other test books its own seat** using the same fixture rule, so it doesn't need to know which test started first.
4. **Test books its own seat** and then follows **Delete only owned rows**, removing just the rows it created.
5. **Other test books its own seat** and also follows **Delete only owned rows**, without deleting the first test's fixture or asserting a global row count.

### Match Cleanup to the Transaction Boundary

For repository tests that do everything in one test-managed transaction, rolling back at the end can be enough. A test-managed transaction is started by Spring Test around the test method, rather than by the application's service. Don't add one to this test just to avoid cleanup: with the usual transaction propagation, both service calls join the outer transaction. The first write hasn't committed when the second starts. After PostgreSQL rejects the second write, that transaction can't do ordinary SQL work until it rolls back.

For committed writes, delete by the fixture key, as `removeFixture` does. The wrong and right cleanup statements differ in scope, not just in speed:

```sql
DELETE FROM reservation; -- Wrong in a shared database: deletes other fixtures.
DELETE FROM reservation WHERE seat_code = 'A-17'; -- Right only for the test that owns this key.
```

In Java, bind the owned key as a parameter rather than hard-coding `A-17`. If each test has an exclusive database, a whole-table reset can be appropriate. In a shared database, a reset can remove another test's rows between its action and assertion. If the feature changes database-wide settings or takes locks that affect other tests, give the scenario its own database or run it in isolation; distinct fixture keys won't isolate it.

### Match Container Lifetime to Context Lifetime

A common mistake is mixing ownership models. The following is a complete example of the JUnit-managed variant. It uses the additional test dependency `org.testcontainers:testcontainers-junit-jupiter`. Keep it out of the runnable suite if you use the imported, Spring-managed configuration instead.

```java
package com.example.reservation;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

@Testcontainers
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.NONE)
class ClassScopedPostgresTest {

    @Container
    @ServiceConnection
    static final PostgreSQLContainer POSTGRES =
            new PostgreSQLContainer("postgres:19"); // JUnit stops it after this class.

    @Test
    void startsWithPostgres() {
    }
}
```

This variant can work for a class whose context doesn't outlive its container. The failure appears when several test classes share a JUnit-managed container declaration and a cacheable Spring configuration. JUnit stops the container at the class boundary; Spring can retain an application context and pool pointing to the old mapped port. A later class can start a container on a different port and still receive the old context. That's how you get connection failures that only appear when the suite runs together.

The right choice for context reuse here is the `@Bean @ServiceConnection` declaration in `PostgresTestConfiguration`. Its lifetime matches the consumers. Don't add `@DirtiesContext` everywhere to compensate for mismatched ownership. That annotation tells Spring Test to close and discard a context; using it routinely trades the connection failure for repeated application startup, migration, and pool creation.

### Budget for Cold Starts and Parallelism

A cold run includes image retrieval, database initialization, migrations, and application startup. A warm Docker image cache can remove retrieval time, but it doesn't remove the rest. Reusing a Spring context in one JVM is different from asking Docker to keep a database alive across test runs. Keep cross-run container reuse out of CI unless your environment explicitly manages its state and lifetime; a previous job's database isn't a clean starting point.

Each distinct context that imports this configuration can start another PostgreSQL container. Separate Maven test JVMs also have separate context caches. If workers run on one machine, those contexts and databases compete for CPU, disk, and memory; each pool can add database connections. Under contention, readiness timeouts and slow migrations can look like intermittent application failures. Check daemon access with `docker info`, inspect startup logs, and compare a single-worker run before extending timeouts. Limit parallelism based on the runner's capacity, not just the number of tests.

**Key points**
- Context reuse doesn't imply data isolation; clean up committed rows explicitly.
- Give the container and the consumers of its address the same owner.
- Diagnose image, database, and application startup separately before increasing parallelism.

## What Testcontainers Is NOT

```mermaid
flowchart TD
    Q["Question to answer"] --> J["Pure Java rule"]
    Q --> P["Postgres behavior"]
    Q --> R["Production behavior"]
    J --> U["Use a unit test"]
    P --> I["Use a container test"]
    R --> E["Use a representative environment"]
```
1. Start with **Question to answer**, not with a decision to use Docker.
2. If **Question to answer** is about a **Pure Java rule**, choose that branch because the rule doesn't depend on database behavior.
3. If **Question to answer** is about **Postgres behavior**, choose that branch because the engine must execute the relevant SQL or constraint.
4. If **Question to answer** is about **Production behavior**, choose that branch because the deployment, load, or failure mode is part of the question.
5. For a **Pure Java rule**, **Use a unit test** that runs the code directly without paying for a Spring context or database.
6. For **Postgres behavior**, **Use a container test** with the real engine and enough application code to reach it.
7. For **Production behavior**, **Use a representative environment** with the settings, topology, and workload needed to reproduce that behavior.

### Not a Replacement for Unit Tests

A rule like “blank seat codes are invalid” can be checked directly in the Java code that owns the rule. Starting PostgreSQL adds no information to that check. Keep the container test for cases where a fake dependency would decide the outcome for you: a database constraint, a PostgreSQL-specific query, or a migration.

### Not a Production Replica

The image gives you a PostgreSQL engine, not your production configuration. It doesn't reproduce managed-service permissions, replicas, disk limits, backup behavior, or the amount of data that makes a query expensive. A query that works with a few rows may take a different plan with production data. Treat this test as evidence about SQL and transaction behavior, not throughput or capacity.

### Not an Automatic Upgrade Test

The example migrates an empty database. It doesn't prove that the same migration succeeds with existing customer data or within an acceptable maintenance window. To test an upgrade, bring a real earlier schema to the previous version, insert representative historical rows, apply the new migrations, and check that the expected data and invariants survive. Keep that scenario separate from clean-install coverage so a failure tells you which path broke.

**Key points**
- Unit tests are the better fit when the dependency can't change the answer.
- A real database engine is not the same as a production environment.
- An empty-schema migration test doesn't prove upgrades are safe.

## Putting It All Together

Start with one test that proves something you couldn't prove with a mock. The reservation test starts PostgreSQL, installs the same SQL the application ships, commits one reservation, then confirms that a duplicate fails for the right reason. The fixture key, the constraint, and the transaction boundary each have a single owner. You can tell which one failed without reading the whole suite.

```mermaid
flowchart LR
    Q["Duplicate booking risk"] --> S["Migrate real schema"]
    S --> W["Exercise service twice"]
    W --> E["Assert SQLSTATE and row count"]
    E --> C["Clean up owned fixture"]
```
1. **Duplicate booking risk** tells you to **Migrate real schema**, because the check depends on the deployed constraint being present.
2. After **Migrate real schema**, **Exercise service twice** with one seat code so the test crosses the application's write boundary.
3. After **Exercise service twice**, **Assert SQLSTATE and row count** to prove the database rejected the duplicate and kept the first booking.
4. Once you **Assert SQLSTATE and row count**, **Clean up owned fixture** so a future run starts without relying on test order.

When the test fails, start with the stage that failed. Before migrations, check the daemon, image, or readiness. During initialization, separate Flyway's schema change from Hibernate's mapping check. In the test body, inspect whether the first call committed and whether the second reached PostgreSQL. If the test passes alone but fails with its neighbors, inspect fixture ownership and container lifetime before touching timeouts.

If the production incident involved simultaneous requests, add a separate concurrency test. Give each caller its own transaction, coordinate their start, and wait for both outcomes before checking the database. The sequential test here proves that the constraint rejects a duplicate across committed transactions. It doesn't tell you how long a concurrent writer waits on a lock or how the application handles that wait.

**Key points**
- Verify the database behavior and the state it leaves behind.
- Reuse a context when it saves startup work, not as a substitute for an isolation policy.
- Add concurrent, upgrade, or HTTP coverage only when it answers a different question.
