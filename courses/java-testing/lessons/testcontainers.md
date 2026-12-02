# Testcontainers

The inventory team had a test for the last unit of a product. It passed against an in-memory database, but that test never asked two PostgreSQL transactions to reserve the same unit. The question the team needed answered was narrower: can two callers both report success when only one unit exists?

The first PostgreSQL test answered the question, but every test method started its own database. On a busy CI runner, the suite spent more time starting databases than running assertions. A retry hid the occasional startup failure without telling anyone whether Docker, PostgreSQL, or the test was at fault.

The team switched to one PostgreSQL container for the test class. Each test still created and removed its own inventory row. That distinction mattered: sharing a running database saved startup work, but sharing the same rows would have made the tests depend on execution order.

The new test used the real JDBC driver, the real SQL statement, and two separate database sessions. It also gave each wait a deadline. Now a failure could say whether the database never started, a worker could not connect, or both reservations succeeded when only one should have.

**Testcontainers is a Java library that starts and stops containerized dependencies for tests and exposes their runtime connection details to the test process.**

## Choose What to Share

A container is a running instance of an image, the packaged filesystem and startup configuration for a service. Starting a PostgreSQL container gives your tests a PostgreSQL server, not a fresh set of tables for every method. You choose both the **container lifetime**, which determines when the server starts and stops, and the **data lifetime**, which determines when rows or schemas are created and removed.

```mermaid
flowchart LR
    A["Test class"] --> B["Shared PostgreSQL container"]
    B --> C["Reservation test"]
    B --> D["Concurrent reservation test"]
    C --> E["Reservation row"]
    D --> F["Concurrent reservation row"]
```
1. **Test class** owns **Shared PostgreSQL container**, so the server starts once for the class rather than once per method.
2. **Shared PostgreSQL container** serves **Reservation test**, which uses **Reservation row** to verify success followed by rejection.
3. The same **Shared PostgreSQL container** serves **Concurrent reservation test**, which uses a separate **Concurrent reservation row** so the first test cannot consume its stock.

A good default is one container per test class, especially when the class has several methods that need the same server configuration. Give each test its own data and take responsibility for cleanup. A container per test is worth the cost when a test needs to change something that cannot be isolated with rows, such as a server-wide setting, or when the test deliberately stops the database.

A longer lifetime can pay off if many classes use the same dependency, but it changes who owns shutdown. If class A owns the container and class B merely knows its URL, B has no guarantee that the server will still be running. Decide who owns the resource before deciding how many tests share it.

For the inventory case, the contract belongs in PostgreSQL: decrement stock only when it is positive, and tell the caller whether a row changed. The SQL statement does the check and the update together. JDBC, Java’s database access API, tells the application how many rows were updated.

**Key points**
- Container lifetime controls startup cost; data lifetime controls test isolation.
- Start with one container per class and independent data per test.
- Use a real dependency to test a specific behavior, not just to prove it starts.

## Test a Real Database Guarantee

The example uses JUnit Jupiter, JUnit’s test programming model, and the Testcontainers Jupiter extension, which ties container start and stop to the test lifecycle. In a Maven project that already configures Java 25 and JUnit 6.1, add these dependencies. The Testcontainers bill of materials, or BOM, keeps the two modules on the same version. The JDBC driver is separate from the PostgreSQL container module.

```xml
<dependencyManagement>
    <dependencies>
        <dependency>
            <groupId>org.testcontainers</groupId>
            <artifactId>testcontainers-bom</artifactId>
            <version>2.0.5</version>
            <type>pom</type>
            <scope>import</scope>
        </dependency>
    </dependencies>
</dependencyManagement>
<dependencies>
    <dependency>
        <groupId>org.testcontainers</groupId>
        <artifactId>testcontainers-postgresql</artifactId>
        <scope>test</scope>
    </dependency>
    <dependency>
        <groupId>org.testcontainers</groupId>
        <artifactId>testcontainers-junit-jupiter</artifactId>
        <scope>test</scope>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

The driver entry assumes your project manages its version, for example through Spring Boot’s dependency management. If it does not, specify the driver version your application uses. The example selects `postgres:19`; a major tag specifies a release line, not an immutable image. Use an approved digest in CI when you need every run to consume the same image bytes.

```mermaid
flowchart TD
    A["Caller requests one unit"] --> B["Conditional UPDATE"]
    B -->|One row changed| C["Reservation accepted"]
    B -->|No rows changed| D["Reservation declined"]
```
1. **Caller requests one unit** passes the product identifier to **Conditional UPDATE**.
2. **Conditional UPDATE** subtracts one only if the product exists and still has stock. If one row changed, **Reservation accepted** returns `true`.
3. If no rows changed, **Reservation declined** returns `false`. This contract does not distinguish a missing product from a sold-out one.

Here is the wrong way to implement that contract. Reading stock and then making a separate write leaves a gap: two sessions can both read `1` and each write `0`. The final stock is valid, but both callers can report success.

```java
package com.example.inventory;

import java.sql.Connection;
import java.sql.SQLException;

final class ReadThenWriteInventory {
    boolean reserve(Connection connection, String sku) throws SQLException {
        int available;
        try (var read = connection.prepareStatement(
                "SELECT available FROM inventory WHERE sku = ?")) {
            read.setString(1, sku);
            try (var rows = read.executeQuery()) {
                if (!rows.next() || rows.getInt("available") == 0) {
                    return false;
                }
                available = rows.getInt("available");
            }
        }

        try (var write = connection.prepareStatement(
                "UPDATE inventory SET available = ? WHERE sku = ?")) {
            write.setInt(1, available - 1); // The value can be stale.
            write.setString(2, sku);
            return write.executeUpdate() == 1;
        }
    }
}
```

Put the condition in the write instead. The caller supplies the connection, so the method can participate in a transaction the caller already owns. It closes its statement, not the caller’s connection.

```java
package com.example.inventory;

import java.sql.Connection;
import java.sql.SQLException;

final class InventoryReservations {
    boolean reserve(Connection connection, String sku) throws SQLException {
        try (var update = connection.prepareStatement("""
                UPDATE inventory
                SET available = available - 1
                WHERE sku = ? AND available > 0
                """)) {
            update.setString(1, sku);
            return update.executeUpdate() == 1;
        }
    }
}
```

The test class below is complete. A **fixture** is the initial state a test needs: here, a product with one available unit. The schema is created once. Each method inserts its own fixture and cleans it up. The concurrent test opens one connection per worker and uses a barrier, a point both workers must reach before either proceeds, to bring their calls together.

```java
package com.example.inventory;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

@Testcontainers
class InventoryReservationsTest {
    @Container
    static final PostgreSQLContainer POSTGRES =
            new PostgreSQLContainer("postgres:19")
                    .withDatabaseName("inventory_test")
                    .withUsername("inventory")
                    .withPassword("inventory")
                    .withUrlParam("connectTimeout", "5")
                    .withUrlParam("socketTimeout", "10");

    private final InventoryReservations reservations = new InventoryReservations();
    private final String sku = UUID.randomUUID().toString();

    @BeforeAll
    static void createSchema() throws SQLException {
        try (var connection = connect();
             var statement = connection.createStatement()) {
            statement.execute("""
                    CREATE TABLE inventory (
                        sku text PRIMARY KEY,
                        available integer NOT NULL CHECK (available >= 0)
                    )
                    """);
        }
    }

    @BeforeEach
    void insertStock() throws SQLException {
        try (var connection = connect();
             var insert = connection.prepareStatement(
                     "INSERT INTO inventory (sku, available) VALUES (?, 1)")) {
            insert.setString(1, sku);
            insert.executeUpdate();
        }
    }

    @AfterEach
    void deleteStock() throws SQLException {
        try (var connection = connect();
             var delete = connection.prepareStatement(
                     "DELETE FROM inventory WHERE sku = ?")) {
            delete.setString(1, sku);
            delete.executeUpdate();
        }
    }

    @Test
    void declinesWhenStockIsGone() throws SQLException {
        try (var connection = connect()) {
            assertTrue(reservations.reserve(connection, sku));
            assertFalse(reservations.reserve(connection, sku));
        }
        assertEquals(0, remainingStock());
    }

    @Test
    void acceptsOnlyOneConcurrentReservation() throws Exception {
        var ready = new CyclicBarrier(2);
        var workers = Executors.newFixedThreadPool(2);
        try {
            var first = workers.submit(() -> reserveWhenReady(ready));
            var second = workers.submit(() -> reserveWhenReady(ready));
            boolean firstAccepted = first.get(15, TimeUnit.SECONDS);
            boolean secondAccepted = second.get(15, TimeUnit.SECONDS);

            assertTrue(firstAccepted ^ secondAccepted,
                    "exactly one reservation should succeed");
            assertEquals(0, remainingStock());
        } catch (Exception | Error failure) {
            try {
                stopWorkers(workers);
            } catch (Exception | Error cleanupFailure) {
                failure.addSuppressed(cleanupFailure);
            }
            throw failure;
        }
        stopWorkers(workers);
    }

    private static void stopWorkers(java.util.concurrent.ExecutorService workers)
            throws InterruptedException {
        workers.shutdownNow();
        try {
            assertTrue(workers.awaitTermination(15, TimeUnit.SECONDS),
                    "reservation workers did not stop");
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw interrupted;
        }
    }

    private boolean reserveWhenReady(CyclicBarrier ready) throws Exception {
        try (var connection = connect();
             var statement = connection.createStatement()) {
            statement.execute("SET statement_timeout = '5s'");
            ready.await(10, TimeUnit.SECONDS);
            return reservations.reserve(connection, sku);
        }
    }

    private int remainingStock() throws SQLException {
        try (var connection = connect();
             var query = connection.prepareStatement(
                     "SELECT available FROM inventory WHERE sku = ?")) {
            query.setString(1, sku);
            try (var rows = query.executeQuery()) {
                assertTrue(rows.next(), "the fixture row should still exist");
                return rows.getInt("available");
            }
        }
    }

    private static Connection connect() throws SQLException {
        return DriverManager.getConnection(
                POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword());
    }
}
```

Run the class from a machine where the test process can reach Docker:

```bash
mvn -Dtest=InventoryReservationsTest test
```

The barrier lines up the attempts; it does not guarantee that both SQL statements overlap inside PostgreSQL. Treat this as a check of the invariant, not as a deterministic reproduction of the old race. To test a specific lock-wait path, control the ordering explicitly: make one session hold an uncommitted update, confirm that the other session is waiting, then commit the first. Avoid substituting a sleep for evidence that the second session reached the lock.

**Key points**
- Use separate connections when the contract concerns independent transactions.
- Assert both the callers’ outcomes and the final database state.
- A barrier coordinates Java threads; it does not dictate the database’s schedule.

## Under the Hood

At class initialization, `new PostgreSQLContainer(...)` builds a Java object that holds container configuration. The constructor and the `withDatabaseName`, `withUsername`, and `withPassword` calls do not start a database. The test can ask for its JDBC endpoint only after Docker has started the container and assigned a host port.

```mermaid
sequenceDiagram
    participant J as JUnit
    participant T as Testcontainers
    participant D as Docker
    participant P as PostgreSQL
    participant C as JDBC
    J->>T: Start shared container
    T->>D: Resolve image and start
    D->>P: Launch database process
    T->>D: Inspect mapped port
    D-->>T: Return host port mapping
    T->>D: Follow container logs for PostgreSQL readiness
    D-->>T: Deliver PostgreSQL readiness log messages
    T-->>J: Container startup complete
    J->>C: Test code requests a connection
    C->>P: Connect and authenticate at the mapped endpoint
    P-->>C: Session established
    C-->>J: Return connection to test code
    J->>C: Reservation code calls executeUpdate()
    C->>P: Send conditional update
    P-->>C: Return command completion with affected-row count
    C-->>J: Return JDBC update count to reservation code
    J->>T: Finish class
    T->>D: Stop and remove container
```
1. **JUnit** invokes the extension’s class-level setup, and **Testcontainers** starts the object held in the static `@Container` field.
2. **Testcontainers** asks **Docker** to make the image available and create and start the container. A missing local image can require a registry pull.
3. **Docker** launches **PostgreSQL** through the image’s startup process. A running container does not yet imply a database that accepts connections.
4. **Testcontainers** inspects **Docker** for the published port. **Docker** returns the mapping from the container port to a host port chosen at runtime.
5. **Testcontainers** follows the container logs through **Docker** and waits for two occurrences of PostgreSQL’s “database system is ready to accept connections” message. This check does not connect to PostgreSQL. When startup succeeds, **Testcontainers** returns control to **JUnit**.
6. **JUnit** runs `@BeforeAll` and the test lifecycle code. When that code requests a connection, **JDBC** connects and authenticates at the mapped endpoint. In the reservation operation, **JDBC** sends the conditional update to **PostgreSQL**. The server reports the affected-row count in its command completion, and `executeUpdate()` returns that count to the reservation code.
7. When **JUnit** finishes the class, **Testcontainers** asks **Docker** to stop and remove the container. This is normal lifecycle cleanup, separate from the fixture deletion performed after each method.

The extension is `TestcontainersExtension`. JUnit recognizes it through `@Testcontainers`. The extension discovers fields annotated with `@Container` and uses the JUnit `ExtensionContext.Store`, a lifecycle-scoped key-value store, to track resources for cleanup. A static field is shared for the class. An instance field is handled for each test method. For this example, class-level startup runs before the user’s `@BeforeAll` callback, which is why `createSchema()` can connect.

`PostgreSQLContainer` builds on `JdbcDatabaseContainer`, which in turn builds on `GenericContainer`. The Docker-specific launch work belongs to `GenericContainer.start()`: establish access to the Docker daemon, resolve the image, create and start the container, and wait for it. The Docker daemon is the process that manages containers. It may run on the local machine, inside a desktop VM, or on a remote host. `getJdbcUrl()` uses Testcontainers’ host and mapped-port information; neither the database port inside the container nor `localhost` is a safe substitute for that endpoint.

The module’s default startup check waits for PostgreSQL’s readiness log messages. The JDBC connection in `createSchema()` then verifies that the test JVM can reach the mapped endpoint and authenticate. Creating the table is a separate step that prepares the schema for the reservation tests. In an application test, run your production migrations, the versioned changes that create and evolve the schema, rather than maintaining a second copy of the schema in test code.

The two worker threads run inside the test JVM. Each thread owns its own JDBC connection, and PostgreSQL handles the two connections in separate server sessions. JDBC connections start in auto-commit mode unless changed: each update in this example completes its own transaction. At PostgreSQL’s default `READ COMMITTED` isolation level, if both updates reach the same row while the first holds the write lock, the second waits. When the first commits, PostgreSQL checks the update condition against the new row version. `available > 0` is now false, so the second statement updates zero rows. If the statements do not overlap, the second sees zero available immediately. The same assertion holds in both schedules.

In the normal path, JUnit closes the extension-owned resource at the end of the class. Testcontainers also normally uses a resource reaper, Ryuk, to remove tracked resources if the test process disconnects before normal cleanup. That fallback is not a promise that cleanup will succeed after every runner or Docker failure. If a job is killed and the daemon survives, investigate leftover containers rather than assuming the next job inherits a clean host.

### See It Yourself

Set a breakpoint in `GenericContainer.start()` and another in `createSchema()`. At the first breakpoint the Java container object exists, but it does not yet provide a usable runtime endpoint. At the second, evaluate `POSTGRES.getJdbcUrl()` and compare its port with Docker’s mapping. While paused there, run:

```bash
docker ps --filter ancestor=postgres:19
docker port <container-id> 5432/tcp
docker logs <container-id>
```

Replace `<container-id>` with the ID from `docker ps`. Run these commands against the same Docker daemon Testcontainers is using. The port query shows the published endpoint for the database’s internal port. The logs show whether PostgreSQL finished initialization. If startup fails before the schema breakpoint, inspect the exception first: a Docker connection failure, an image pull failure, and a database process exit leave different evidence.

**Key points**
- A container object is configuration until the extension starts it.
- Container readiness, application schema readiness, and test fixture setup are separate steps.
- PostgreSQL, not JUnit or Testcontainers, enforces the conditional update across transactions.

## Keep CI Failures Diagnosable

A **test fork** is a separate JVM launched by the build to run tests. A static field is local to a JVM and a loaded class; it is not a fleet-wide singleton. If several forks or jobs run this class, each can start a database. Dynamic host ports prevent those copies from requesting the same fixed port, but they do not reduce CPU, memory, disk, or registry traffic.

```mermaid
flowchart TD
    A["Database test fails"] --> B{"Container ready"}
    B -->|No| C["Check Docker and startup"]
    B -->|Yes| D{"SQL starts"}
    D -->|No| E["Check endpoint and schema"]
    D -->|Yes| F["Check SQL and contention"]
```
1. **Database test fails** is the symptom. First ask **Container ready**: did the class get past container startup?
2. If not, **Check Docker and startup**: verify daemon access, the image pull, and the database startup logs before changing test timeouts.
3. If the container was ready, **SQL starts** asks whether the test reached its database operation.
4. If it did not, **Check endpoint and schema**: look for a stale host or port, rejected credentials, or a failed schema setup.
5. If it did, **Check SQL and contention**: inspect the SQL exception, wait events, and assertion results to distinguish an application error from a lock wait.

Avoid building a connection string around a port that happened to work on your laptop. This pair shows the difference without starting another container:

```java
package com.example.inventory;

import org.testcontainers.postgresql.PostgreSQLContainer;

final class InventoryDatabaseEndpoint {
    static String fixed() {
        return "jdbc:postgresql://localhost:5432/inventory_test"; // Assumes the host and port.
    }

    static String mapped(PostgreSQLContainer runningDatabase) {
        return runningDatabase.getJdbcUrl();
    }
}
```

A fixed endpoint can make a test worse than flaky. If another PostgreSQL instance is already listening there and accepts the credentials, the test can pass against the wrong database. Use the mapped endpoint for the container your test owns. If a test must connect from another container rather than from the JVM, treat that as a different network path: a shared container network and a network alias, a name visible on that network, let peers talk to the internal port without routing through the host mapping.

Keep the waits separate. Container startup time covers provisioning and service readiness. The pgJDBC `connectTimeout` limits socket connection establishment; `socketTimeout` limits socket reads, including reads during login. Use `loginTimeout` to set an overall connection-establishment timeout. PostgreSQL’s `statement_timeout` limits the server-side statement, including time spent waiting for a lock. The `Future` deadline limits how long the test thread waits for a worker result. None replaces the others. In particular, a `Future` timing out does not by itself stop an in-flight SQL statement.

When a warm laptop passes but cold CI fails, check concurrency before raising every timeout. A cold runner can pull images while several JVMs start databases and run migrations. Start by reproducing with one test fork, then raise parallelism only as far as the runner can support it. Keep JUnit’s parallel execution off for this extension-managed example. The two workers are deliberately parallel within one test method; that does not require JUnit to execute methods or classes in parallel.

If SQL is already running, set a breakpoint while both JDBC sessions are open and inspect the server from a third connection. This query is diagnostic: a test that does not hit a lock wait may show no blocked session.

```sql
SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid();
```

`pg_blocking_pids` identifies processes that are blocking the session. A blocked worker points you toward transaction ordering and cleanup; an empty result after the workers have completed proves nothing about whether a wait occurred earlier. Capture container startup errors and test results before deciding whether a failure deserves another run.

**Key points**
- Dynamic ports prevent port collisions, not resource contention.
- Diagnose startup, connection, statement, and test deadlines independently.
- Preserve the first failure so a retry cannot erase useful evidence.

## What Testcontainers Is NOT

```mermaid
flowchart TD
    A["Running container"] --> B["Real dependency"]
    A --> C["No automatic data reset"]
    A --> D["No production environment"]
    A --> E["No substitute for fast tests"]
```
1. **Running container** gives the test a **Real dependency**, such as the PostgreSQL server used by the JDBC driver.
2. The same **Running container** gives **No automatic data reset** between methods that share it; test code still owns its state.
3. A **Running container** gives **No production environment** on its own; deployment and operational behavior are separate concerns.
4. A **Running container** gives **No substitute for fast tests**; code that does not need the dependency need not pay for it.

### An Automatic Data Reset

`@Container` manages the container, not the database rows. Even a Spring test that rolls back its own transaction cannot undo writes committed by workers using separate JDBC connections. That is why the example commits the fixture before starting the workers and deletes it after they finish. A rollback strategy is useful only for writes that actually participate in the transaction being rolled back.

Deleting by the test’s own identifier is safer than truncating a shared table. `TRUNCATE` resets the entire table and takes a lock that can block other work. If the behavior you are testing affects global schema or server state, use stronger isolation instead of adding broader cleanup to a shared database.

### A Production Environment in Miniature

Matching a PostgreSQL release line helps test SQL semantics, but it does not give you the same connection pool, data volume, network, replicas, privileges, or storage as production. A statement that is correct on one row can still be slow on a large table. A transaction that holds a row lock briefly in the test can keep production callers waiting when the surrounding application does more work before committing.

Use this test for its stated guarantee: two transactions cannot both reserve one unit through this statement. Use representative data and workload measurements to answer throughput or latency questions. Use deployment-level checks to test credentials, network policy, and failover.

### A Substitute for Fast Tests

A test that validates a product identifier or computes a discount does not need a server. Keep such tests small so developers can run them frequently. Spend the container budget on behavior that depends on the actual service: SQL dialect, constraints, transaction isolation, locks, and schema migrations.

The question to ask when adding a test is what a fake could get wrong. For this inventory example, a fake could give the correct answers without reproducing PostgreSQL’s behavior when two sessions update the same row. That is a good reason to keep the real dependency in this test, not a reason to use it for every other inventory rule.

**Key points**
- The container lifecycle does not clean up rows or roll back worker transactions.
- Use production-like dependencies for the behaviors you need to verify, not as proof of production parity.
- Keep pure logic in fast tests and reserve containers for service-specific behavior.

## Putting It All Together

Build the suite around claims you can name. Here the dependency is PostgreSQL because the claim is about database writes, not Java thread safety. The class owns the server. Each test owns a product row. Each concurrent caller owns a connection. Those boundaries tell you what to share, what to clean up, and where to look when a test fails.

```mermaid
flowchart LR
    A["Start PostgreSQL"] --> B["Prepare schema"]
    B --> C["Insert owned fixture"]
    C --> D["Exercise the contract"]
    D --> E["Assert and clean up"]
    E -->|Another method| C
    E -->|Class finished| F["Remove container"]
```
1. **Start PostgreSQL** publishes the database endpoint and waits for the server to be usable.
2. **Prepare schema** sets up the database once. In an application suite, this is where the production migrations belong.
3. **Insert owned fixture** commits a row for one test method, so its worker sessions can see the same starting state.
4. **Exercise the contract** uses real JDBC connections and the same conditional write the application uses.
5. **Assert and clean up** checks the returned outcomes and the persisted value, then deletes the row. **Another method** returns to **Insert owned fixture** without paying for another server start.
6. **Class finished** moves to **Remove container**: JUnit closes the class-owned resource and Testcontainers removes it through Docker.

Once the class runs by itself, run it with the rest of the suite. The single-class run answers whether the code and dependency work together. The suite run answers a different question: whether the build supplies enough resources and keeps lifecycles separate. If the failure only happens in the full suite, check for shared data, stale endpoints, and overlapping startup before weakening an assertion.

The success criterion is not that Docker launched PostgreSQL. It is that the test can name the promise, create the conditions for it, and tell you what broke. Here that means one accepted reservation, one declined reservation, and zero units left.

**Key points**
- Share the server deliberately; give each test ownership of its data.
- Verify caller-visible results and persisted state against the real dependency.
- Run the focused test first, then use the full suite to expose lifecycle and capacity problems.
