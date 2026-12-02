# Profiling a Slow Endpoint

The orders page shows 25 recent orders. It feels quick on your laptop, but during the morning rush some requests take more than a second. The page has not grown. The database is not out of disk space. You need to know where the time goes before you decide what to change.

You could cache the page, but customers expect to see a newly placed order immediately. You could let the application open more database connections, but that might send more work to a database that is already busy. Both changes cost something, and neither explains why a page of 25 orders is slow.

You measure the endpoint with several clients making requests at once. Requests spend time waiting for database connections, yet a recording of the Java process shows little application code running on the CPU. You then count the SQL statements for one request: one statement finds the orders, and 25 more look up their customers.

You replace those lookups with one query that returns the order and customer fields together. Then you repeat the same load test and check whether the endpoint got faster *and* whether the database did less work. The useful result is not a faster run by itself. It is an explanation you can test again.

**Profiling a slow endpoint means collecting evidence about where a request runs, waits, and repeats work so you can fix the part that actually limits it.**

## Start With the Slow Request

Start with a route, an input, and a condition: `GET /orders/recent` with 25 orders in the response and several clients calling it at once. A route alone is not a reproduction. The same SQL can behave differently with a larger table, many orders per customer, or other requests competing for connections. Write down the dataset, the application build, the number of concurrent clients, and whether the run started cold or after a warmup.

Latency is elapsed time from an observer’s point of view. A client can include connection setup, network travel, and response download in its measurement. A timer inside the application starts later and cannot account for everything the client sees. Pick a boundary before comparing two numbers.

The 95th percentile, or p95, is the latency at or below which roughly 95 percent of observations fall. It is useful because an average can hide the smaller group having a bad experience. Check the response count and errors beside it. A test that rejects half its requests quickly can have a better-looking latency number and a worse outcome.

```mermaid
flowchart LR
    Client["Client"] --> Worker["Servlet worker"]
    Worker -->|Request and return a connection| Pool["Connection pool"]
    Pool -->|Lend a connection| Worker
    Worker -->|Send SQL over the borrowed connection| DB["PostgreSQL"]
    DB -->|Return rows over that connection| Worker
    Worker --> Body["JSON response"]
    Body --> Client
```
1. The **Client** sends a request that reaches a **Servlet worker**, a thread that runs the Java code for a synchronous web request. Work can queue before a worker handles it.
2. The **Servlet worker** asks the **Connection pool** for a connection. The pool keeps database connections open for reuse, but can lend out only as many as it has available.
3. With a connection borrowed from the **Connection pool**, the worker sends SQL to **PostgreSQL**. The pool is not a separate service that executes the SQL.
4. **PostgreSQL** sends results back to the **Servlet worker** on that connection. The worker converts result rows into Java values and may issue more SQL before returning the connection.
5. The **Servlet worker** prepares the **JSON response** by turning those Java values into response bytes. That conversion is called serialization.
6. The **JSON response** reaches the **Client**, whose elapsed time includes work and waits outside the controller as well.

Keep three questions separate. What ran on a CPU? What waited for a resource? How many times did the request do the same kind of work? CPU profiling can help answer the first; standard JFR execution samples show sampled Java stacks, not measured CPU time. Connection timing can help answer the second, and a statement count can answer the third. None of them replaces the others.

For this lesson, use a synchronous Spring MVC application with platform threads, meaning ordinary Java threads backed by operating-system threads. A single worker calls JDBC, the Java database API, and stays occupied while the call waits for PostgreSQL. Keeping that execution model fixed makes the baseline easier to interpret.

**Key points**
- Reproduce a route with a known dataset, response size, and client concurrency.
- Compare latency at the same boundary and count errors as well as successes.
- Running, waiting, and repeating work require different evidence.

## Make the Extra Work Visible

Use a Spring Boot Maven project with `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, `spring-boot-starter-actuator`, and the PostgreSQL JDBC driver, `org.postgresql:postgresql`. Use Spring Boot 4.2.0 dependency management and Java 25. The example uses JDBC directly so you can see each database call without first learning how an object-relational mapper loads related objects.

In a disposable PostgreSQL environment, create a login role named `orders_app` with a password and create `orders_lab` with `orders_app` as its owner. Connect to `orders_lab` as `orders_app` to run the schema and seed SQL, then set `ORDERS_DB_PASSWORD` to that role’s password before starting the application. The data assigns each order an existing customer; the foreign key enforces that rule.

```sql
CREATE TABLE customers (
    id bigint PRIMARY KEY,
    display_name text NOT NULL
);

CREATE TABLE orders (
    id bigint PRIMARY KEY,
    customer_id bigint NOT NULL REFERENCES customers(id),
    total_cents bigint NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE INDEX orders_recent_idx ON orders (created_at DESC, id DESC);

INSERT INTO customers (id, display_name)
SELECT id, 'Customer ' || id
FROM generate_series(1, 1000) AS series(id);

INSERT INTO orders (id, customer_id, total_cents, created_at)
SELECT id, 1 + ((id - 1) % 1000), 1999,
       TIMESTAMPTZ '2026-11-01 00:00:00+00' + id * INTERVAL '1 second'
FROM generate_series(1, 100000) AS series(id);

ANALYZE customers;
ANALYZE orders;
```

The index gives PostgreSQL an access path in the requested order. It does not tell you which plan PostgreSQL will choose. The `id` tie-breaker makes the result order deterministic when timestamps match, so a change in query shape does not quietly change which 25 orders the endpoint returns.

For both versions, start with the same `src/main/resources/application.yml`. The pool cap is deliberately small for the lab; it is not a recommendation for production. The `metrics` management endpoint lets you inspect measurements from the running process. The histogram setting requests percentile buckets for `http.server.requests`. To estimate percentiles from those buckets, add a compatible metrics registry and backend; the lab’s `/actuator/metrics` endpoint does not expose the buckets. Expose these management endpoints only in an isolated lab here.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders_lab
    username: orders_app
    password: ${ORDERS_DB_PASSWORD}
    hikari:
      maximum-pool-size: 4
  threads:
    virtual:
      enabled: false

management:
  endpoints:
    web:
      exposure:
        include: health,metrics
  metrics:
    distribution:
      percentiles-histogram:
        http.server.requests: true
```

Put each public type in its matching file under `src/main/java/com/example/orders`. The application entry point locates the controller and reader in that package. The response record contains exactly the three fields the page needs.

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

```java
package com.example.orders;

public record OrderSummary(long orderId, String customer, long totalCents) {}
```

```java
package com.example.orders;

import java.util.List;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class RecentOrdersController {
    private final RecentOrdersReader reader;

    public RecentOrdersController(RecentOrdersReader reader) {
        this.reader = reader;
    }

    @GetMapping("/orders/recent")
    public List<OrderSummary> recent() {
        return reader.read();
    }
}
```

### The Baseline: A Query Inside a Loop

An N+1 query pattern starts with one query that returns N rows and then issues another query for each row. It can be explicit, as it is here, or come from code that loads related data on demand. `JdbcTemplate` runs a query, maps the rows through a function you supply, and returns the resulting Java values. Here the application finishes mapping the order rows before it starts the customer lookups.

```java
package com.example.orders;

import java.util.List;

import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
@Profile("!joined")
public class RecentOrdersReader {
    private final JdbcTemplate jdbc;

    public RecentOrdersReader(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public List<OrderSummary> read() {
        List<OrderRow> orders = jdbc.query("""
                SELECT id, customer_id, total_cents
                FROM orders
                ORDER BY created_at DESC, id DESC
                LIMIT 25
                """, (result, rowNumber) -> new OrderRow(
                result.getLong("id"),
                result.getLong("customer_id"),
                result.getLong("total_cents")));

        return orders.stream().map(this::withCustomer).toList();
    }

    private OrderSummary withCustomer(OrderRow order) {
        // Wrong: each order triggers a separate database call.
        String customer = jdbc.queryForObject(
                "SELECT display_name FROM customers WHERE id = ?",
                String.class, order.customerId());
        return new OrderSummary(order.id(), customer, order.totalCents());
    }

    private record OrderRow(long id, long customerId, long totalCents) {}
}
```

### The Fix: Return the Fields Together

To run both versions without changing the route, first change the controller’s constructor parameter and field type from `RecentOrdersReader` to `OrdersReader`. Also change the baseline class declaration to `public class RecentOrdersReader implements OrdersReader`. The separate interface allows Spring to inject the reader selected by the active profile, a named configuration choice. Leave `joined` inactive for the baseline and activate it for the fix.

```java
package com.example.orders;

import java.util.List;

public interface OrdersReader {
    List<OrderSummary> read();
}
```

```java
package com.example.orders;

import java.util.List;

import org.springframework.context.annotation.Profile;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
@Profile("joined")
public class JoinedOrdersReader implements OrdersReader {
    private final JdbcTemplate jdbc;

    public JoinedOrdersReader(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public List<OrderSummary> read() {
        return jdbc.query("""
                SELECT orders.id AS order_id, customers.display_name,
                       orders.total_cents
                FROM orders
                JOIN customers ON customers.id = orders.customer_id
                ORDER BY orders.created_at DESC, orders.id DESC
                LIMIT 25
                """, (result, rowNumber) ->
                // Right: map customer data from the same result row.
                new OrderSummary(
                        result.getLong("order_id"),
                        result.getString("display_name"),
                        result.getLong("total_cents")));
    }
}
```

A join combines rows that match a condition. Here each order references exactly one customer, so the join does not multiply order rows. That fact makes `LIMIT 25` mean the same thing in both versions. A join to order items would be different: one order could occupy several result rows. Do not apply the same limit to such a join and assume you still return 25 orders.

```mermaid
flowchart LR
    Base["Baseline"] --> Orders["25 order rows"]
    Orders --> Lookups["25 customer queries"]
    Lookups --> Result["25 summaries"]
    Fix["Joined reader"] --> Query["One joined query"]
    Query --> Result
```
1. The **Baseline** reads **25 order rows** with one SQL statement.
2. The **25 order rows** trigger **25 customer queries**, one per order. Those queries run sequentially on the request thread.
3. The **25 customer queries** supply the names needed to build **25 summaries**. The baseline has issued 26 application queries for the seeded page.
4. The **Joined reader** issues **One joined query**, asking PostgreSQL to match the orders and customers before sending data back.
5. **One joined query** returns the fields required to build the same **25 summaries** without another trip to the database.

The join does not make the customer lookups free. PostgreSQL still has to match the rows, and it may choose to look up a customer for each order internally. The improvement you can predict from the code is fewer statements sent by Java. The improvement in latency is something you measure.

**Key points**
- Count statements per request before trying to speed up each statement.
- Fetch the response fields together when the relationship preserves the response row count.
- Keep the route, returned fields, and ordering fixed when comparing implementations.

## Under the Hood

### What Spring Builds at Startup

When you write `@GetMapping("/orders/recent")`, you are declaring a route, not registering a separate servlet. During application context initialization, Spring MVC’s `RequestMappingHandlerMapping` discovers the controller method and registers mapping information associated with a `HandlerMethod`, which identifies the controller and the Java method to invoke. At request time, Spring matches the HTTP method and path against the registered mappings. It does not scan controller annotations again for every URL.

Spring chooses the reader bean from the active profiles and injects it into `RecentOrdersController`. With the listed dependencies and database settings, Boot configures a `HikariDataSource`, the connection pool’s entry point, and a `JdbcTemplate` that uses the data source. A data source bean existing at startup does not prove that every physical connection is ready. Warm both runs before drawing conclusions about steady-state latency.

### What Runs for One Request

The sequence shows the baseline after warmup. Each arrow describes a runtime call or return, not a new thread. The database server runs separately from the Java application.

```mermaid
sequenceDiagram
    participant Tomcat as Tomcat
    participant MVC as MVC
    participant App as Controller and reader
    participant JDBC as JDBC and pool
    participant DB as PostgreSQL
    Tomcat->>MVC: Dispatch GET
    MVC->>App: Invoke recent
    App->>JDBC: Query recent orders
    JDBC->>DB: Execute order SQL
    DB-->>JDBC: Return order rows
    JDBC-->>App: Return order list
    loop Once per order
        App->>JDBC: Query customer name
        JDBC->>DB: Execute customer SQL
        DB-->>JDBC: Return customer row
        JDBC-->>App: Return customer name
    end
    App-->>MVC: Return summaries
    MVC-->>Tomcat: Write JSON body
```
1. **Tomcat** dispatches the GET request to **MVC** on a servlet worker. `DispatcherServlet` coordinates the request.
2. **MVC** finds the registered route, and `RequestMappingHandlerAdapter` invokes `recent` in **Controller and reader**. The controller delegates to the reader selected at startup.
3. **Controller and reader** asks **JDBC and pool** for the recent orders. `JdbcTemplate` obtains a connection through `DataSourceUtils`; in this example there is no Spring transaction binding a connection to the thread.
4. **JDBC and pool** lends a connection to the worker, and the PostgreSQL JDBC driver sends the order SQL to **PostgreSQL**. If the pool has no connection available, the worker waits before it can send that statement.
5. **PostgreSQL** executes the query and sends the order rows to **JDBC and pool**. The JDBC driver exposes the rows as a `ResultSet`.
6. **JDBC and pool** maps the rows into an order list and returns it to **Controller and reader**. For this nontransactional call, the borrowed connection is returned to the pool before the list is handed back.
7. Once per order, **Controller and reader** asks **JDBC and pool** for a customer name. Each call again needs a connection, though it may get the same physical connection as before.
8. **JDBC and pool** sends the customer SQL with the bound customer ID to **PostgreSQL**. That is another statement to execute, even if the customer row is already in database memory.
9. **PostgreSQL** returns the customer row to **JDBC and pool**.
10. **JDBC and pool** releases the connection and returns the customer name to **Controller and reader**, which builds a summary. The loop repeats until every order has a summary.
11. **Controller and reader** returns the summary list to **MVC**. The application has materialized the data; serialization does not need another database call.
12. **MVC** treats the list as a response body and uses a JSON message converter to write it to the servlet response managed by **Tomcat**.

The pool’s job is to reuse a limited set of physical connections and coordinate access when borrowers compete. Closing a borrowed Hikari connection returns it to the pool rather than normally closing the underlying connection. Reuse saves connection setup; it does not remove the application’s 26 executions. With four connections and competing requests, one request can give a connection back after the order query and then wait again to get one for its first customer query.

This distinction matters when reading timings. A slow `JdbcTemplate` call can include acquisition, SQL execution, network wait, and row mapping. A PostgreSQL plan describes database execution, not the preceding wait for a pool connection. Conversely, a worker waiting in the pool says nothing by itself about whether the pool is too small, the queries hold connections too long, or another endpoint is taking the connections.

### What the Profiler Sees

Java Flight Recorder, or JFR, records events from the JVM into a recording you can inspect after a run. A JFR *event* is a record of something observed, such as a sampled stack or a thread parking. HotSpot can collect execution samples while the application runs. A sampled stack is a snapshot of the active method calls on a thread, not a stopwatch around those methods. A method that appears in many execution samples deserves investigation; a thread stalled on a resource can account for substantial elapsed time without appearing hot in those samples.

Events such as `jdk.ThreadPark` and `jdk.SocketRead` provide a different view when those events are recorded. Parking suspends a thread until it can proceed or is woken; a socket read receives bytes from a network connection. Look at the event duration and stack together. A park under connection acquisition is a different lead from a read under the PostgreSQL driver, and a socket read alone does not reveal which database operation took the time. Event settings and thresholds also mean not every short wait appears in the file.

The joined reader follows the same dispatch and serialization path. It replaces the order-query-plus-loop portion with one call to `JdbcTemplate`. It reduces the number of opportunities to wait for a connection per request, not just the number of SQL strings in the source.

### See It Yourself

Use `jcmd -l` to find the application JVM’s process ID. With a Java 25 JDK, run the following on the same machine, as the same operating-system user, and from the application JVM’s working directory. The JVM writes the relative `filename` there, and the `jfr` commands below read it from that directory. Set `PID` to that process ID. Start the recording once the app is warm, then run your workload during the recording window.

```bash
jcmd "$PID" JFR.start name=orders settings=profile duration=60s filename=orders.jfr

# After the recording finishes:
jfr summary orders.jfr
jfr print --events jdk.ExecutionSample,jdk.ThreadPark,jdk.SocketRead \
  --stack-depth 24 orders.jfr
```

For a separate, single-request diagnostic run, add this logging configuration to `application.yml`. It lets you see the SQL submitted through `JdbcTemplate`, including repeated executions with placeholders. Do not enable it for the timed comparison: writing logs changes the work each request does, and concurrent requests interleave their statements.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

Put breakpoints in `DispatcherServlet.doDispatch`, `RecentOrdersReader.read`, and `HikariDataSource.getConnection` if you want to see the call order with one request. A breakpoint is useful for inspecting control flow, but pausing a worker invalidates the timing and can keep a borrowed connection occupied.

**Key points**
- Spring registers route mappings at startup; a Tomcat worker follows them for each request.
- A reused connection still carries a new execution for every query.
- Standard JFR execution samples show observed Java stacks; duration events can show where threads wait.
- Verify call counts separately from the load run you use to compare latency.

## Measure Under Load Without Fooling Yourself

Run a load test from a separate process so the client does not run on the application’s request threads. The following uses ApacheBench, `ab`, as a small lab driver. First warm the application with one client. Then make requests with 16 clients active at once. The commands reuse HTTP connections where possible so the test is not mainly a measurement of connection setup. Record failures and any non-success responses along with the latency distribution.

```bash
ab -k -n 200 -c 1 http://localhost:8080/orders/recent
ab -k -n 2000 -c 16 http://localhost:8080/orders/recent
```

This driver sends more requests as prior ones finish. That makes it useful for a controlled comparison, but it does not model traffic arriving at a fixed rate while the server falls behind. In production, new work can keep arriving during a stall. Requests then pile up, and the wait for a worker or connection can dominate the time spent executing the endpoint. Do not turn the lab’s request rate into a claim about production capacity.

```mermaid
flowchart LR
    Tail["High client p95"] --> Pool["Check pool waits"]
    Pool --> Count["Count endpoint SQL"]
    Count --> Plan["Inspect expensive SQL"]
    Tail --> JFR["Inspect JVM recording"]
    JFR --> Scope["Check other request work"]
```
1. **High client p95** tells you where to start: pick the affected route and the time window in which latency climbed.
2. From **High client p95**, **Check pool waits** to see whether servlet workers are waiting to acquire database connections. Look for waits during the same time window, not just an active-connection count after traffic has passed.
3. From **Check pool waits**, **Count endpoint SQL**. Repeated calls can make workers compete for connections even when each individual statement is fast.
4. From **Count endpoint SQL**, **Inspect expensive SQL** if the endpoint still spends significant time in the database, or if one statement accounts for most of the measured database work.
5. Also go from **High client p95** to **Inspect JVM recording**. Check for execution samples in Java code and for recorded waits, rather than assuming every slow request is database-bound.
6. From **Inspect JVM recording**, **Check other request work** such as row mapping, JSON serialization, or contention between threads if the relevant stacks point there. Investigate the work that has evidence, not every possible source of latency.

In the lab, the management endpoint can give you the route’s recorded request count and elapsed time. Inspect `/actuator/metrics` for available meter names, then check the pool’s pending and acquisition measurements. A pending value is a snapshot of waiters. Acquisition timing records how long acquisition operations took; compare observations over the same run instead of comparing cumulative totals from processes with different uptimes.

```bash
curl -fsSG http://localhost:8080/actuator/metrics/http.server.requests \
  --data-urlencode 'tag=uri:/orders/recent' \
  --data-urlencode 'tag=method:GET'

curl -fsS http://localhost:8080/actuator/metrics/hikaricp.connections.pending
curl -fsS http://localhost:8080/actuator/metrics/hikaricp.connections.acquire
```

The Actuator `metrics` response is a diagnostic view, not a p95 report. Use the load driver’s distribution for the client comparison or a metrics backend configured to compute a percentile over the appropriate server-side histogram. Do not average percentile values from independent instances and call the result the fleet percentile. Aggregate compatible bucket counts first if you need a combined estimate.

### Ask PostgreSQL a Narrow Question

Once the count is down to one, use PostgreSQL to check how it executes that statement. A query plan describes the operations PostgreSQL chose. `EXPLAIN (ANALYZE, BUFFERS)` runs the query and reports observed work, including row counts and buffer activity. Run it against the lab data first. For this read query, it still uses database resources; `ANALYZE` is not the option to reach for casually on a busy production server.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT orders.id AS order_id, customers.display_name, orders.total_cents
FROM orders
JOIN customers ON customers.id = orders.customer_id
ORDER BY orders.created_at DESC, orders.id DESC
LIMIT 25;
```

Look for how PostgreSQL finds the recent orders, how many rows each operation actually processes, and whether a node runs repeatedly. Do not sum all node times as if they were independent: parent work can include time spent in child operations. A database node that loops over customers is not the same as a Java loop that sends 25 statements. You removed round trips without forbidding PostgreSQL from choosing repeated local lookups.

### Change One Limit at a Time

A larger connection pool can lower acquisition waits if the database has useful capacity left. It can also move the queue into PostgreSQL, where more active sessions compete for CPU, memory, or locks. For this comparison, leave the pool at four in both runs. If the joined version helps at the same pool size, you can distinguish reduced demand from extra capacity.

Keep diagnostics bounded in production. Start with a short recording on one instance and look at the application’s health while it runs. Treat recordings and query logs as operational data that may contain sensitive details, restrict access, and set a retention limit. Unbounded logging can add disk and CPU pressure precisely when the server has the least headroom.

**Key points**
- Compare warm runs with the same workload, pool cap, and success criteria.
- Pool waits, SQL counts, query plans, and stack samples describe different parts of latency.
- `EXPLAIN (ANALYZE, BUFFERS)` executes the SQL; it does not measure application queueing.
- Increasing capacity and reducing work are different experiments.

## What Profiling Is NOT

```mermaid
flowchart LR
    Evidence["Request evidence"] --> Work["Remove repeated work"]
    Evidence --> Waiting["Find the wait owner"]
    Evidence --> Verify["Repeat the measurement"]
```
1. **Request evidence** can tell you to **Remove repeated work**. In this example, the count of 26 statements points to the customer lookups.
2. **Request evidence** can tell you to **Find the wait owner**, meaning the resource the request is waiting for. A pool wait calls for a different investigation from a worker waiting on a SQL result.
3. **Request evidence** tells you what to check when you **Repeat the measurement**. Verify that the suspected cause changed and that the client saw an improvement without more errors.

### Not a Reason to Cache First

A cache stores a result so you can reuse it instead of recomputing it. It would reduce SQL for hits on the recent-orders page, but cache misses would still run the old query loop. Cache expiry can bunch misses together, and caching the whole page introduces a decision about how stale the newest order is allowed to be. Fixing 25 avoidable round trips changes the uncached path, including the first request after a restart. Consider caching only if you still have repeated computation or reads worth avoiding and the freshness contract allows it.

### Not a Search for the Hottest Method

A CPU-heavy method is a useful lead when CPU is the scarce resource. A hot stack does not explain a pool wait by itself, but CPU-heavy work done while holding a connection can make other requests wait longer to borrow one. Likewise, a large number of samples in the JSON converter does not mean serialization consumed most of client latency. It may just be the most visible part of the time Java spent running. Check absolute time at the request boundary and establish whether threads were running or waiting before optimizing the tallest stack.

### Not a Microbenchmark of the Controller

A microbenchmark measures a small operation under controlled conditions. It is useful if you have identified, for example, an expensive transformation of a collection and want to compare two implementations. Calling `recent()` with a mocked reader cannot measure database connections, network calls, Tomcat scheduling, or HTTP serialization. Use a request-level test to prove the endpoint improved. Use a microbenchmark only after you have isolated a small piece of work and know that improving it would matter.

**Key points**
- A cache changes when work happens; it does not fix the work done on a miss.
- The hottest stack and the largest source of request latency can be different.
- Test at the boundary where the original symptom was observed.

## Putting It All Together

Build once and use the same JAR for both modes. Keep SQL DEBUG logging out of the packaged configuration. For the untimed checks, append `--logging.level.org.springframework.jdbc.core.JdbcTemplate=DEBUG` to each `java -jar` command. These commands assume the Maven project is named `orders`, has version `0.0.1-SNAPSHOT`, and uses the Spring Boot Maven plugin to produce an executable JAR.

```bash
mvn package

java -jar target/orders-0.0.1-SNAPSHOT.jar

# Stop the baseline before starting the joined run.
SPRING_PROFILES_ACTIVE=joined java -jar target/orders-0.0.1-SNAPSHOT.jar
```

With no writes during the test, send one successful request to each reader. Compare the order IDs, their order, the customer names, and the totals, and count the SQL executions for each request. Once those checks pass, launch each mode again without the DEBUG argument. Warm and time the baseline, stop it, then warm and time the joined reader.

```mermaid
flowchart LR
    Verify["Verify responses and SQL counts"] --> Baseline["Warm and time baseline"]
    Baseline --> Change["Restart with joined reader"]
    Change --> Same["Repeat warmup and workload"]
    Same --> Check["Check timed-run errors"]
    Check --> Decide["Compare p95 and pool waits"]
    Decide --> Record["Record the result"]
```
1. **Verify responses and SQL counts** checks correctness and confirms the expected statement counts before either timed run.
2. **Warm and time baseline** measures the original implementation with SQL logging off and the pool cap fixed.
3. **Restart with joined reader** selects the fix without changing the route or response type.
4. **Repeat warmup and workload** uses the same warmup procedure and client settings, with SQL logging still off.
5. **Check timed-run errors** verifies that the latency results represent comparable successful work.
6. **Compare p95 and pool waits** pairs the client-facing measurement with evidence about the expected reduction in contention.
7. **Record the result** captures what changed, what did not, and the conditions under which you observed it.

You can predict the application’s query count from the code: with the seeded data, the baseline runs 26 statements and the joined reader runs one. You cannot predict the new p95 from that ratio. If the query count falls but client p95 does not, keep the observations separate. You confirmed fewer SQL executions, but not an improvement in client p95 or an explanation for why it stayed flat. Check the remaining statement, measurement boundaries, and JFR evidence before choosing the next change.

Write the handoff so another engineer can repeat it: which build and data you used, what clients requested, which resource was waiting, what changed, and how you checked it. That record is more valuable than a profiler screenshot. It connects a user-visible problem to a specific mechanism and to a test that could prove your explanation wrong.

**Key points**
- Check response equivalence before claiming a performance improvement.
- Verify both the mechanism you changed and the outcome the client sees.
- If the outcome does not move, follow the next measurement instead of defending the fix.
