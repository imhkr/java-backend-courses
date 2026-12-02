# Debugging Latency

At 10:04, the on-call engineer gets a report that `GET /orders/8421/summary` takes nearly a second. It usually takes less than 200 milliseconds. The request loads an order from PostgreSQL and asks a pricing service for a shipping quote. Both services are still returning successful responses.

The first suspect is PostgreSQL. An engineer runs the order lookup directly and gets a fast result. Another checks the pricing service and finds that it still generates quotes quickly. Neither check explains why customers wait.

Then the team measures the gaps between those operations. The order service keeps a database connection checked out while it waits for the quote. During a traffic burst, all connections are in use. New requests wait for one before they can even send SQL.

The fix is to finish the database work before calling pricing. At the same arrival rate, connection waits fall and the slowest successful requests finish sooner. The SQL and the pricing service have not changed.

**Latency debugging is the practice of tracing a slow request from the caller’s clock to the work and waits that determine when it can finish.**

## Start With the Slow Request

Start with the question the incident asks: *Which requests got slower, and where did their extra time go?* “The order service is slow” is too broad. “Successful order summaries got slower from 10:04 to 10:09 while comparable routes stayed steady” tells you what to measure and where to look.

**Elapsed time** is the time from a start to an end on the same clock. A caller measuring elapsed time sees connection setup, network travel, any intermediate queues, the server’s work, and response transfer. A server-side measurement starts later and can end earlier. A fast server measurement does not prove the caller got a fast response.

A **percentile** describes a population. If the 95th percentile, or p95, is 800 ms, roughly 95% of observations are at or below that value. The slow end of the distribution is the **tail**. A p95 does not identify a request to investigate, and an average can improve while the tail gets worse. Always look at request count alongside a percentile: a few slow observations mean something different on a route that receives ten requests than on one that receives ten thousand.

```mermaid
flowchart LR
    C["Caller clock"] --> E["Edge wait"]
    E --> W["Tomcat dispatch"]
    W --> D["Database access"]
    D --> P["Pricing call"]
    P --> R["Response transfer"]
    R --> F["Caller stops clock"]
```
1. **Caller clock** starts before the caller sends the request, so it captures time the order service may never see.
2. **Edge wait** accounts for any time spent at an intermediary, such as a gateway waiting for an upstream connection.
3. **Tomcat dispatch** assigns work to a servlet request thread. When those threads are busy, a request can wait before application code starts.
4. **Database access** includes borrowing a connection, sending SQL, receiving results, and mapping them to Java values. A short statement duration measured on the affected request can rule out that measured interval as the main source of delay; a fast execution in a separate test cannot.
5. **Pricing call** waits for the downstream response. In the first implementation, the order service still owns its database connection during this wait.
6. **Response transfer** sends the result back to the caller. A slow reader or a large response can make this part visible in the caller’s measurement.
7. **Caller stops clock** when its chosen boundary is reached. For a full-response measurement, that boundary is the last byte, not the first.

For one request, `curl` can separate time to first response byte from time to completion. Its time fields are in seconds and are cumulative from the start of the transfer. Connection and TLS timings are useful against the same HTTPS entry point your clients use. The local HTTP example does not perform TLS.

```bash
curl --silent --show-error --output /dev/null \
  --write-out 'status=%{http_code} connect=%{time_connect} tls=%{time_appconnect} first_byte=%{time_starttransfer} total=%{time_total}\n' \
  http://localhost:8080/orders/8421/summary
```

For a population, use measurements from the same time window, route, and outcome. An **HTTP route template** is the pattern `/orders/{orderId}/summary`, not the individual URL `/orders/8421/summary`. Group by the template so that every order contributes to the same route. Do not make the order ID a metric label: each distinct label combination is a separate time series, and the number of orders can grow without bound.

A **histogram** counts observations in duration buckets. The following PromQL assumes the order service exports the `http.server.requests` timer as a Prometheus histogram. `rate` estimates the per-second increase over five minutes; `sum` merges bucket counts across service instances; `histogram_quantile` estimates the percentile from those merged counts. The result is in seconds and is approximate because it comes from buckets.

```promql
histogram_quantile(
  0.95,
  sum by (le, uri) (
    rate(http_server_requests_seconds_bucket{
      job="order-api",
      uri="/orders/{orderId}/summary",
      status=~"2.."
    }[5m])
  )
)
```

Use a count query over the same window before treating a move as meaningful. Look at failures separately. If slow requests start timing out and drop out of the successful population, successful p95 can improve while the user experience gets worse. Once you have identified an affected window, find a slow trace or a slow request log from that window. A **trace** groups timed operations for one request; each recorded operation is a **span**. Look for an example near the affected tail, not just the single worst request.

**Key points**
- Compare the same route, outcome, and time window; check volume and failures alongside p95.
- Caller time and application time have different boundaries.
- Merge histogram buckets across instances before calculating a fleet percentile.

## Measure the Work and the Wait

Make the problem concrete with an order API that reads a row and requests a quote. Use Java 25 and Spring Boot 4.2.0 with `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, `spring-boot-starter-restclient`, and `spring-boot-starter-actuator`. Add `org.postgresql:postgresql` at runtime and `io.micrometer:micrometer-registry-prometheus` for the histogram query. For this example, the database and pricing service are separate: the pricing service only needs the postal code, not a database connection owned by the order service.

A **connection pool** keeps open database connections available for reuse. Borrowing a connection gives one caller exclusive use until it returns the connection. A **transaction** groups database statements into a unit that commits or rolls back. With the JDBC transaction manager used here, the transaction retains its connection until the transaction finishes. Returning the connection to the pool usually makes the existing physical connection reusable; it does not open a new one.

Run the seed SQL against the example `orders` database. The pricing service in your test environment must serve `GET /quotes?postalCode=560001` and return a JSON object such as `{"shippingCents":499}`.

```sql
CREATE TABLE orders (
    id bigint PRIMARY KEY,
    postal_code text NOT NULL
);

INSERT INTO orders (id, postal_code) VALUES (8421, '560001');
```

```mermaid
flowchart TD
    A["Request enters summary"] --> B["Borrow database connection"]
    B --> C["Read order row"]
    C --> D{"Is the connection bound to an enclosing transaction?"}
    D -->|Yes| E["Call pricing while holding connection"]
    E --> F["Return database connection during transaction cleanup"]
    D -->|No| G["Return database connection during JDBC cleanup"]
    G --> H["Call pricing without connection"]
```
1. **Request enters summary** starts the order service’s business operation.
2. **Borrow database connection** waits if every connection in the pool is checked out.
3. **Read order row** loads the postal code. The row is mapped to a Java record, so the application does not need a live result set after this step.
4. **Is the connection bound to an enclosing transaction?** asks whether the JDBC operation can return the connection to the pool after mapping the row.
5. On **Yes**, JDBC cleanup leaves the connection bound, so the service follows **Call pricing while holding connection**.
6. After pricing finishes, **Return database connection during transaction cleanup** frees the slot.
7. On **No**, **Return database connection during JDBC cleanup** frees the slot before the standalone JDBC operation returns.
8. **Call pricing without connection** can still be slow, but its wait no longer consumes a database slot.

Use the following configuration in `src/main/resources/application.yml`. Pool size `8` and acquisition timeout `750` ms are example settings, not recommendations for an unknown workload. In this example, the server histogram makes the earlier PromQL query possible. Expose management endpoints only to a trusted monitoring network; this configuration is for local investigation, not an access-control policy.

```yaml
spring:
  datasource:
    url: "jdbc:postgresql://localhost:5432/orders"
    username: orders_app
    password: "${ORDERS_DB_PASSWORD}"
    hikari:
      maximum-pool-size: 8
      connection-timeout: 750

pricing:
  base-url: "http://localhost:8081"

management:
  endpoints:
    web:
      exposure:
        include: "health,prometheus"
  metrics:
    distribution:
      percentiles-histogram:
        "http.server.requests": true
```

This application establishes the outbound timeout boundaries explicitly. A **connect timeout** limits the wait to establish a new connection. A **read timeout** is a response-read limit provided by the HTTP client configuration; do not interpret it as a deadline for the entire order request. A **deadline** is the time by which the caller needs the whole operation to finish, across all its stages.

```java
package com.example.latency;

import java.net.http.HttpClient;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }

    @Bean
    RestClient pricingRestClient(
            RestClient.Builder builder,
            @Value("${pricing.base-url}") String baseUrl) {
        var client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(150))
                .build();
        var factory = new JdkClientHttpRequestFactory(client);
        factory.setReadTimeout(Duration.ofMillis(500));
        return builder.baseUrl(baseUrl).requestFactory(factory).build();
    }
}
```

The repository records elapsed time around `JdbcClient`. The timer starts before the JDBC lookup. It includes connection acquisition if the lookup borrows its own connection, but not if the transaction manager has already borrowed one. The timer stops when the JDBC operation returns or throws. That makes it useful for detecting a slow database *access path*, not for claiming PostgreSQL itself ran slowly. `System.nanoTime()` is a monotonic elapsed-time source: subtract readings from the same JVM rather than treating them as calendar timestamps.

```java
package com.example.latency;

import java.util.concurrent.TimeUnit;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderRepository {

    private final JdbcClient jdbc;
    private final Timer lookup;

    public OrderRepository(JdbcClient jdbc, MeterRegistry meters) {
        this.jdbc = jdbc;
        this.lookup = meters.timer("orders.lookup");
    }

    public OrderRow find(long orderId) {
        long started = System.nanoTime();
        try {
            return jdbc.sql("SELECT id, postal_code FROM orders WHERE id = :id")
                    .param("id", orderId)
                    .query((row, rowNumber) ->
                            new OrderRow(row.getLong("id"), row.getString("postal_code")))
                    .single();
        } finally {
            lookup.record(System.nanoTime() - started, TimeUnit.NANOSECONDS);
        }
    }

    public record OrderRow(long id, String postalCode) {}
}
```

The controller uses the fixed implementation. Both service versions reuse the same JDBC lookup and pricing client so the transaction boundary is the only difference. To reproduce the old behavior locally, change the controller’s constructor and field type from `OrderSummaryService` to `TransactionalOrderSummaryService`. This calls the old service through Spring’s proxy, which is the object that intercepts the call and starts the transaction before invoking the service method.

```java
package com.example.latency;

import java.util.Objects;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@RestController
public class OrderSummaryController {

    private final OrderSummaryService summaries;

    public OrderSummaryController(OrderSummaryService summaries) {
        this.summaries = summaries;
    }

    @GetMapping("/orders/{orderId}/summary")
    public Summary summary(@PathVariable("orderId") long orderId) {
        return summaries.load(orderId);
    }

    public record Summary(long orderId, int shippingCents) {}
}

@Service
class PricingClient {

    private final RestClient client;

    PricingClient(RestClient client) {
        this.client = client;
    }

    int shippingCents(String postalCode) {
        Quote quote = client.get()
                .uri("/quotes?postalCode={postalCode}", postalCode)
                .retrieve()
                .body(Quote.class);
        return Objects.requireNonNull(quote, "Pricing returned no quote").shippingCents();
    }

    public record Quote(int shippingCents) {}
}

@Service
class TransactionalOrderSummaryService {

    private final OrderRepository orders;
    private final PricingClient pricing;

    TransactionalOrderSummaryService(OrderRepository orders, PricingClient pricing) {
        this.orders = orders;
        this.pricing = pricing;
    }

    @Transactional // Wrong here: the transaction also covers the network wait.
    public OrderSummaryController.Summary load(long orderId) {
        var order = orders.find(orderId);
        return new OrderSummaryController.Summary(
                order.id(), pricing.shippingCents(order.postalCode()));
    }
}

@Service
class OrderSummaryService {

    private final OrderRepository orders;
    private final PricingClient pricing;

    OrderSummaryService(OrderRepository orders, PricingClient pricing) {
        this.orders = orders;
        this.pricing = pricing;
    }

    public OrderSummaryController.Summary load(long orderId) {
        var order = orders.find(orderId); // Right: the standalone read returns its connection.
        return new OrderSummaryController.Summary(
                order.id(), pricing.shippingCents(order.postalCode()));
    }
}
```

The fix works because one `SELECT` supplies all the database state this request needs. If you need several database operations in one transaction, put those operations in a separate transactional bean and return fully materialized values before calling the remote service. Do not remove a transaction that protects a business rule simply because it appears in a slow trace. A remote call and a local commit are not atomic just because the call is inside the transaction.

**Key points**
- Measure database access separately from SQL execution.
- End connection ownership before a remote wait whenever the business rule permits it.
- A connect timeout, a read timeout, and a caller deadline cover different boundaries.

## Under the Hood

The important difference is not just where the connection is released. It is also **where acquisition happens**. In the transactional implementation, the connection is acquired before the body of `load` runs. The timer inside `OrderRepository.find` can therefore stay low while requests take hundreds of milliseconds waiting to enter that method. Moving the transaction boundary changes what the lookup timer measures. Do not compare it across versions as if it were an unchanged measurement of SQL execution.

At startup, Spring MVC’s `RequestMappingHandlerMapping` registers the controller method for the route, and `RequestMappingHandlerAdapter` supplies the machinery that invokes the method after argument resolution. Spring’s transaction infrastructure associates a `TransactionInterceptor` with the transactional service. The repository receives a `JdbcClient` and registers its timer. These are setup actions, not work repeated on each request. HikariCP manages the pool; constructing a data source bean is not proof that all physical connections are already open.

The diagram follows the old path after MVC dispatch. **Tx** is the transaction advice and manager acting together. **Pool** is HikariCP. **Order** is the service method and its repository call. **DB** is PostgreSQL. **Pricing** is the downstream HTTP service. Labels for replies describe when the synchronous call can continue.

```mermaid
sequenceDiagram
    participant T as Tx
    participant H as Pool
    participant O as Order
    participant D as DB
    participant P as Pricing
    T->>H: Borrow connection
    H-->>T: Connection available
    T->>O: Enter load
    O->>D: Execute order SELECT
    D-->>O: Return order row
    O->>P: Request quote
    P-->>O: Return quote
    O-->>T: Return summary
    T->>D: Commit
    T->>H: Release connection
```
1. **Tx → Pool:** `TransactionInterceptor` enters Spring’s transaction support. When the JDBC transaction manager starts a new transaction, it gets a connection from HikariCP before invoking the target method.
2. **Pool → Tx:** HikariCP’s `ConcurrentBag` tracks pool entries and whether a borrower is using them. If none is available, the requesting thread can wait for a handoff, up to the acquisition timeout. Once it gets a connection, the manager binds a `ConnectionHolder` to the current thread through `TransactionSynchronizationManager`, keyed by the data source.
3. **Tx → Order:** Spring invokes `load`; the repository then starts its lookup timer. Any wait in step 2 has already happened, outside the lookup timer.
4. **Order → DB:** `JdbcClient` delegates to Spring’s JDBC templates. `DataSourceUtils.getConnection` finds the connection already bound to the request thread. JDBC executes a prepared statement with the order ID as a bound value rather than concatenating it into SQL.
5. **DB → Order:** PostgreSQL sends the row back, and the row mapper produces an `OrderRow`. The JDBC template closes statement and result-set resources. Its release of a transaction-bound connection does not return that connection to the pool.
6. **Order → Pricing:** `RestClient` sends the outbound request using the configured JDK HTTP client. The servlet request thread waits for the synchronous call to finish. The connection is still checked out, but it is not executing SQL.
7. **Pricing → Order:** The response body is decoded to `Quote`. The method can now construct the summary. If the HTTP call throws an unchecked exception instead, the normal return and commit do not occur; Spring rolls back under its default rollback rules and still cleans up.
8. **Order → Tx:** The Java method returns the summary to the interceptor, not directly to the HTTP client. Transaction completion is still on the response path.
9. **Tx → DB:** The transaction manager commits on the JDBC connection. The response cannot complete successfully through this path until commit succeeds.
10. **Tx → Pool:** Cleanup unbinds the connection holder from the thread, restores connection state as needed, and releases the connection. Closing the Hikari connection handle returns its entry for another borrower. MVC can then write the response.

In the fixed path, MVC still dispatches on a servlet request thread, but no transaction advice acquires a connection before `load`. `DataSourceUtils` finds no transaction-bound connection when the repository executes the query. The JDBC template borrows one, executes the statement, maps the row, and releases the connection in cleanup. Only after that does the synchronous pricing call begin. Under pool saturation, the repository timer now includes acquisition wait because the borrow happens inside `find`.

These boundaries explain a trace that seems to have “missing time.” A database client span around statement execution may start after acquisition. It can report a short SQL operation while the enclosing HTTP span is long. The gap might be acquisition, servlet dispatch, thread scheduling, or uninstrumented work; it is not evidence of any one of them by itself. Also, spans can overlap. If two tasks execute concurrently and both must finish, the later completion gates the next step; adding their durations double-counts the overlap.

### See It Yourself

In a local run, set breakpoints in `com.zaxxer.hikari.pool.HikariPool.getConnection`, `org.springframework.jdbc.datasource.DataSourceUtils.doGetConnection`, and the first line of `PricingClient.shippingCents`. In the old version, follow the connection acquisition stack into the JDBC transaction manager before the repository timer starts. At the pricing breakpoint, inspect `TransactionSynchronizationManager.isActualTransactionActive()` on the request thread. It is true for this old path and false for the fixed one. Use breakpoints to establish order, not to measure latency: stopping a thread changes how long it holds resources.

For timing, remove the breakpoints. Under overlapping requests, watch checked-out connections and threads waiting for a connection together. Prometheus gauge samples are snapshots, so a single scrape can miss a short burst.

```bash
curl --silent --show-error http://localhost:8080/actuator/prometheus \
  | awk '/^(hikaricp_connections_active|hikaricp_connections_pending|hikaricp_connections_acquire_seconds_count|hikaricp_connections_acquire_seconds_sum)(\{| )/'
```

From a separate PostgreSQL session, run this while requests are in flight. `idle in transaction` means a transaction is open but PostgreSQL is not currently running a statement for it. That is consistent with the old code waiting for pricing; it does not, by itself, prove that pricing is what the Java thread is waiting on. Use a monitoring role with the permissions needed to inspect the target sessions.

```sql
SELECT pid, state, wait_event_type, wait_event,
       clock_timestamp() - xact_start AS transaction_age
FROM pg_stat_activity
WHERE datname = 'orders'
  AND pid <> pg_backend_pid()
  AND xact_start IS NOT NULL
ORDER BY xact_start;
```

**Key points**
- The transaction can borrow a connection before any repository instrumentation runs.
- PostgreSQL can be idle while a Java request still holds one of its connections.
- Breakpoints establish call order; measurements under load establish cost.

## Keep the Diagnosis Honest Under Load

At low load, the old and fixed implementations might have nearly identical caller latency. The order lookup and the quote are still sequential. The improvement is in how long each request owns a scarce resource. A **queue** forms when work arrives faster than the available workers or connections can serve it, even if that imbalance lasts only for a burst.

A useful first approximation is that average resource occupancy is throughput multiplied by average hold time. If the service completes 40 summaries per second and each holds a connection for 200 ms, those summaries require about eight connections on average. With an eight-connection pool, this leaves no room for bursts or other work. These are illustrative inputs, not measured capacity. Averages hide variability, and once timeouts start, completed throughput may fall below offered traffic.

```mermaid
flowchart TD
    A["Caller latency rises"] --> B{"Database acquisition waits rise?"}
    B -->|Yes| C["Compare pool use and transaction age"]
    C --> D{"Connections idle in transaction?"}
    D -->|Yes| E["Inspect transaction scope"]
    D -->|No| F["Inspect SQL work and database waits"]
    B -->|No| G["Compare app and caller time"]
    G --> H{"Application time rises?"}
    H -->|Yes| I["Break down the measured application interval"]
    H -->|No| J["Inspect time outside the application interval"]
```
1. **Caller latency rises** is the symptom to explain. Use the affected time window and route rather than a dashboard view averaged over the whole day.
2. **Database acquisition waits rise?** checks whether that particular resource is delaying requests. Use acquisition durations and pending borrowers, not pool utilization alone.
3. **Yes** leads to **Compare pool use and transaction age**. A full pool tells you the connections are borrowed; transaction age helps distinguish long ownership from fast turnover.
4. **Connections idle in transaction?** asks whether sessions are holding open transactions without executing SQL.
5. **Yes** leads to **Inspect transaction scope**. Find what the Java caller does after its last statement but before commit. In this example, it waits for pricing.
6. **No** leads to **Inspect SQL work and database waits**. Check whether statements are executing slowly or waiting for locks; also check for connections held by client code that has no open transaction.
7. **No** at the acquisition decision leads to **Compare app and caller time**. The location of the extra time determines which measurements are worth taking next.
8. **Application time rises?** asks whether the application’s measured interval explains the caller’s regression.
9. **Yes** leads to **Break down the measured application interval**. Check SQL and outbound request timing, then investigate local work or JVM waits where the evidence points.
10. **No** leads to **Inspect time outside the application interval**. Check connection setup, edge or dispatch queues, and any response transfer outside the application timer.

When a query genuinely looks slow, use a query plan rather than increasing the application timeout on sight. `EXPLAIN` shows the planned operations; `EXPLAIN (ANALYZE, BUFFERS)` actually executes the statement and adds measured execution details and buffer activity. Use the latter for this read-only example in a controlled environment. A fast plan for one ID in an idle database does not rule out lock waits or contention at the incident’s traffic level.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, postal_code FROM orders WHERE id = 8421;
```

Measure at a controlled **arrival rate**, meaning a specified number of new requests started per unit of time. A test that sends the next request only when the previous one finishes slows down its own traffic as the server slows. This is an example of **coordinated omission**: the test omits requests that would have arrived during the slowdown. For a quick local reproduction, launch a bounded set of overlapping requests as shown next. It is a burst probe, not a constant-rate test or a valid p95 estimate.

```bash
for attempt in $(seq 1 16); do
  curl --silent --show-error --max-time 2 --output /dev/null \
    --write-out "request=${attempt} status=%{http_code} total=%{time_total}\n" \
    http://localhost:8080/orders/8421/summary &
done
wait
```

A larger connection pool is not a neutral fix. It can move the queue from the application into PostgreSQL and raise the amount of concurrent database work across all replicas. Likewise, a longer acquisition timeout lets more requests wait, but may only turn prompt failures into failures after the caller has left. Keep admission and dependency waits within the end-to-end budget. If you add a retry, it consumes budget and creates another request at a time when the dependency may already be saturated. Do not retry a pool wait by default.

**Key points**
- Look for resource hold time and acquisition wait, not just CPU or utilization.
- A useful load test keeps starting requests at the intended rate as responses slow.
- Increasing pool size, timeout, or retries can move or amplify the queue.

## What Debugging Latency Is NOT

Use each instrument to answer the question it can answer. A histogram tells you when a population changed. A trace tells you what happened in a recorded request. A profile shows where the JVM spent sampled execution time or waited in recorded events. None substitutes for all the others.

```mermaid
flowchart TD
    Q{"What do you need to know?"}
    Q -->|Which requests got slower| M["Histogram by route and outcome"]
    Q -->|Where one request waited| T["Trace with measured waits"]
    Q -->|What JVM threads were doing| J["Thread and event recording"]
```
1. **What do you need to know?** makes you pick a question before reaching for an instrument.
2. **Which requests got slower** leads to **Histogram by route and outcome**, which compares populations but cannot reconstruct an individual request.
3. **Where one request waited** leads to **Trace with measured waits**, which shows recorded intervals and helps you locate gaps that need another measurement.
4. **What JVM threads were doing** leads to **Thread and event recording**, which can expose waits not represented by trace spans but does not replace an end-to-end caller measurement.

### It Is Not Adding Percentiles

A database p95 of 20 ms plus a pricing p95 of 250 ms does not give an order-summary p95 of 270 ms. The slow database calls and slow pricing calls can be different requests. Measure the end-to-end distribution directly. For one traced request, relate the intervals to that request’s timeline and account for overlap.

### It Is Not Reading One Thread Dump

A **thread dump** is a snapshot of thread stacks. It can show a thread parked in connection acquisition, but it cannot tell you how long that thread has already waited. Take a bounded Java Flight Recorder recording if you need event durations over an interval. **Java Flight Recorder**, or JFR, is the JVM’s event recorder. Run `jcmd` on the same host with permissions to attach to the Java process, replace `12345` with its PID, and make sure the process can write the destination file.

```bash
jcmd 12345 JFR.start name=order-latency settings=profile duration=30s filename=/tmp/order-latency.jfr
# After the recording finishes:
jfr print --events jdk.ThreadPark,jdk.SocketRead /tmp/order-latency.jfr
```

Read event timestamps, durations, and available stacks together. `jdk.ThreadPark` can help locate parking in pool acquisition; `jdk.SocketRead` can show recorded socket reads. Event thresholds and client implementation details affect what appears. An absent event does not prove that a wait did not happen. Start with a bounded recording on one affected instance rather than enabling expensive diagnostics everywhere at once.

### It Is Not Making Every Request Faster

The goal is to remove an avoidable cost that affects the population you care about. Separating database ownership from pricing does not make pricing do less work. It lets another request use the database while the first one waits. After that change, pricing or the number of waiting servlet threads can become the next limit. Confirm which resource constrains the service now instead of declaring that the entire endpoint is fixed from one improved metric.

**Key points**
- Do not add component percentiles to estimate end-to-end p95.
- A snapshot locates a thread; timed events establish how long it waited.
- Removing one source of contention may reveal another.

## Putting It All Together

Write a hypothesis you can disprove: *Order-summary latency rises during bursts because requests retain database connections while waiting for pricing.* This predicts three observations: acquisitions get slower or fail; PostgreSQL shows transactions open without active statements; and the request timelines put the pricing wait inside the transaction. It also predicts that shortening connection ownership reduces queueing even if pricing duration stays the same.

```mermaid
flowchart LR
    A["Define slow population"] --> B["Measure caller and app time"]
    B --> C["Locate the wait"]
    C --> D["Change one ownership boundary"]
    D --> E["Repeat at the same arrival rate"]
    E --> F{"Tail improves without more errors or less completed work?"}
    F -->|Yes| G["Roll out and monitor"]
    F -->|No| H["Revisit the evidence"]
    H --> C
```
1. **Define slow population** selects the route, the incident window, and the outcomes to compare.
2. **Measure caller and app time** establishes whether application measurements account for the delay the user sees.
3. **Locate the wait** uses traces, pool measurements, and database activity to test the proposed cause.
4. **Change one ownership boundary** releases the database connection before pricing without changing the query, client timeout, or pool size.
5. **Repeat at the same arrival rate** keeps the workload comparable. Keep the pricing delay and response mix comparable too.
6. **Tail improves without more errors or less completed work?** checks caller p95 along with failures and completed throughput. Improvement that comes from dropping more work does not count.
7. **Yes** leads to **Roll out and monitor**. Start on a small share of traffic and check pool waits, caller latency, and pricing errors before widening the rollout.
8. **No** leads to **Revisit the evidence**. Check whether the deployed call path really runs outside an enclosing transaction, whether the load comparison is fair, and whether another resource became limiting.
9. **Revisit the evidence → Locate the wait** means return to measured intervals. Do not stack speculative configuration changes on top of a hypothesis the data did not support.

For this incident, compare connection acquisition, connection hold time, pricing duration, and caller outcomes before and after the change. Acquisition should improve when the old queue mattered. The connection should be returned before the quote call. Pricing need not get faster. At quiet traffic levels, even caller latency may barely move. The decisive result is a shorter tail at comparable offered traffic without more failures or less completed work.

Leave the next on-call engineer the query for the affected route, the pool measurements that confirmed the wait, and the reason the service keeps the database read separate from pricing. The next latency incident may have a different cause. The reusable skill is tracing the extra elapsed time to the specific resource that was busy, held, or unavailable.

**Key points**
- State a cause that predicts multiple observations, then test those predictions.
- Verify the fix at comparable arrival rates with latency, errors, and throughput together.
- Record the resource boundary that mattered so the diagnosis is repeatable.
