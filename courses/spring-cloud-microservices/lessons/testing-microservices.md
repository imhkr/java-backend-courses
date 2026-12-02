# Testing Microservices

On Tuesday, the Orders team deploys a new version of its Java service. Every test passes. But the first customer to resubmit a checkout after a dropped connection receives a `500`. The original order exists in PostgreSQL. The customer has no way to tell, so they try again.

The service accepts an `Idempotency-Key`: a client-chosen value that identifies one operation across repeated requests. The team tested repeated requests with a fake repository that answered each call in order. In production, two copies of the request arrived at the same time, and both found that the key did not exist yet.

The team replaces the check-then-insert path with a conflict-aware insert and tests it by sending two real HTTP requests to a running Orders service. The test uses disposable PostgreSQL and a gate that holds both requests before controller argument binding. It checks that one request creates the row, the other gets the same order identifier, and the database contains only one row for the key. The gate does not force the old race.

The next release runs that test before building the deployment image. After deployment to a test environment, a smaller check verifies that a request routed through the gateway reaches the same endpoint. The local test proves what happens when two writes compete; the deployed check proves that the pieces are connected.

**Advanced microservice testing uses the smallest test environment that can reproduce a specific failure and checks the behavior a caller or operator depends on.**

## Choose the Boundary That Can Fail

A test boundary is the set of real components a test exercises together. Put the boundary where the failure can happen. A database race requires a real database with the same kind of constraint and transaction behavior as production. It does not require a gateway, service discovery, or a payment provider.

Start with the promise to the caller. For Orders, a valid first `POST /orders` returns `201 Created`. Another request with the same key and quantity returns `200 OK` with the original order identifier. Reusing the key with a different quantity returns `409 Conflict`. If two equivalent requests overlap, the caller cannot predict which gets `201`, but the two responses must name the same order. A **contract** is a promise like this that a caller can rely on without knowing how the service stores the order.

```mermaid
flowchart TD
    Q["Which promise could break?"]
    J["Java rule test"]
    H["HTTP contract test"]
    P["PostgreSQL integration test"]
    D["Deployment smoke test"]
    Q -->|Decision is pure Java| J
    Q -->|Request or reply shape changes| H
    Q -->|Rows compete for a key| P
    Q -->|Route may be miswired| D
```

1. **Which promise could break?** Identify what a caller would observe if the change were wrong. A test that cannot observe that outcome cannot protect the promise.
2. **Java rule test** exercises a decision without a server or database. For example, it can check how an order quantity is accepted or rejected before persistence is involved.
3. **HTTP contract test** sends requests and checks the public path, status, headers, or JSON fields. A client can break even when the Java method still returns the right object.
4. **PostgreSQL integration test** connects the service to real PostgreSQL and checks the competing writes. Only the database can tell you whether its constraint and the SQL cooperate under contention.
5. **Deployment smoke test** makes a small number of calls through the deployed route. A smoke test checks that the deployment is usable at a basic level; it does not repeat every business case.

These boundaries can overlap. The race test in this lesson includes HTTP because the requirement covers response statuses and identifiers, not just the final row count. A dedicated HTTP contract test is still worthwhile when another service depends on the response shape: it can exercise the client's parser without also coordinating competing writes. If Orders calls a downstream service, an HTTP stub—a test server that returns replies you specify—can reproduce a timeout or an unexpected response. A separate test must check whether the real provider honors the contract; a stub cannot answer that question.

The cost of including a component is more than startup time. Every extra process adds configuration, state to clean up, and another reason a failed test might not point to the defect. Start with the smallest boundary that can actually fail, then add a broader check only when it answers a different question.

**Key points**
- Write the caller-visible promise before choosing test tools.
- Include real PostgreSQL when correctness depends on PostgreSQL.
- Add a wider test when it covers a different failure, not merely more components.

## Build the Test Around the Failure

Use Java 25 and Spring Boot 4.2.0. In a Maven project that inherits Boot's parent, add these dependencies. The JDBC starter provides `JdbcClient`, Spring's fluent interface for issuing SQL through JDBC. The test uses Boot to start a real servlet server, JUnit to run the test, and Testcontainers to run PostgreSQL in Docker. XML here is a fragment for the project’s `pom.xml`.

```xml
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
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc-test</artifactId>
        <scope>test</scope>
    </dependency>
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
</dependencies>
```

The small project uses Boot's SQL initializer so the schema is visible in one file. In an existing service, use the same versioned schema migrations you apply when deploying. Otherwise, the test can pass against a unique constraint that nobody installed in production. Keep the initialization switch in the test's `application.yml`, not in the deployed configuration.

```yaml
spring:
  sql:
    init:
      mode: always
```

Put this SQL in `src/main/resources/schema.sql` for the example. The primary key forbids duplicate values of `request_key`. The database is the place to enforce that rule because separate Orders replicas can handle requests at the same time.

```sql
CREATE TABLE orders (
    request_key text PRIMARY KEY,
    order_id uuid NOT NULL UNIQUE,
    quantity integer NOT NULL CHECK (quantity > 0)
);
```

Here is the mistake the old test missed. The two SQL statements are individually valid. What is not valid is treating the first statement's result as a guarantee about what the second statement can do. This class is not a Spring bean; it shows the old write path without wiring it into the application.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;

final class CheckThenInsertOrders {
    private final JdbcClient jdbc;

    CheckThenInsertOrders(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    UUID place(String key, int quantity) {
        var existing = jdbc.sql("""
                SELECT order_id FROM orders WHERE request_key = :key
                """)
                .param("key", key)
                .query(UUID.class)
                .optional();
        if (existing.isPresent()) {
            return existing.get();
        }

        UUID orderId = UUID.randomUUID();
        // Another request can insert the key after the SELECT.
        jdbc.sql("""
                INSERT INTO orders (request_key, order_id, quantity)
                VALUES (:key, :orderId, :quantity)
                """)
                .param("key", key)
                .param("orderId", orderId)
                .param("quantity", quantity)
                .update();
        return orderId;
    }
}
```

Start the application with `OrdersApplication`. Each top-level Java type belongs in the source file named for that type.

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

The corrected controller sends the insert first. PostgreSQL's `ON CONFLICT (request_key) DO NOTHING` tells the database not to insert the row if that key is already claimed. The update count tells the controller whether to return `201` or look up the stored row. The lookup compares the quantity before the controller returns the existing identifier. This example assumes keys are not deleted and recorded quantities are not changed during the period when repeats are accepted. It also uses Boot's default JDBC settings: the calls are not wrapped in an application transaction, and the connection uses auto-commit, which commits each successful statement.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

@RestController
class OrdersController {
    private final JdbcClient jdbc;

    OrdersController(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @PostMapping("/orders")
    ResponseEntity<Receipt> place(
            @RequestHeader("Idempotency-Key") String key,
            @RequestBody OrderRequest request) {
        if (key.isBlank() || key.length() > 128 || request.quantity() < 1) {
            return ResponseEntity.badRequest().build();
        }

        UUID orderId = UUID.randomUUID();
        // The database arbitrates ownership of this key.
        int inserted = jdbc.sql("""
                INSERT INTO orders (request_key, order_id, quantity)
                VALUES (:key, :orderId, :quantity)
                ON CONFLICT (request_key) DO NOTHING
                """)
                .param("key", key)
                .param("orderId", orderId)
                .param("quantity", request.quantity())
                .update();

        if (inserted == 1) {
            return ResponseEntity.status(HttpStatus.CREATED).body(new Receipt(orderId));
        }

        StoredOrder existing = jdbc.sql("""
                SELECT order_id, quantity FROM orders WHERE request_key = :key
                """)
                .param("key", key)
                .query((row, rowNumber) -> new StoredOrder(
                        row.getObject("order_id", UUID.class), row.getInt("quantity")))
                .single();

        if (existing.quantity() != request.quantity()) {
            return ResponseEntity.status(HttpStatus.CONFLICT).build();
        }
        return ResponseEntity.ok(new Receipt(existing.orderId()));
    }

    public record OrderRequest(int quantity) {}

    public record Receipt(UUID orderId) {}

    private record StoredOrder(UUID orderId, int quantity) {}
}
```

The test uses a `CyclicBarrier`, a JDK coordination point that holds each arriving thread until a specified number of threads arrive. A test-only Spring MVC interceptor waits at the barrier on the server side after handler mapping but before argument binding and controller invocation for the selected key. Starting two client requests at once does not prove that two requests are ever active on the server at once; the gate proves they both reach the handler boundary before either is released. It does not force a particular PostgreSQL lock schedule.

```mermaid
flowchart TD
    T["OrdersRaceTest"]
    A["Request A"]
    B["Request B"]
    G["Server gate"]
    O["OrdersController"]
    P["PostgreSQL"]
    C["Contract assertions"]
    T --> A
    T --> B
    A --> G
    B --> G
    G -->|Release both| O
    O --> P
    P -->|Write or read result| O
    O -->|Two HTTP replies| C
    P -->|Stored row count| C
```

1. **OrdersRaceTest** chooses a unique key and arms the gate for that key. It starts **Request A** and **Request B** with identical bodies and headers.
2. **Request A** and **Request B** each reach **Server gate** on a servlet request thread. The first thread waits; the second arrival releases both. A deadline turns a missing arrival into a failure instead of a hang.
3. **Server gate** allows each request to proceed to **OrdersController**. Either may reach the database first; the test must not assign the winner by request name.
4. **OrdersController** sends each insert to **PostgreSQL**. The database reports a successful insert or a conflict with the stored key. When the insert does nothing, the controller also reads the stored identifier and quantity.
5. **Contract assertions** check the two HTTP replies for one `201`, one `200`, and matching identifiers. They separately query **PostgreSQL** to verify that the single stored row has the expected identifier and quantity.

Put this test under `src/test/java`. The static container lives for the test class. The PostgreSQL image tag selects the server major version for the example; pin an approved image digest in CI when you need repeatable image inputs. The test uses a real JDK HTTP client and applies deadlines to both the server rendezvous and the client calls.

```java
package com.example.orders;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.TimeUnit;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;
import tools.jackson.databind.json.JsonMapper;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

@Testcontainers
@SpringBootTest(
        classes = {OrdersApplication.class, OrdersRaceTest.GateConfiguration.class},
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class OrdersRaceTest {
    @Container
    static final PostgreSQLContainer postgres =
            new PostgreSQLContainer("postgres:19");

    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry properties) {
        properties.add("spring.datasource.url", postgres::getJdbcUrl);
        properties.add("spring.datasource.username", postgres::getUsername);
        properties.add("spring.datasource.password", postgres::getPassword);
    }

    private final int port;
    private final JdbcClient jdbc;
    private final RequestGate gate;
    private final JsonMapper json = JsonMapper.builder().build();

    @Autowired
    OrdersRaceTest(@LocalServerPort int port, JdbcClient jdbc, RequestGate gate) {
        this.port = port;
        this.jdbc = jdbc;
        this.gate = gate;
    }

    @Test
    void concurrentReplaysReturnTheSameOrder() throws Exception {
        String key = UUID.randomUUID().toString();
        try (HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(3)).build()) {
            gate.arm(key);
            HttpResponse<String> first;
            HttpResponse<String> second;
            try {
                var firstCall = client.sendAsync(
                        request(key, 2), HttpResponse.BodyHandlers.ofString());
                var secondCall = client.sendAsync(
                        request(key, 2), HttpResponse.BodyHandlers.ofString());
                first = firstCall.get(15, TimeUnit.SECONDS);
                second = secondCall.get(15, TimeUnit.SECONDS);
            } finally {
                gate.disarm();
            }

            var statuses = java.util.stream.IntStream
                    .of(first.statusCode(), second.statusCode()).sorted().toArray();
            assertEquals(java.util.List.of(200, 201),
                    java.util.Arrays.stream(statuses).boxed().toList(),
                    () -> first.statusCode() + ": " + first.body()
                            + "\n" + second.statusCode() + ": " + second.body());

            UUID orderId = orderId(first.body());
            assertEquals(orderId, orderId(second.body()));

            var changed = client.send(request(key, 3), HttpResponse.BodyHandlers.ofString());
            assertEquals(409, changed.statusCode());

            assertEquals(1L, jdbc.sql("SELECT count(*) FROM orders WHERE request_key = :key")
                    .param("key", key)
                    .query(Long.class)
                    .single().longValue());
            assertEquals(orderId, jdbc.sql("SELECT order_id FROM orders WHERE request_key = :key")
                    .param("key", key)
                    .query(UUID.class)
                    .single());
            assertEquals(2, jdbc.sql("SELECT quantity FROM orders WHERE request_key = :key")
                    .param("key", key)
                    .query(Integer.class)
                    .single().intValue());
        }
    }

    private HttpRequest request(String key, int quantity) {
        return HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/orders"))
                .timeout(Duration.ofSeconds(12))
                .header("Content-Type", "application/json")
                .header("Idempotency-Key", key)
                .POST(HttpRequest.BodyPublishers.ofString(
                        "{\"quantity\":%d}".formatted(quantity)))
                .build();
    }

    private UUID orderId(String body) {
        var field = json.readTree(body).path("orderId");
        assertFalse(field.isMissingNode(), () -> "Missing orderId in " + body);
        return UUID.fromString(field.asText());
    }

    @TestConfiguration(proxyBeanMethods = false)
    static class GateConfiguration {
        @Bean
        RequestGate requestGate() {
            return new RequestGate();
        }

        @Bean
        WebMvcConfigurer raceGateConfigurer(RequestGate gate) {
            return new WebMvcConfigurer() {
                @Override
                public void addInterceptors(InterceptorRegistry registry) {
                    registry.addInterceptor(gate).addPathPatterns("/orders");
                }
            };
        }
    }

    static final class RequestGate implements HandlerInterceptor {
        private volatile ArmedGate armed;

        void arm(String key) {
            armed = new ArmedGate(key, new CyclicBarrier(2));
        }

        void disarm() {
            armed = null;
        }

        @Override
        public boolean preHandle(HttpServletRequest request, HttpServletResponse response,
                Object handler) throws Exception {
            ArmedGate current = armed;
            if (current != null && current.key().equals(request.getHeader("Idempotency-Key"))) {
                current.barrier().await(8, TimeUnit.SECONDS);
            }
            return true;
        }

        private record ArmedGate(String key, CyclicBarrier barrier) {}
    }
}
```

Run the focused test with Docker available to the Maven process:

```bash
mvn -Dtest=OrdersRaceTest test
```

The test's gate ensures overlap at the handler boundary. To make a regression test for the old check-then-insert algorithm deterministic, move the synchronization point to just after both requests observe the missing row and before either attempts the insert. That forces the stale observation the bug needs. Do not claim the test above forces both requests to reach any particular SQL statement in lockstep.

**Key points**
- A database constraint makes the promise hold across Orders replicas.
- Assert both the public responses and the stored state, without picking the winning request.
- Put coordination at the exact point the bug needs when you must force a specific interleaving.

## Under the Hood

Two processes matter here: the JVM running JUnit and Orders, and the PostgreSQL process in the container. The application and the test share a JVM, but the test does not call the controller directly. It opens HTTP connections to embedded Tomcat. That distinction changes which threads own the work and which state they share.

### Startup: From Annotation to Listening Port

The JUnit Jupiter extension installed by `@Testcontainers` starts the static `PostgreSQLContainer` for the test class. The container exposes PostgreSQL through a host port mapped by Docker. That mapping is separate from the HTTP port Boot will assign to Orders. By registering suppliers in `@DynamicPropertySource`, the test tells Spring where to obtain the actual database URL and credentials instead of assuming a fixed database port.

`@SpringBootTest` asks Spring Boot to build the application context for the test. The context holds the objects Spring constructs and wires for the application. Boot configures a `DataSource`, which hands out database connections, and wires `JdbcClient` to the JDBC infrastructure. The SQL initializer uses the `DataSource` to apply `schema.sql`; the MVC configuration registers the test interceptor. Neither the interceptor nor the test-specific database connection settings belong to the deployed application.

In the servlet context, `onRefresh()` creates embedded Tomcat but removes its connectors at that point. The connectors are the parts that accept network connections. `WebServerStartStopLifecycle` starts the server during `finishRefresh()`, after singleton beans are built, and the HTTP port becomes available. With `RANDOM_PORT`, the operating system supplies an available port; `@LocalServerPort` gives the test that actual value. Knowing both ports helps when a test fails before it has sent a single HTTP request.

### Runtime: From Two Requests to One Row

```mermaid
sequenceDiagram
    participant Test as JUnit test
    participant MVC as Spring MVC
    participant App as OrdersController
    participant JDBC as JdbcClient
    participant PG as PostgreSQL
    Test-)MVC: Send request A asynchronously
    Test-)MVC: Send request B asynchronously
    MVC->>MVC: Map both requests, preHandle waits until both arrive
    par Request that inserts
        MVC->>App: Bind arguments and invoke controller
        App->>JDBC: Execute INSERT
        JDBC->>PG: Execute INSERT
        PG-->>JDBC: One row inserted
        JDBC-->>App: Return 1
        App-->>MVC: Return 201 with receipt
        MVC-->>Test: Write 201 JSON reply
    and Matching replay
        MVC->>App: Bind arguments and invoke controller
        App->>JDBC: Execute INSERT
        JDBC->>PG: Execute INSERT
        Note over PG: The replay may wait for the competing insert to commit
        PG-->>JDBC: No row inserted
        JDBC-->>App: Return 0
        App->>JDBC: Read the existing order
        JDBC->>PG: Execute SELECT for key
        PG-->>JDBC: Return the stored row
        JDBC-->>App: Return mapped StoredOrder
        App-->>MVC: Return 200 with receipt
        MVC-->>Test: Write 200 JSON reply
    end
```

1. **JUnit test** sends request A and request B asynchronously. It waits for their replies on the test side; the HTTP client handles transport separately from the server request threads.
2. **Spring MVC** receives both requests through Tomcat. `DispatcherServlet` locates the matching handler and calls the registered interceptor's `preHandle` method on each request thread. The two threads meet at the gate; the volatile `armed` reference publishes the same gate to both.
3. **Spring MVC** proceeds on each thread when the gate releases. Its handler adapter resolves the header and request body, using a message converter to read JSON into `OrderRequest`, then invokes **OrdersController** independently for each call. The singleton controller has no mutable per-request fields.
4. **OrdersController** allocates a candidate identifier for each request and calls **JdbcClient**. **JdbcClient** binds the named arguments and uses Spring's JDBC infrastructure to execute prepared statements through connections from the pool. The pool supplies connections; it does not decide which insert wins.
5. **PostgreSQL** enforces the primary key using a unique index, a database structure that lets it find existing keys and reject duplicates. If an insert meets an uncommitted competing insert for the same key, it can wait for that transaction to finish. If the competing insert commits, the conflict clause makes the waiting insert do nothing. If it rolls back, the other insert can proceed. For the successful test case, **PostgreSQL** reports one inserted row for one call and zero for the other; **JdbcClient** returns each update count to **OrdersController**.
6. **OrdersController** on the zero-count path asks **JdbcClient** to read the existing order. **JdbcClient** sends a separate `SELECT` to **PostgreSQL**. With these auto-commit settings, that statement can see the committed winner; **PostgreSQL** returns the row, which **JdbcClient** maps to `StoredOrder`.
7. **OrdersController** returns `201` on the insert path and `200` on the matching replay path. **Spring MVC** uses message conversion to write both receipts as JSON and sends both replies to **JUnit test**. The diagram groups the replies by result, not arrival order; the `201` response can reach the client after the `200`.

The separate read matters. The conflicting row may have been committed by another transaction while the insert was waiting. A later statement can see that commit under the settings used here. Do not replace the two statements with a single statement that assumes every part of it sees rows committed after it started. Likewise, if you introduce a different transaction isolation level—the rules that decide which concurrent changes a transaction can see—retest the write path and how it handles database errors.

### See It Yourself

Add the following logger temporarily to the test's `application.yml`. It shows when Spring prepares the JDBC statements. The log does not prove which operation committed first.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Set breakpoints in `RequestGate.preHandle` and on the line after `.update()` in `OrdersController.place`. Use thread-only suspension and raise the test deadlines while stepping; suspending all threads at the first gate arrival prevents the second arrival. At the controller breakpoint, inspect `inserted` and the request thread. To watch a database wait, hold the first insert open in one PostgreSQL session with an explicit transaction, issue a conflicting insert from a second session, and inspect activity from a third session before committing or rolling back the first.

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocked_by
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND cardinality(pg_blocking_pids(pid)) > 0;
```

**Key points**
- The database port is registered before the context needs a connection; the HTTP port opens after singleton creation.
- Random-port tests cross a real HTTP boundary and run controller work on server threads.
- PostgreSQL decides who owns the key; the controller translates that decision into HTTP.

## Make Failures Useful in CI and Production

A failure should tell you what to investigate next. If Docker cannot start the database, you have an environment failure. If the requests do not both reach the gate, inspect request dispatch, test wiring, and thread availability. If the replies disagree about the order identifier, inspect application behavior. Keep the expected statuses, response bodies on failure, and database assertion in the test report. Avoid uploading credentials, production keys, or customer payloads.

```mermaid
flowchart TD
    S["Start targeted test"]
    I["Inspect Docker and startup logs"]
    G["Inspect request threads"]
    R["Inspect replies and stored row"]
    D["Run deployed smoke check"]
    S -->|Context never starts| I
    S -->|Gate times out| G
    S -->|Contract assertion fails| R
    S -->|Contract passes| D
```

1. **Start targeted test** with the real database and random HTTP port so the failure has a known scope.
2. If the context never starts, **Inspect Docker and startup logs** before investigating controller code. No HTTP assertion has run yet.
3. If the gate times out, **Inspect request threads** to find the missing arrival. A rejected request or a server configured to process only one request at a time can prevent rendezvous.
4. If a contract assertion fails, **Inspect replies and stored row** to distinguish response mapping from incorrect persistence. A matching row count alone does not prove both callers received the correct identifier.
5. If the contract passes, **Run deployed smoke check** after deployment to the test environment. This is where a wrong route, missing policy, or failed rollout becomes visible.

One common mistake is to put `@Transactional` on the random-port test and expect automatic cleanup. A Spring-managed test transaction is associated with the test thread. The HTTP writes happen on Tomcat request threads, so rolling back the test transaction does not undo them. The example uses a unique key for each run and drops the disposable database when the class finishes. If a larger suite shares a database, give parallel workers separate databases or schemas, or clean up by the keys each test owns. A blanket `TRUNCATE` can erase data that another test is still checking.

Do not repair flaky races by adding `Thread.sleep`. A sleep only delays one thread; it does not say what the other thread has done. Use a barrier or a latch, which is a signal one thread can wait for after another reaches a known point. Keep a timeout on that wait. Increase it only when the current deadline is shorter than a legitimate execution on the test runner, not to hide a request that never arrives.

Correctness for two callers does not imply acceptable behavior for two hundred. Requests contending for one key can wait on database locks while holding connections from the pool. Under load, unrelated requests then have to wait for a connection. Use a separate load test with both unique and repeated keys, and observe request latency, pool waits, and database lock waits. Give the database operation and the HTTP request bounded budgets. A client giving up is not proof that the server rolled back; a lost `201` is exactly why the replay contract exists.

**Key points**
- Classify startup, coordination, and contract failures separately.
- Isolate database state explicitly; test-thread rollback does not cross HTTP.
- Prove the race behavior in a targeted test and measure contention in a load test.

## What Advanced Microservice Testing Is NOT

```mermaid
flowchart TD
    Q["What remains unproven?"]
    M["Database behavior"]
    S["Deployed routing"]
    L["Behavior under load"]
    Q -->|Only mocked collaborators| M
    Q -->|Only local integration| S
    Q -->|Only two callers| L
```

1. **What remains unproven?** After a green suite, name the missing evidence before you add a new test.
2. **Database behavior** remains unproven when all collaborators are mocked. Predetermined return values do not exercise constraints or lock waits.
3. **Deployed routing** remains unproven when integration tests run only against a local port. The gateway and the deployed configuration are outside that boundary.
4. **Behavior under load** remains unproven when only two callers are involved. The test checks a correctness property, not the number of competing requests the deployment can support.

### Not a Mock of Every Dependency

A mock is a replacement object that returns configured answers or records how it was called. Use one for a narrow decision, such as checking what Orders does when a dependency reports a timeout. Do not configure a mocked repository to return “missing” on the first call and “found” on the second, then treat that as evidence about a database race. The setup has already chosen the order of events the test needs to discover.

### Not a Full-System Test for Every Scenario

A full-system test exercises several deployed components together. Use a few for critical paths that genuinely cross service boundaries. Do not require a gateway, a payment service, and a message broker just to check an Orders primary key. When that test fails, those extra components make diagnosis slower without adding evidence about the key.

### Not Proof of Exactly-Once Side Effects

The test proves that repeated requests for this key and quantity return the same stored order. It does not prove an email is sent once or a payment is captured once. If Orders later triggers those effects, add tests at the boundary where they are recorded and delivered. For example, if an event is recorded in the same transaction as the order, check that both records commit or roll back together. Then test what the receiver does when the delivery is repeated.

**Key points**
- Use mocks for decisions, not as evidence of database concurrency.
- Reserve full-system tests for promises that cross deployed boundaries.
- State the scope of repeat handling: one stored order is not proof of one external effect.

## Putting It All Together

Make the race test part of the normal build, not a command somebody runs after an incident. Its name ends in `Test`, so Maven's standard test phase includes it. Build the artifact after the tests pass. Deploy that same artifact to the test environment so the smoke check covers what you intend to promote, not a second build with different inputs.

```mermaid
flowchart LR
    B["Maven verification"]
    I["Verified Orders image"]
    T["Test environment"]
    S["Gateway smoke check"]
    P["Promote the same image"]
    B -->|Tests pass| I
    I -->|Deploy by digest| T
    T -->|Route is ready| S
    S -->|Replies match contract| P
```

1. **Maven verification** runs the automated suite, including the race test against disposable PostgreSQL. A failure stops the build before packaging a release image.
2. **Verified Orders image** packages the artifact from that successful build. Record its digest, the content identifier that pins the image to exact bytes.
3. **Test environment** runs the image addressed by that digest. Wait until its route is ready before issuing the smoke requests.
4. **Gateway smoke check** sends a new request and one repeat through the configured Orders route. It verifies the two statuses and matching identifiers, using a test identity and a fresh key.
5. **Promote the same image** after the check passes. If it fails, keep the release out of production and retain the responses and deployment logs for diagnosis.

The build runner needs Java 25, Maven, and access to Docker. Start with `mvn --batch-mode verify`; retain the test reports even when compilation succeeds but a test fails. The following smoke script is for a test environment whose gateway forwards `/orders`. It needs Bash, `curl`, `jq`, and `uuidgen`. The `ORDERS_TOKEN` is a test credential already accepted by that gateway. The script creates one order; use an isolated test account and an approved cleanup or retention policy.

```bash
set -euo pipefail

: "${ORDERS_BASE_URL:?Set the test gateway base URL}"
: "${ORDERS_TOKEN:?Set a test bearer token}"
key="$(uuidgen)"
work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

post_order() {
    local reply_file="$1"
    curl --silent --show-error --max-time 10 \
        --output "$reply_file" --write-out '%{http_code}' \
        --header "Authorization: Bearer ${ORDERS_TOKEN}" \
        --header "Idempotency-Key: ${key}" \
        --header 'Content-Type: application/json' \
        --data '{"quantity":2}' \
        "${ORDERS_BASE_URL%/}/orders"
}

first_status="$(post_order "$work_dir/first.json")"
second_status="$(post_order "$work_dir/second.json")"
if [[ "$first_status" != 201 || "$second_status" != 200 ]]; then
    printf 'Expected HTTP 201 then 200, got %s then %s\n' \
        "$first_status" "$second_status" >&2
    exit 1
fi

first_id="$(jq -er '.orderId | strings | select(length > 0)' "$work_dir/first.json")"
second_id="$(jq -er '.orderId | strings | select(length > 0)' "$work_dir/second.json")"
[[ "$first_id" == "$second_id" ]] || {
    printf 'Order identifiers differ across the replay\n' >&2
    exit 1
}
```

The smoke calls are deliberately sequential. They check that requests using the test credential get `201` and then `200` through the deployed route, with the same nonempty `orderId` string in both replies. They do not directly inspect the forwarded header or the stored row. They do not try to schedule a database race across the gateway. Leave that to the controlled test, where a failure tells you what the two requests and the database actually did.

**Key points**
- Run the narrow concurrency regression before building the deployment image.
- Check routing and the public contract against the deployed image, then promote it by digest.
- Keep each test's claim narrow enough that a failure tells you where to look.
