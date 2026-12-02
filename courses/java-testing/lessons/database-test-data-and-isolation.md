# Database Test Data and Isolation

The checkout team had a green test for saving a reservation. It saved two units, looked up the reservation by ID, and found two units. But the lookup returned the same Java object the test had just saved. PostgreSQL had not been asked to write or read the row.

The team changed the test to send the insert to PostgreSQL and read the row back. It did both inside a transaction, a unit of database work. The test ended with a rollback, which discarded the changes.

Then the team tested a different promise: when the checkout service reports success, can the next caller see the reservation? That test let the service commit, which made the row visible to a separate transaction.

Both tests could safely share one PostgreSQL instance. Each created only the rows it needed, and the commit test removed only the rows it owned. Neither needed to empty the table before running.

**Database test isolation means arranging a test’s data, transaction boundaries, and cleanup so its result does not depend on what another test ran, wrote, or left behind.**

## Choose the Boundary You Need to Prove

Checkout may retry a request after losing the response. The database must accept `checkout-42` at two different stores but reject a second `checkout-42` at the same store. A uniqueness constraint enforces that rule by preventing two rows from having the same pair of store ID and request key. In the code, `scope_id` is the store ID, not a column added for tests.

A fixture is the starting data for one case. The rejection case needs one existing reservation and a second attempted insert at the same store. The acceptance case needs two stores with the same key. Keep the key readable and generate fresh store IDs so an unrelated test cannot supply the duplicate by accident.

```mermaid
flowchart TD
    Q["Choose the effect to observe"] --> S["Stored row or immediate rule"]
    Q --> C["Commit outcome"]
    Q --> V["Visibility to another transaction"]
    S --> F["Execute SQL and roll back"]
    C --> K["Attempt commit inside the assertion"]
    V --> R["Commit and read separately"]
```
1. **Choose the effect to observe** before choosing a Spring annotation.
2. For a **Stored row or immediate rule**, **Execute SQL and roll back**. PostgreSQL checks this lesson’s uniqueness constraint during the insert.
3. For a **Commit outcome**, **Attempt commit inside the assertion**. Some rules are deferred, meaning PostgreSQL can postpone their checks until the transaction ends.
4. For **Visibility to another transaction**, **Commit and read separately**. Reading your own uncommitted work does not establish what another caller can see.

Use Java 25, Maven 3.9+, and a running Docker engine. This example targets the course’s Spring Boot `4.2.0` and PostgreSQL `19` versions. Before building, check that Maven can resolve the parent and that `docker pull postgres:19` succeeds. If either is unavailable, check your repository or registry access and the release status. Use an available, supported baseline if you need to run the exercise earlier; don’t treat a version-resolution failure as a test failure.

`pom.xml`:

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
    <artifactId>database-isolation</artifactId>
    <version>1.0.0-SNAPSHOT</version>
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
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-jpa-test</artifactId>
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
</project>
```

Put the next two files in `src/test/resources`. The SQL creates the schema: the tables and rules the tests use. The second table is a teaching fixture for a foreign key, a rule that requires each receipt to reference an existing reservation. It does not change the checkout uniqueness rule.

`src/test/resources/schema.sql`:

```sql
CREATE TABLE reservations (
    id uuid PRIMARY KEY,
    scope_id uuid NOT NULL,
    request_key varchar(80) NOT NULL,
    units integer NOT NULL CHECK (units > 0),
    CONSTRAINT reservations_scope_request_unique UNIQUE (scope_id, request_key)
);

CREATE TABLE reservation_receipts (
    id uuid PRIMARY KEY,
    reservation_id uuid NOT NULL,
    CONSTRAINT receipt_reservation_fk FOREIGN KEY (reservation_id)
        REFERENCES reservations (id) DEFERRABLE INITIALLY DEFERRED
);
```

`src/test/resources/application.yml`:

```yaml
spring:
  sql:
    init:
      mode: always
  jpa:
    hibernate:
      ddl-auto: validate
```

`mode: always` runs the SQL initializer for PostgreSQL. `ddl-auto: validate` tells Hibernate to check its table mapping rather than create the tables. If your application already has versioned schema changes, run those migrations instead of keeping a second copy of the production schema in `schema.sql`.

**Key points**
- Use two fixtures to prove that uniqueness applies to the pair, not the request key alone.
- Executing an insert, attempting a commit, and reading from another transaction answer different questions.
- Match the test database to the rules the application relies on.

## Build the PostgreSQL Data Slice

A data slice loads the database-related parts of the application without starting the HTTP server or loading ordinary service beans. Put these declarations in `src/main/java/com/example/reservations`, one file per type. Jakarta Persistence maps `Reservation`, an entity with a database identity, to the table. Spring Data JPA supplies the repository implementation.

```java
package com.example.reservations;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ReservationsApplication {
    public static void main(String[] args) {
        SpringApplication.run(ReservationsApplication.class, args);
    }
}
```

```java
package com.example.reservations;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.util.UUID;

@Entity
@Table(name = "reservations")
public class Reservation {
    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    @Column(name = "scope_id", nullable = false)
    private UUID scopeId;

    @Column(name = "request_key", nullable = false, length = 80)
    private String requestKey;

    @Column(nullable = false)
    private int units;

    protected Reservation() {
    }

    public Reservation(UUID scopeId, String requestKey, int units) {
        this.scopeId = scopeId;
        this.requestKey = requestKey;
        this.units = units;
    }

    public UUID getId() {
        return id;
    }

    public int getUnits() {
        return units;
    }
}
```

```java
package com.example.reservations;

import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;

public interface ReservationRepository extends JpaRepository<Reservation, UUID> {
}
```

Put the remaining Java types under `src/test/java/com/example/reservations` unless noted. `@ServiceConnection` gives Spring Boot the connection details for the container. Boot starts and stops the container bean with its application context, the set of beans built for a test configuration. Methods that reuse a context reuse its container; they do not get fresh tables.

```java
package com.example.reservations;

import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.springframework.context.annotation.Bean;
import org.testcontainers.postgresql.PostgreSQLContainer;

@TestConfiguration(proxyBeanMethods = false)
class DatabaseTestConfiguration {
    @Bean
    @ServiceConnection
    PostgreSQLContainer postgres() {
        return new PostgreSQLContainer("postgres:19");
    }
}
```

In `@DataJpaTest`, explicitly import the test configuration and set `replace = NONE`. The first makes the PostgreSQL connection available to the slice; the second disables test database replacement. If a slice is still on H2, check both whether the intended connection was configured and whether test database auto-configuration replaced the data source. Read the JDBC URL from the running slice rather than inferring the database from the dependencies.

Hibernate keeps managed entities, objects it tracks for database work, in a persistence context. The weak method below normally passes: `findById` returns the same object, so it proves Java identity, not database storage. It has no `@Test` annotation. The correct read-back test **flushes first**, sending pending SQL to PostgreSQL, **then clears** managed state. Clearing first can discard changes Hibernate has not sent.

```mermaid
flowchart LR
    S["Save reservation"] --> F["Flush insert"]
    F --> C["Clear managed objects"]
    C --> R["Read stored row"]
    S --> W["Find without clearing"]
    W --> M["Same managed object"]
```
1. **Save reservation** gives Hibernate an object to track. With this UUID mapping, an assigned ID does not show that the insert ran.
2. **Flush insert** sends the pending insert to PostgreSQL without committing it. Then **Clear managed objects** removes the in-memory entries that could satisfy a lookup.
3. **Read stored row** now exercises SQL and mapping in this example.
4. **Find without clearing** takes the other path: **Same managed object** can satisfy the lookup even when there is no stored row yet.

```java
package com.example.reservations;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase.Replace.NONE;

import jakarta.persistence.EntityManager;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.postgresql.util.PSQLException;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase;
import org.springframework.context.annotation.Import;
import org.springframework.dao.DataIntegrityViolationException;

@DataJpaTest
@AutoConfigureTestDatabase(replace = NONE)
@Import(DatabaseTestConfiguration.class)
class ReservationRollbackTest {
    private final ReservationRepository reservations;
    private final EntityManager entityManager;
    private final UUID store = UUID.randomUUID();

    @Autowired
    ReservationRollbackTest(ReservationRepository reservations, EntityManager entityManager) {
        this.reservations = reservations;
        this.entityManager = entityManager;
    }

    void cacheOnlyExample() {
        var saved = reservations.save(new Reservation(store, "checkout-42", 2));
        var found = reservations.findById(saved.getId()).orElseThrow();
        assertThat(found).isSameAs(saved); // Java identity, not storage.
    }

    @Test
    void readsFlushedRow() {
        var saved = reservations.save(new Reservation(store, "checkout-42", 2));
        reservations.flush(); // Send the insert before clearing.
        entityManager.clear();

        assertThat(reservations.findById(saved.getId()).orElseThrow().getUnits())
                .isEqualTo(2);
    }

    @Test
    void acceptsSameKeyAtDifferentStores() {
        var first = reservations.save(new Reservation(store, "checkout-42", 2));
        var second = reservations.save(new Reservation(UUID.randomUUID(), "checkout-42", 1));
        reservations.flush(); // A globally unique request key would fail here.
        entityManager.clear();

        assertThat(reservations.findById(first.getId()).orElseThrow().getUnits()).isEqualTo(2);
        assertThat(reservations.findById(second.getId()).orElseThrow().getUnits()).isEqualTo(1);
    }

    @Test
    void rejectsSameKeyAtSameStore() {
        reservations.saveAndFlush(new Reservation(store, "checkout-42", 2));

        assertThatThrownBy(() ->
                reservations.saveAndFlush(new Reservation(store, "checkout-42", 1)))
                .isInstanceOfSatisfying(DataIntegrityViolationException.class, failure ->
                        assertThat(failure.getMostSpecificCause())
                                .isInstanceOfSatisfying(PSQLException.class, sql -> {
                                    assertThat(sql.getSQLState()).isEqualTo("23505");
                                    assertThat(sql.getServerErrorMessage().getConstraint())
                                            .isEqualTo("reservations_scope_request_unique");
                                }));
    }
}
```

A SQLSTATE is a standard-format database error code. PostgreSQL uses `23505` for a unique violation; its JDBC driver exposes the server’s constraint name through `PSQLException`. Matching both guards against passing on the wrong uniqueness rule. After the rejected statement, leave the failed transaction for Spring to roll back. Do not try to run another query in it.

**Key points**
- Import the container configuration and explicitly keep its PostgreSQL data source.
- Flush first, clear second, then read when testing stored data through JPA.
- Prove both halves of uniqueness and identify the constraint that rejected the duplicate.

## Under the Hood

Startup and test execution have different jobs. At startup, Boot uses the container’s connection details to build a JDBC `DataSource`, the source of database connections. It runs the SQL initializer before JPA builds its `EntityManagerFactory`. Hibernate validates the mapping as it builds that factory, and Spring Data builds a repository proxy, an object that intercepts calls before forwarding repository operations. These steps prepare infrastructure, not one fixture per test.

```mermaid
sequenceDiagram
    participant J as JUnit Jupiter
    participant S as Spring
    participant T as Test code
    participant R as Repo
    participant H as Hibernate
    participant D as Postgres
    J->>S: SpringExtension.beforeEach
    S->>H: Begin JPA transaction
    J->>T: Run setup and test method
    T->>R: Save reservation
    R->>H: Persist entity
    T->>R: Flush
    R->>H: Flush queued changes
    H->>D: INSERT reservation
    T->>H: Clear managed state via EntityManager
    T->>R: Find by ID
    R->>H: Find entity
    H->>D: SELECT reservation
    D-->>H: Return row
    J->>T: Run @AfterEach callbacks, if any
    J->>S: SpringExtension.afterEach
    S->>H: Roll back transaction
    H->>D: ROLLBACK
```
1. **JUnit Jupiter** calls **Spring**’s `SpringExtension.beforeEach`. The extension calls `TestContextManager.beforeTestMethod`, which invokes `TransactionalTestExecutionListener`. The listener finds the transaction annotation supplied by `@DataJpaTest` and starts a test-managed transaction before `@BeforeEach`.
2. **Spring** uses `JpaTransactionManager` to begin the transaction in **Hibernate** through JPA. It binds the `EntityManager` to the current thread via `TransactionSynchronizationManager`, keyed by the `EntityManagerFactory`. Repository calls on that thread can join the transaction.
3. **Test code** calls **Repo**. `SimpleJpaRepository.save` recognizes a new entity and calls `EntityManager.persist`. **Hibernate** assigns the UUID, tracks the object by its identity, and queues the insert in its `ActionQueue`.
4. **Test code** calls **Repo** to flush. `SimpleJpaRepository.flush` calls `EntityManager.flush`. **Hibernate** executes the queued `INSERT` over the transaction’s JDBC connection. **Postgres** checks immediate constraints now, but the row is still uncommitted.
5. **Test code** calls `EntityManager.clear` to remove managed state from **Hibernate**. This does not undo SQL already executed.
6. **Test code** calls **Repo** again. `SimpleJpaRepository.findById` calls `EntityManager.find`. With neither a managed instance nor a second-level entity cache in this example, **Hibernate** sends a `SELECT` to **Postgres**. **Postgres** returns the row for Hibernate to map.
7. After any `@AfterEach` callbacks, **JUnit Jupiter** calls `SpringExtension.afterEach`. The listener ends the still-active test-managed transaction. By default, `JpaTransactionManager` requests rollback through **Hibernate**. JDBC carries that request to **Postgres**, which discards the change. Spring releases the thread-bound resources.

At PostgreSQL’s default `READ COMMITTED` isolation level, an ordinary `SELECT` sees rows committed before that statement began, plus its own transaction’s earlier writes. An HTTP handler running on a real server thread has a different transaction when it reads the database. If `@BeforeEach` inserts a fixture into the test transaction, even a flush will not let the handler see it. A test that invokes a handler on the test thread can hide this distinction.

For a real HTTP test, leave the test nontransactional, insert fixtures in a short transaction that finishes before sending the request, and delete owned rows afterward. If you need to start in a test transaction, end it explicitly before sending the request. The next section shows that operation. Neither a rollback on the test thread nor a second transaction started with `REQUIRES_NEW` can make an uncommitted outer fixture visible to the handler.

### See It Yourself

Add these levels to the test `application.yml`:

```yaml
logging:
  level:
    org.springframework.test.context.transaction: DEBUG
    org.springframework.orm.jpa.JpaTransactionManager: DEBUG
    org.hibernate.SQL: DEBUG
```

```bash
mvn '-Dtest=ReservationRollbackTest#readsFlushedRow' test
```

Look for the transaction start, an `INSERT` at flush, a `SELECT` after clear, and rollback. Break at `SimpleJpaRepository.save` and `SimpleJpaRepository.flush` to see that the ID is available before the insert. To check the HTTP boundary, break in fixture setup and in the real handler: compare the threads, and check whether fixture setup committed before the handler queried.

**Key points**
- Context startup builds shared infrastructure; the listener starts a transaction for each transactional test.
- A generated ID, a flushed row, and a committed row are three different observations.
- A real HTTP request cannot read fixtures still uncommitted on the test thread.

## Test Commit and Contention Explicitly

Use `TestTransaction` to control the transaction Spring started for a test. `flagForCommit()` changes how it will end; `end()` actually ends it. `@Commit` and `@Rollback(false)` instead request commit after the test method and its `@AfterEach` callbacks, but before any `@AfterTransaction` callbacks. Use those when no assertion needs to observe commit inside the method. For observable commit failures or fixtures that must be visible before the method proceeds, use `TestTransaction`. To skip the test transaction for one slice method, use `@Transactional(propagation = Propagation.NOT_SUPPORTED)`.

The receipt foreign key is initially deferred. This test leaves its parent row missing on purpose. `saveAndFlush` succeeds; PostgreSQL checks the foreign key when the test attempts commit. The assertion walks the cause chain because a commit failure passes through transaction handling rather than the repository method that flushed the insert.

```java
package com.example.reservations;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;
import static org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase.Replace.NONE;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.postgresql.util.PSQLException;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase;
import org.springframework.context.annotation.Import;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.test.context.transaction.TestTransaction;

@Entity
@Table(name = "reservation_receipts")
class ReservationReceipt {
    @Id
    private UUID id;

    @Column(name = "reservation_id", nullable = false)
    private UUID reservationId;

    protected ReservationReceipt() {
    }

    ReservationReceipt(UUID reservationId) {
        this.id = UUID.randomUUID();
        this.reservationId = reservationId;
    }
}

interface ReceiptRepository extends JpaRepository<ReservationReceipt, UUID> {
}

@DataJpaTest
@AutoConfigureTestDatabase(replace = NONE)
@Import(DatabaseTestConfiguration.class)
class DeferredConstraintTest {
    private final ReceiptRepository receipts;

    @Autowired
    DeferredConstraintTest(ReceiptRepository receipts) {
        this.receipts = receipts;
    }

    @Test
    void flushSucceedsButCommitRejectsMissingReservation() {
        receipts.saveAndFlush(new ReservationReceipt(UUID.randomUUID()));
        TestTransaction.flagForCommit();
        var failure = catchThrowable(TestTransaction::end); // Check happens at commit.

        assertThat(failure).isNotNull();
        while (failure != null && !(failure instanceof PSQLException)) {
            failure = failure.getCause();
        }
        assertThat(failure).isInstanceOfSatisfying(PSQLException.class, sql -> {
            assertThat(sql.getSQLState()).isEqualTo("23503");
            assertThat(sql.getServerErrorMessage().getConstraint())
                    .isEqualTo("receipt_reservation_fk");
        });
    }
}
```

Put `ReservationService` with the production types. When the service proxy starts a transaction, it commits before returning the ID to the caller. If the method joins an existing transaction, that transaction’s owner controls when it commits. The explicit flush makes a duplicate surface through repository exception translation; it does not move commit into the method body.

```java
package com.example.reservations;

import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReservationService {
    private final ReservationRepository reservations;

    public ReservationService(ReservationRepository reservations) {
        this.reservations = reservations;
    }

    @Transactional
    public UUID reserve(UUID store, String requestKey, int units) {
        return reservations.saveAndFlush(new Reservation(store, requestKey, units)).getId();
    }
}
```

For two competing callers, give each a thread and let both signal readiness before releasing a shared start gate. This test does not predict which caller wins. It checks each result: one caller receives its reservation ID, and the other receives the expected duplicate error. A start gate coordinates the calls; it does not guarantee that the loser waits on a database lock.

```mermaid
sequenceDiagram
    participant T as Test
    participant A as Caller A
    participant B as Caller B
    participant D as Postgres
    A->>T: Ready at gate
    B->>T: Ready at gate
    T-->>A: Release gate
    T-->>B: Release gate
    A->>D: Insert and commit
    B->>D: Insert same key
    D-->>A: Commit succeeds
    D-->>B: Unique violation
    T->>D: Read winner then clean up
```
1. **Caller A** and **Caller B** each tell **Test** they are ready. Neither calls the service before the gate opens.
2. **Test** releases both callers. Each calls the service proxy from its own thread and gets its own transaction.
3. In the pictured outcome, **Caller A** inserts and commits at **Postgres**. **Caller B** inserts the same key and gets a unique violation. If B arrives while A’s insert is uncommitted, PostgreSQL can wait for A’s outcome. Either caller can win in the actual test.
4. **Test** collects both results, reads the winner from **Postgres** in a separate transaction, and deletes its owned rows after the workers finish.

```java
package com.example.reservations;

import static java.util.concurrent.TimeUnit.SECONDS;
import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.postgresql.util.PSQLException;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.NONE)
@Import(DatabaseTestConfiguration.class)
class ReservationCommitTest {
    private final ReservationService service;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final UUID store = UUID.randomUUID();

    @Autowired
    ReservationCommitTest(ReservationService service, JdbcTemplate jdbc,
            PlatformTransactionManager manager) {
        this.service = service;
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
    }

    @Test
    void twoCallersObserveOneSuccessAndOneDuplicate() throws Exception {
        var ready = new CountDownLatch(2);
        var start = new CountDownLatch(1);

        try (var workers = Executors.newFixedThreadPool(2)) {
            var first = workers.submit(() -> attempt(ready, start, 2));
            var second = workers.submit(() -> attempt(ready, start, 3));
            try {
                assertThat(ready.await(10, SECONDS)).isTrue();
            } finally {
                start.countDown(); // Release workers even if readiness fails.
            }

            var outcomes = List.of(first.get(10, SECONDS), second.get(10, SECONDS));
            var winners = outcomes.stream().filter(result -> result.id() != null).toList();
            var losers = outcomes.stream().filter(result -> result.rejection() != null).toList();
            assertThat(winners).hasSize(1);
            assertThat(losers).hasSize(1);
            var winner = winners.getFirst();

            assertThat(losers.getFirst().rejection().getMostSpecificCause())
                    .isInstanceOfSatisfying(PSQLException.class, sql -> {
                        assertThat(sql.getSQLState()).isEqualTo("23505");
                        assertThat(sql.getServerErrorMessage().getConstraint())
                                .isEqualTo("reservations_scope_request_unique");
                    });

            var units = transactions.execute(status -> jdbc.queryForObject(
                    "SELECT units FROM reservations WHERE scope_id = ? AND request_key = ? AND id = ?",
                    Integer.class, store, "checkout-42", winner.id()));
            assertThat(units).isEqualTo(winner.units());
        }
    }

    private Attempt attempt(CountDownLatch ready, CountDownLatch start, int units)
            throws InterruptedException {
        ready.countDown();
        if (!start.await(10, SECONDS)) {
            throw new IllegalStateException("Start gate did not open");
        }
        try {
            return new Attempt(service.reserve(store, "checkout-42", units), units, null);
        } catch (DataIntegrityViolationException failure) {
            return new Attempt(null, units, failure);
        }
    }

    @AfterEach
    void removeOwnedRows() {
        transactions.executeWithoutResult(status ->
                jdbc.update("DELETE FROM reservations WHERE scope_id = ?", store));
    }

    private record Attempt(UUID id, int units, DataIntegrityViolationException rejection) {
    }
}
```

`TransactionTemplate` runs each callback in a transaction. Here the test has no outer transaction, so the observation and deletion get separate transactions. `JdbcTemplate` reads the row directly rather than retrieving a managed entity. The gate and future timeouts catch stalled progress, but a future timeout does not cancel a database wait, and closing the executor waits for its workers. Bound database waits too in a fault-oriented suite. To prove a particular lock interleaving, hold the first transaction open after its insert, verify the second session is blocked, then release the first. A sleep proves none of those events.

**Key points**
- Use `TestTransaction.end()` when the assertion needs to observe commit.
- Coordinate callers with signals, and assert what each caller receives.
- Wait for workers to finish before deleting the rows they own.

## What Database Test Isolation Is NOT

### A Fresh Container for Every Test

Choose the smallest unit of private database state that contains everything the test changes. A PostgreSQL schema is a namespace inside one database, not a separate server. A worker is one parallel runner, such as a Maven test JVM.

```mermaid
flowchart TD
    Q["What must be private?"] --> S["Objects inside one namespace"]
    Q --> D["Database wide objects per worker"]
    Q --> C["Server wide settings or lifecycle"]
    S --> P["Schema per test"]
    D --> W["Database per worker"]
    C --> I["Dedicated container"]
```
1. **What must be private?** asks which state the test can change and which other tests could observe it.
2. For **Objects inside one namespace**, use a **Schema per test**. Set the schema on every connection used by the test, including migration and worker connections. Other schemas, database-level settings, and server connection limits are still shared.
3. For **Database wide objects per worker**, use a **Database per worker**. Each worker can manage its own tables and migration history. Roles, server settings, and server resources are still shared, and methods in the same worker still need isolation from one another.
4. For **Server wide settings or lifecycle**, use a **Dedicated container**. It owns its PostgreSQL process and database state but still shares host CPU, memory, and disk capacity. Boot startup and migrations cost more than creating an isolated fixture.

### A Reset Button for Shared Tables

`TRUNCATE` takes an `ACCESS EXCLUSIVE` lock in PostgreSQL, which conflicts even with ordinary reads. In a parallel suite it can wait for another test or remove that test’s committed fixture after the lock is granted. Use a scoped delete for ordinary cleanup; delete dependent rows first if the database does not cascade the deletion.

```sql
TRUNCATE TABLE reservation_receipts, reservations; -- Wrong when other tests use these tables.

DELETE FROM reservations
WHERE scope_id = '00000000-0000-4000-8000-000000000042'; -- Bind the actual owned ID in Java.
```

### A Rollback Wrapper for Migrations

A migration test applies a versioned schema change, often to data written under an older version. It needs its own schema and migration history; rolling back the test method does not undo migrations that ran on context startup or on a separate connection.

For a small standalone exercise, add `flyway-core` and `flyway-database-postgresql` from `org.flywaydb` as test dependencies. Put your SQL in `src/test/resources/db/migration/reservations`, named `V1__reservations.sql`, `V2__add_reservation_source.sql`, and so on. Use the reservation DDL for `V1`. Run the following setup separately from the Boot contexts above: `MIGRATION_JDBC_URL`, `MIGRATION_USER`, and `MIGRATION_PASSWORD` must point to a test database whose user can create schemas.

```sql
ALTER TABLE reservations
    ADD COLUMN source varchar(16) NOT NULL DEFAULT 'checkout';
```

```java
package com.example.reservations;

import static org.assertj.core.api.Assertions.assertThat;

import java.sql.DriverManager;
import java.util.UUID;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;

class ReservationMigrationTest {
    @Test
    void upgradeBackfillsExistingReservation() throws Exception {
        var url = System.getenv("MIGRATION_JDBC_URL");
        var user = System.getenv("MIGRATION_USER");
        var password = System.getenv("MIGRATION_PASSWORD");
        var schema = "migration_" + UUID.randomUUID().toString().replace("-", "");

        var config = Flyway.configure().dataSource(url, user, password)
                .locations("classpath:db/migration/reservations")
                .schemas(schema).defaultSchema(schema).createSchemas(true);
        try (var connection = DriverManager.getConnection(url, user, password);
                var sql = connection.createStatement()) {
            try {
                config.target("1").load().migrate();
                sql.execute("SET search_path TO " + schema);
                sql.executeUpdate("""
                        INSERT INTO reservations VALUES (
                            '00000000-0000-4000-8000-000000000001',
                            '00000000-0000-4000-8000-000000000002',
                            'checkout-42', 2)
                        """);
                config.target("2").load().migrate();

                try (var rows = sql.executeQuery("SELECT source FROM reservations")) {
                    assertThat(rows.next()).isTrue();
                    assertThat(rows.getString("source")).isEqualTo("checkout");
                }
            } finally {
                sql.execute("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
            }
        }
    }
}
```

Flyway records applied versions in the private schema. The test seeds the old shape, upgrades it, and reads the old row in the new shape. The generated schema name contains only a fixed prefix and hexadecimal characters, so it can be used as an SQL identifier here; do not substitute a name from user input. If you instead boot a context against a particular schema version, `@DirtiesContext` can evict that context after the class. It does not drop a schema on an external server. Arrange that cleanup separately.

**Key points**
- Choose a private schema, database, or container according to what must not be shared.
- Never reset a table another test can still be using.
- Test upgrades with old data and private migration history, not just an empty latest schema.

## Putting It All Together

The data slice proves the mapping and both halves of the uniqueness rule. The deferred check proves that a successful flush can still end in a failed commit. The service test proves caller-visible outcomes and reads the committed winner from a separate transaction. The migration test answers a different question: can existing data survive a schema change?

```mermaid
flowchart LR
    A["Run one boundary check"] --> B["Run checks together"]
    B --> C{"Same outcomes?"}
    C -->|yes| D["Keep the narrow boundary"]
    C -->|no| E["Trace shared state"]
```
1. **Run one boundary check** to verify the case has all the setup it needs by itself.
2. **Run checks together** to catch dependencies on fixtures, cleanup, or ordering.
3. At **Same outcomes?**, choose **Keep the narrow boundary** if the results agree. Don’t add a commit or a container when the existing check answers the question.
4. Otherwise, **Trace shared state**: identify the row keys, transactions, threads, and schema each test touches. For a stall, distinguish a database lock wait from a thread that has not obtained a connection.

```bash
mvn '-Dtest=ReservationRollbackTest' test
mvn '-Dtest=ReservationCommitTest' test
mvn '-Dtest=ReservationRollbackTest,DeferredConstraintTest,ReservationCommitTest' test
```

A passing combined run does not cover every concurrent schedule. Independence comes from owning the test data and knowing where each transaction ends. Share a key deliberately when contention is the behavior under test; otherwise give each case its own keys.

**Key points**
- Match each assertion to the operation that can actually fail.
- Commit fixtures before a different transaction needs to read them.
- Keep ordinary data independent and make contention deliberate.
