# Testing Strategy for Boot Apps

On Monday, the reservations team adds a rule: a customer can hold at most four seats. The test suite runs the whole Spring Boot application for every quantity from zero to five. The tests pass, but a developer has to wait for the application to start just to find out whether a comparison is correct.

On Thursday, two customers request the same seat at the same time. Both requests pass an availability check. The tests used a fake repository that accepted every write, so nothing had verified that the production database could prevent two reservations for the same seat.

The team splits the questions. A plain Java test checks the quantity rule. A web test checks how an invalid request becomes an HTTP response. A database test checks the uniqueness rule against PostgreSQL. One test sends a real HTTP request to the running application and verifies that a reservation was committed.

Now a broken comparison fails without starting Spring, and a missing database constraint fails even if every Java test passes. The full application test stays small because it checks the connection between pieces, not every case each piece already covers.

**A testing strategy is a deliberate choice of which production behavior each test must prove and the smallest set of real components needed to prove it.**

## Choose the Boundary by the Failure

A **test boundary** is where a test stops using production components and starts replacing or omitting them. Start with the failure you want to catch. If the question is whether four seats are allowed, neither a database nor a web server can make the answer more trustworthy. If the question is whether PostgreSQL rejects two claims on one seat, a fake repository cannot answer it at all.

A **unit test** runs a piece of Java directly, without a Spring application context. A **slice test** starts a Spring application context with only the framework components needed for one part of the application, such as web request handling or persistence. An **application integration test** loads the application configuration to verify that several parts work together. It may use simulated HTTP requests or start a real server; those choices are separate from how much of the application it loads.

```mermaid
flowchart TD
    Q["Failure to catch"] --> U["Wrong quantity rule"]
    Q --> W["Wrong HTTP response"]
    Q --> D["Duplicate seat in storage"]
    Q --> A["Broken request-to-commit path"]
    U --> UT["Plain Java"]
    W --> WT["Web slice"]
    D --> DT["PostgreSQL test"]
    A --> AT["Live application test"]
```
1. **Failure to catch** is the question you write down before choosing an annotation.
2. **Wrong quantity rule** goes to **Plain Java** because the result depends only on an input and a comparison.
3. **Wrong HTTP response** goes to **Web slice** because routing, request decoding, and response encoding belong to Spring MVC.
4. **Duplicate seat in storage** goes to **PostgreSQL test** because the database owns the uniqueness guarantee.
5. **Broken request-to-commit path** goes to **Live application test** because the claim spans a listening server, application wiring, and a committed database write.

Two more boundaries matter when the system grows. A **contract test** checks an agreement between separately released systems, such as whether a payment provider still accepts a request its consumer sends. An **end-to-end test** drives a deployed workflow through the participating systems. Neither is a substitute for checking a local rule at its source. A payment contract can pass while your database schema is wrong; an end-to-end failure can tell you that checkout broke without telling you which component broke it.

There is no required ratio of unit tests to integration tests. A library that calculates prices needs many input cases and little infrastructure. A service that mostly translates requests into SQL needs evidence about HTTP and SQL. Judge the suite by which failures it catches, how clearly it identifies them, and what it costs to run.

**Key points**
- Name the failure before choosing the test annotation.
- Keep the component that owns the behavior real.
- Repeat a business case at a wider boundary only when it proves something new.

## Build Four Tests for Four Claims

The example has two distinct rules. A request may contain one to four seats, and each seat ID may be claimed only once. Seat IDs are globally unique in this small application. One accepted request claims every seat in a single database transaction, which means the writes commit together or are rolled back together.

Use Boot `4.2.0` dependency management and compile for Java 25. Add `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, and the PostgreSQL JDBC driver. For tests, add `spring-boot-starter-test`, `spring-boot-starter-webmvc-test`, and `org.testcontainers:testcontainers-postgresql`. If you use Boot's dependency management for these dependencies, you don't need an independent version on each declaration. The database tests use Testcontainers to start a disposable PostgreSQL instance and require a working Docker environment.

```mermaid
flowchart LR
    R["Reservation request"] --> C["ReservationController"]
    C --> S["ReservationService"]
    S --> P["SeatPolicy"]
    P -->|"Accepted count"| S
    S -->|"One insert per seat"| DB["PostgreSQL"]
```
1. **Reservation request** carries seat IDs to **ReservationController**, which translates the HTTP request into a Java call.
2. **ReservationController** passes the IDs to **ReservationService**, which owns the operation.
3. **ReservationService** calls **SeatPolicy** to check the quantity before it attempts a write.
4. **SeatPolicy** returns normally for an **Accepted count**; otherwise it throws and no insert runs. **ReservationService** continues only on a normal return.
5. **ReservationService** issues **One insert per seat** to **PostgreSQL**, where the primary key protects each seat against duplicate claims.

### The Application and Its First Test

Put these application types under `src/main/java/com/example/reservations`. The schema is in `src/main/resources/schema.sql`. Boot's SQL initializer is sufficient for this example; on an existing production system, run the actual versioned migrations in database tests so they verify the schema you ship.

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

final class SeatPolicy {
    void requireAllowedCount(int count) {
        if (count < 1 || count > 4) {
            throw new IllegalArgumentException("Choose one to four seats");
        }
    }
}
```

```java
package com.example.reservations;

import java.util.List;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReservationService {
    private final JdbcTemplate jdbc;
    private final SeatPolicy policy = new SeatPolicy();

    public ReservationService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void reserve(List<Long> seatIds) {
        policy.requireAllowedCount(seatIds.size());

        for (long seatId : seatIds) {
            jdbc.update("insert into seat_claim (seat_id) values (?)", seatId);
        }
    }
}
```

`SeatPolicy` has no external dependency or lifecycle, so the service owns it directly. `JdbcTemplate` needs a configured connection source, so Spring supplies it through the constructor. The service relies on the database for exclusivity instead of checking whether a row exists before inserting it. Two transactions can both find no row; the unique index is what prevents both from committing a claim.

```java
package com.example.reservations;

import java.util.List;
import java.util.Map;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
class ReservationController {
    private final ReservationService reservations;

    ReservationController(ReservationService reservations) {
        this.reservations = reservations;
    }

    @PostMapping("/reservations")
    @ResponseStatus(HttpStatus.CREATED)
    void reserve(@RequestBody List<Long> seatIds) {
        reservations.reserve(seatIds);
    }

    @ExceptionHandler(IllegalArgumentException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    Map<String, String> invalidQuantity() {
        return Map.of("code", "INVALID_QUANTITY");
    }

    @ExceptionHandler(DuplicateKeyException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    Map<String, String> seatUnavailable() {
        return Map.of("code", "SEAT_UNAVAILABLE");
    }
}
```

```sql
create table if not exists seat_claim (
    seat_id bigint primary key
);
```

The first test checks both ends of the permitted range. Put the Java tests under `src/test/java/com/example/reservations`. This one needs neither Spring nor Mockito: the rule has nothing to replace.

```java
package com.example.reservations;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;

class SeatPolicyTest {
    private final SeatPolicy policy = new SeatPolicy();

    @Test
    void acceptsBothBoundaries() {
        assertDoesNotThrow(() -> policy.requireAllowedCount(1));
        assertDoesNotThrow(() -> policy.requireAllowedCount(4));
    }

    @Test
    void rejectsValuesJustOutsideTheBoundaries() {
        assertThrows(IllegalArgumentException.class, () -> policy.requireAllowedCount(0));
        assertThrows(IllegalArgumentException.class, () -> policy.requireAllowedCount(5));
    }
}
```

### The Web Slice Owns the HTTP Claim

`@WebMvcTest` loads the controller and MVC infrastructure without bringing up the service or database. `@MockitoBean` supplies a Mockito mock in place of the service. Make the mock behave as though the service rejected a count, then verify the controller's observable response: status `400` and a stable error code.

```java
package com.example.reservations;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.doThrow;

@WebMvcTest(ReservationController.class)
class ReservationWebTest {
    @Autowired
    MockMvcTester mvc;

    @MockitoBean
    ReservationService reservations;

    @Test
    void turnsQuantityFailureIntoAClientError() {
        doThrow(new IllegalArgumentException("Choose one to four seats"))
                .when(reservations).reserve(List.of());

        assertThat(mvc.post().uri("/reservations")
                .contentType(MediaType.APPLICATION_JSON)
                .content("[]"))
                .hasStatus(400)
                .bodyJson()
                .extractingPath("$.code")
                .isEqualTo("INVALID_QUANTITY");
    }
}
```

This test does not prove that the real service rejects an empty list; `SeatPolicyTest` proves the boundary rule. It does prove that MVC reads the JSON, calls the controller, and routes the thrown exception to the handler. Calling `invalidQuantity()` directly would only prove what the method returns.

### PostgreSQL Owns the Storage Claim

The third test uses PostgreSQL directly. This is a deliberately narrow database test, not a Boot test with the web layer disabled: it runs the application's schema and verifies the database's response to a duplicate insert. A test-only `application.yml` under `src/test/resources` enables that same schema script for the live application test. Boot does not initialize an external database from `schema.sql` by default.

```yaml
spring:
  sql:
    init:
      mode: always
```

```java
package com.example.reservations;

import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.testcontainers.postgresql.PostgreSQLContainer;

import static org.junit.jupiter.api.Assertions.assertThrows;

class SeatClaimDatabaseTest {
    @Test
    void schemaRejectsASecondClaimForTheSameSeat() {
        try (var postgres = new PostgreSQLContainer("postgres:19")) {
            postgres.start();

            var dataSource = new DriverManagerDataSource(
                    postgres.getJdbcUrl(), postgres.getUsername(), postgres.getPassword());
            new ResourceDatabasePopulator(new ClassPathResource("schema.sql"))
                    .execute(dataSource);
            var jdbc = new JdbcTemplate(dataSource);

            jdbc.update("insert into seat_claim (seat_id) values (?)", 301L);
            assertThrows(DuplicateKeyException.class,
                    () -> jdbc.update("insert into seat_claim (seat_id) values (?)", 301L));
        }
    }
}
```

The first insert stands on its own and must succeed. The assertion surrounds only the second insert, so a broken database connection or malformed schema cannot pass as an expected rejection. This test uses sequential writes to establish a uniqueness guarantee. It does not measure what happens while a concurrent transaction holds a conflicting uncommitted row.

### The Live Test Owns the Request-to-Commit Claim

The last test loads the application with `@SpringBootTest` and `RANDOM_PORT`. The embedded server listens on an operating-system-assigned port, and `RestClient` connects to it. The test then reads through JDBC to verify a committed row, rather than treating `201 Created` as proof of storage.

```java
package com.example.reservations;

import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.web.client.RestClient;
import org.testcontainers.postgresql.PostgreSQLContainer;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ReservationApplicationTest {
    private static final PostgreSQLContainer POSTGRES =
            new PostgreSQLContainer("postgres:19");

    @LocalServerPort
    int port;

    @Autowired
    JdbcTemplate jdbc;

    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry registry) {
        POSTGRES.start();
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
    }

    @Test
    void returnsCreatedAndStoresTheSeatClaim() {
        var client = RestClient.create("http://localhost:" + port);

        var response = client.post().uri("/reservations")
                .body(List.of(401L))
                .retrieve()
                .toBodilessEntity();

        assertThat(response.getStatusCode().value()).isEqualTo(201);
        assertThat(jdbc.queryForObject(
                "select count(*) from seat_claim where seat_id = ?", Long.class, 401L))
                .isEqualTo(1L);
    }
}
```

The live test keeps its container available for the test JVM lifetime, with Testcontainers' normal resource cleanup. That matches the lifetime of a Spring context that can outlive a test class. The narrow database test closes its container immediately because it has no cached context using it. These examples trade an extra container start for clear ownership. In a larger suite, share infrastructure deliberately, but keep the state each test uses isolated.

**Key points**
- Test a pure rule with direct input and output assertions.
- Test HTTP translation with MVC present and unrelated infrastructure absent.
- Assert persisted state when a successful response is supposed to mean a write committed.

## Under the Hood

The four tests do not run the same machinery at different speeds. A JUnit engine discovers them on the JUnit Platform, but only the Spring tests use the **Spring TestContext Framework**, which prepares a Spring application context and integrates it with the test lifecycle.

### From a Test Class to a Context

For `SeatPolicyTest`, the Jupiter engine creates the test instance and invokes each `@Test` method. Java constructs `SeatPolicy`; the method invokes it; the assertion checks the outcome. There are no bean definitions, proxies, or connections in that path.

For the web slice and live test, `SpringExtension` connects Jupiter's lifecycle callbacks to a `TestContextManager`. Spring builds a `MergedContextConfiguration`, a description of the context the test needs. It accounts for configuration sources, active profiles, test properties, and context customizers. Context customizers encode features such as bean overrides and dynamic property methods. This description, not simply the test class name, is the key for looking up a context.

```mermaid
sequenceDiagram
    participant J as Jupiter
    participant S as SpringExtension
    participant M as TestContextManager
    participant I as Dependency injection listener
    participant T as TestContext
    participant D as CacheAwareContextLoaderDelegate
    participant C as Context cache
    participant L as Context loader
    J->>S: Post-process test instance
    S->>M: Prepare test instance
    M->>I: Prepare test instance
    I->>T: Get application context
    T->>D: Load context for merged configuration
    D->>C: Look up merged configuration
    alt Cache hit
        C-->>D: Existing context
    else Cache miss
        C-->>D: No matching context
        D->>L: Load and refresh context
        L-->>D: Refreshed context
        D->>C: Store context
    end
    D-->>T: Application context
    T-->>I: Application context
    I->>I: Inject test dependencies
    I-->>M: Listener finished
    M-->>S: Test instance prepared
    S-->>J: Post-processing complete
```
1. **Jupiter** calls **SpringExtension** to post-process the test instance.
2. **SpringExtension** asks `TestContextManager` to prepare the instance. The manager invokes the registered test execution listeners.
3. The **dependency injection listener** requests the application context from **TestContext**, which delegates to `CacheAwareContextLoaderDelegate` with the merged configuration.
4. On a **cache hit**, the delegate obtains the existing context without rebuilding it.
5. On a **cache miss**, the delegate uses the **context loader** and caches the refreshed context.
6. The listener uses the returned context to inject the test dependencies. Once preparation finishes, **SpringExtension** returns control to **Jupiter**.

The default cache, `DefaultContextCache`, holds contexts keyed by `MergedContextConfiguration`. It is process-local, so a new test JVM starts cold. Its size is bounded, and eviction closes an old context. Sharing a key can save significant setup work, but the cache reuses the actual context, including singleton objects. It does not snapshot their fields or clone their state for each method.

On a web-slice cache miss, Boot selects MVC-related configuration rather than the whole application. The bean override infrastructure supplies a mock `ReservationService` so Spring can construct `ReservationController`. MVC records the route in `RequestMappingHandlerMapping`; `MockMvcTester` gets access to the configured MVC machinery. If a different test changes the bean override configuration, the resulting context key can differ. Adding a mock is not always just a local change to one test instance.

On a live-test cache miss, `DynamicPropertySource` contributes datasource property suppliers before the datasource is built. Boot creates the connection pool and initializes the database from the script. In the servlet application context, Boot creates embedded Tomcat during `onRefresh()` and removes its connectors at that stage. The port starts listening when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after singleton beans have been built. Injecting the port into the ready test gives the client a listener it can actually connect to.

The narrow database test bypasses all of this. It starts its own PostgreSQL container, constructs a `DriverManagerDataSource` and `JdbcTemplate`, and executes the script before issuing inserts. There is no context to reuse. Its setup cost is mostly the container and database, not Spring.

### From a Request to a Committed Row

The web slice calls `MockMvc` through `MockMvcTester`. It builds mock servlet request and response objects and dispatches to `DispatcherServlet` without opening a socket. In this synchronous example the test thread runs the dispatch. `RequestMappingHandlerMapping` selects the controller method; `RequestMappingHandlerAdapter` invokes it with arguments decoded by MVC, using a JSON message converter for the body. When the service mock throws, the MVC exception resolver selects the `@ExceptionHandler`, and response conversion turns the returned map into JSON. That is why a web slice can test the response code and body without Tomcat.

The live test begins on the test thread, but a Tomcat request thread handles the server side. The MVC path is similar until the controller invokes the real service. Spring injects a transaction proxy for `ReservationService`, not merely an instance constructed with `new`. `TransactionInterceptor` uses the transaction manager to start a JDBC transaction before the service body runs. The manager binds a connection to the server thread; `JdbcTemplate` obtains that connection through Spring's datasource utilities. Each insert therefore uses the same transaction.

PostgreSQL checks the primary-key index when it executes an insert. If another uncommitted transaction has claimed the same key, the new insert can wait for that transaction to finish. A committed conflicting claim leads to a uniqueness violation. `JdbcTemplate` translates the resulting SQL exception into `DuplicateKeyException`; the proxy rolls back because the exception is unchecked, and then MVC can translate it into `409 Conflict`. On success the proxy commits before the controller returns. The test's JDBC read uses its own connection and sees the committed row, not a row visible only to the writer.

### See It Yourself

Add this temporary logging configuration to the test `application.yml`. The cache logger shows cache statistics, and the JDBC logger shows statement execution as the application makes its writes.

```yaml
logging:
  level:
    org.springframework.test.context.cache: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Run the web and live tests together, then set a breakpoint in `DispatcherServlet.doDispatch` and compare the calling threads. In the live test, step from the controller call into `TransactionInterceptor.invoke` and watch it return before the response is written. To investigate reuse, compare cache statistics across classes with identical configuration and classes with different bean overrides. A single debug run is useful evidence about your suite; it is not a benchmark.

```bash
mvn -Dtest=ReservationWebTest,ReservationApplicationTest test
```

**Key points**
- Spring caches contexts by configuration, not by test class name.
- Mock MVC dispatches through MVC without a listening server.
- In the live reservation test, Tomcat handles the request on a server thread, and the transactional service starts a JDBC transaction on that thread.
- A successful live response and a separate database read prove different things.

## Keep the Suite Trustworthy Under Load

**Isolation** means one test's result does not depend on which test ran before it or alongside it. A shared context or container can save setup time without weakening isolation, but only if each test controls the data and mutable state it touches.

```mermaid
flowchart TD
    Q["Live test cleanup"] --> W["Server commits the request's write"]
    W --> T["Test transaction rolls back on the test thread"]
    T --> R["Server row remains"]
    Q --> F["Allocate an exclusive seat ID"]
    F --> O["Send the request and receive the response"]
    O --> C["Delete only the owned row outside a test transaction"]
```
1. The rollback-only path leaves the row behind: the server commits its own write, and rolling back the test thread's transaction cannot undo that commit.
2. On the explicit-cleanup path, allocate an exclusive seat ID before sending the request so a parallel test cannot claim the same fixture.
3. After the request completes, delete only the owned row outside a test-managed transaction so the cleanup is committed.

Here is the wrong cleanup assumption as a method in the configured `ReservationApplicationTest`. Import `org.springframework.transaction.annotation.Transactional`. Spring TestContext starts a test-managed transaction on the test thread; that transaction does not include the server-side write.

```java
@Test
@Transactional
void exerciseEndpoint() {
    RestClient.create("http://localhost:" + port)
            .post().uri("/reservations")
            .body(List.of(501L))
            .retrieve()
            .toBodilessEntity();
}
```

This test can pass and still leave the server's write committed. Use explicit ownership instead. The following fixture helper takes a seat ID allocated to the current test; in a shared suite, allocate disjoint IDs before using it. The test itself should not have a surrounding test transaction.

```java
package com.example.reservations;

import java.util.List;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.client.RestClient;

import static org.assertj.core.api.Assertions.assertThat;

class ExplicitLiveTestCleanup {
    private final JdbcTemplate jdbc;

    ExplicitLiveTestCleanup(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    void assertCreatedAndCleanUp(int port, long ownedSeatId) {
        try {
            var response = RestClient.create("http://localhost:" + port)
                    .post().uri("/reservations")
                    .body(List.of(ownedSeatId))
                    .retrieve()
                    .toBodilessEntity();

            assertThat(response.getStatusCode().value()).isEqualTo(201);
            assertThat(jdbc.queryForObject(
                    "select count(*) from seat_claim where seat_id = ?", Long.class, ownedSeatId))
                    .isEqualTo(1L);
        } finally {
            // Remove only the row owned by this case.
            jdbc.update("delete from seat_claim where seat_id = ?", ownedSeatId);
        }
    }
}
```

Rollback remains useful for a repository test that writes on the test thread and participates in the test transaction. It is not sufficient when the claim is that a commit succeeds. Some database constraints can be deferred until commit; an assertion made before a rollback never checks that outcome. In a JPA test, flushing sends pending SQL to the database but does not commit the transaction. Choose the observation point that matches the guarantee.

### Control What Runs in Parallel

Parallel execution helps only while the runner has spare capacity. Each independent Boot context can hold a connection pool and a server. Each PostgreSQL container takes memory and startup work. Too many workers can exhaust database connections or make container startup slow enough to fail tests that passed locally. Measure where the suite spends time before raising concurrency. If the cache log shows frequent context misses, first see whether tests can reuse a genuinely identical configuration.

Use `@DirtiesContext` when a test changes the context itself and the next test cannot safely reuse it. It tells Spring to discard and close the affected context. It is an expensive substitute for deleting a row or avoiding mutable singleton state. Closing a context does not, by itself, undo writes to an external database.

A **flaky test** passes and fails without a relevant change to the code. Hard-coded sleeps make tests sensitive to CPU load and scheduling. For asynchronous work, wait for the actual condition with a bounded deadline. For a concurrency claim about this application, coordinate two independent transactions so you know when each attempts the same seat, then assert the expected committed state. Two tasks launched near each other do not prove they overlapped at the database. Keep the sequential uniqueness test even if you add that more expensive contention test.

Production contention has its own questions. The primary key prevents double booking, but competing inserts can still wait. Two requests that claim multiple seats in different orders can also deadlock. The database may abort one transaction to let the other proceed. A sequential test does not measure lock-wait latency or prove that the application presents an acceptable response when contention is high. If those are operational risks, test them with multiple connections and representative traffic rather than increasing the size of the ordinary correctness suite.

**Key points**
- A test-thread rollback cannot undo a server-thread commit.
- Share expensive infrastructure only with a plan for state isolation.
- Wait for observable conditions, not elapsed sleeps.
- Uniqueness, contention behavior, and throughput are separate claims.

## What a Testing Strategy Is NOT

```mermaid
flowchart LR
    C["Green coverage report"] --> A["Assert an observable result"]
    M["All dependencies mocked"] --> B["Keep the behavior owner real"]
    F["Full startup everywhere"] --> S["Use the smallest sufficient boundary"]
```
1. A **Green coverage report** tells you code ran; **Assert an observable result** turns that execution into evidence about behavior.
2. With **All dependencies mocked**, the test may only confirm its own assumptions. **Keep the behavior owner real** so the component that could break actually runs.
3. **Full startup everywhere** repeats setup even for local questions. **Use the smallest sufficient boundary** so a failure is cheaper to reproduce and easier to locate.

### A Coverage Target

Line coverage records whether a line executed. It cannot say that the assertion would detect the wrong result. A test could call `requireAllowedCount(4)`, catch and discard any exception, and still execute the validation. The boundary assertions are useful because changing `count > 4` to `count >= 4` makes a specific test fail. Use coverage to find neglected paths, not as the definition of a finished suite.

### A Mock for Every Dependency

Mocking is useful when a dependency's behavior is not the claim. In the web test, making the service throw a known exception keeps the test focused on HTTP translation. In the database test, making a repository mock throw `DuplicateKeyException` would prove that Mockito can throw a configured exception, not that the deployed schema prevents duplicate claims. The deciding question is whether the replaced component owns part of the guarantee.

### A Full Boot Startup for Every Case

A live test is valuable because it includes pieces that narrow tests intentionally omit. Its value comes from those interactions, not from loading the largest possible context. It is a poor place to run dozens of quantity cases that take milliseconds in a plain Java test. It also does not prove that a production ingress, deployed identity provider, or external client is configured correctly. If one of those components owns the risk, exercise that component at the appropriate boundary.

**Key points**
- Executed lines do not prove correct outcomes.
- Replace dependencies that are incidental to the claim.
- A wider test earns its cost when it checks a new interaction.

## Putting It All Together

Suppose the next change allows customers to reserve accessible seats only when they opt in. Before adding tests, write the guarantees: the policy handles the opt-in correctly, clients can send it over the wire, the database enforces any new invariant it owns, and a supported request reaches committed storage. Not all four guarantees change on every patch. If the request format and schema stay the same, don't add another live test merely because a rule acquired a branch.

```mermaid
flowchart TD
    F["New failure risk"] --> O["Identify the behavior owner"]
    O --> T["Pick the smallest real boundary"]
    T --> A["Assert the visible outcome"]
    A --> W["Add a wider test only for a gap"]
```
1. **New failure risk** starts with something a user, operator, or caller could observe going wrong.
2. **Identify the behavior owner** locates the rule, framework, database, or external system that decides the result.
3. **Pick the smallest real boundary** includes that owner while excluding components that cannot affect the claim.
4. **Assert the visible outcome** checks a return value, response, stored row, or other result the caller depends on.
5. **Add a wider test only for a gap** when narrowing loses evidence, such as whether the transaction proxy is actually wired into the HTTP path.

Give each test a name you would want to see in a failed build. `schemaRejectsASecondClaimForTheSameSeat` points to the schema or database behavior. `returnsCreatedAndStoresTheSeatClaim` points to the integration path: the client receives `201`, and a subsequent JDBC query sees the claim. If the live test fails while the narrower tests pass, start with wiring, configuration, and the interaction between components instead of rechecking every quantity.

Keep a fast path for local work and make the required database-backed tests visible in CI. For the example, the first command selects the plain Java and MVC tests. The second runs the whole suite and needs Docker. Make that infrastructure requirement explicit rather than silently skipping the tests that protect the persistence guarantees.

```bash
mvn -Dtest=SeatPolicyTest,ReservationWebTest test
mvn test
```

Review the suite when incidents reveal a gap. If a missing primary key caused the outage, add or strengthen the test that runs the production schema against PostgreSQL. If a deployment routed requests to the wrong service, a new service unit test will not help. Place the regression test where the failure was possible, and keep the assertion close to what users actually lost.

**Key points**
- Write the guarantee before choosing the test boundary.
- Keep a quick local test path and a required infrastructure-backed path.
- Add regression coverage where the failed guarantee is actually enforced.
