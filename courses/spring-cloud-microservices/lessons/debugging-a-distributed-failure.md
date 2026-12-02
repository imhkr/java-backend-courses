# Debugging a Distributed Failure

A customer tries to reserve `MUG-42`. The order service, Orders, returns HTTP `504 Gateway Timeout`: it did not get a timely reply from the inventory service, Inventory. The customer sees a failure. A few seconds later, Inventory removes one mug from available stock anyway.

You start with the Orders warning. It reports `SocketTimeoutException`. This controller maps both connection and read timeouts to `504`, and the warning alone does not distinguish them. In this incident, Inventory's matching request and pending database update establish that Orders timed out waiting for a reply, not while connecting.

You follow the trace ID, an identifier shared by the services handling one request. Inventory logged the same ID before issuing a database update. While that update is still waiting, PostgreSQL shows that a stock audit worker has changed the same row and left its transaction open.

You pause the audit job and let its open transaction finish. Reservations recover without increasing any timeout. Later, you change the job so that it calls its reporting service before opening a database transaction. The next time reporting stalls, Inventory keeps taking reservations.

**Debugging a distributed failure means following a failed operation across service boundaries, proving what caused it to stop making progress, and checking what happened to its side effects.**

## Start With the Failed Request

Start with what the caller knows: the operation, the response status, and the time in UTC. For this incident, the operation is `POST /orders/MUG-42/reserve`, the status is `504`, and Orders sent it. If there is a gateway in front of Orders, check which service generated the response. A gateway can return `504` while Orders is still waiting on Inventory, which puts the first expired timeout in a different place.

A trace connects work done for one request. Each timed operation in a trace is a *span*: handling the Orders request, making its outbound call, and handling the Inventory request are three different spans. A log is a record of an event, such as Inventory starting the update. A metric is a numeric measurement, such as the count of Orders responses with status `504` or the current number of borrowed database connections. Use metrics to find the scope, a trace to find where to look, and logs or database state to test your explanation.

```mermaid
flowchart TD
    A["Caller sees 504"] --> B["Orders call to Inventory"]
    B --> C["Inventory request found"]
    B --> D["Inventory request not found"]
    C --> E["Inspect Inventory and Postgres"]
    D --> F["Verify correlation and delivery"]
```

1. **Caller sees 504** gives you a route and a time window. Find the recording of that request in Orders before investigating the whole system.
2. **Orders call to Inventory** identifies the dependency Orders was waiting for. Look for evidence that Inventory handled that particular call.
3. If **Inventory request found**, go to **Inspect Inventory and Postgres**. Check where Inventory stopped making progress, including resources it was waiting for.
4. If **Inventory request not found**, go to **Verify correlation and delivery**. A request can be missing from your search because trace headers were not forwarded, the trace was not retained, or the request never arrived. These require different checks.

Compare failing and successful requests from the same time window. If Inventory is slow for `MUG-42` but not another stocked SKU, a resource tied to that row is a better first hypothesis than a service-wide network outage. If unrelated SKUs become slow later, keep the row-lock hypothesis: enough blocked requests can consume connections that other SKUs need. Record which symptom appeared first, not just which alert woke you up.

Use the deployed version and service instance to narrow the investigation. A rise in failures after an audit rollout gives you a candidate, not a cause. You still need evidence that the worker held something the reservation needed.

**Key points**
- A `504` identifies a caller that gave up waiting, not a dependency that did no work.
- Use metrics to scope the problem and individual requests to test hypotheses.
- Compare an affected request with an unaffected one from the same window.

## Reproduce the Failure With Two Services

The lab has two Java processes. Orders accepts the caller's request and asks Inventory to reserve one unit. Inventory makes a single database update. A separate SQL session stands in for the audit worker so you can control exactly when it releases the row.

```mermaid
flowchart LR
    A["Caller"] --> B["Orders on 8080"]
    B --> C["Inventory on 8081"]
    C --> D["Postgres stock table"]
    E["Audit SQL session"] --> D
```

1. **Caller** sends a reservation request to **Orders on 8080**, the service that returns the caller-facing status.
2. **Orders on 8080** sends a blocking HTTP request to **Inventory on 8081**. Blocking means the Orders request thread waits for a reply or an I/O failure.
3. **Inventory on 8081** updates the **Postgres stock table**. It decrements stock only when the row exists and has a unit available.
4. **Audit SQL session** also updates the **Postgres stock table**, but changes only the audit timestamp. Keeping that transaction open is enough to make the reservation wait.

Use two Maven projects with Java 25, the Spring Boot `4.2.0` parent, and the `spring-boot-maven-plugin`. Both need `spring-boot-starter-webmvc`, `spring-boot-starter-actuator`, and `spring-boot-starter-opentelemetry` from `org.springframework.boot`. Orders also needs `spring-boot-starter-restclient`. Inventory needs `spring-boot-starter-jdbc` and the runtime dependency `org.postgresql:postgresql`. Actuator is Boot's operational endpoint support. The OpenTelemetry starter sets up tracing; you can follow this lab from correlated logs without a trace backend.

In Orders, inject the Boot-configured `RestClient.Builder`. It carries the HTTP observation configuration that measures the call and propagates trace identity. The request factory sets a connection timeout and a socket read timeout. Neither is a deadline for the whole distributed operation.

```java
package com.example.orders;

import java.net.SocketTimeoutException;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientResponseException;

@SpringBootApplication
public class OrdersApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@RestController
class OrdersController {
    private static final Logger log = LoggerFactory.getLogger(OrdersController.class);

    private final RestClient inventory;

    OrdersController(
            RestClient.Builder builder,
            @Value("${clients.inventory.base-url}") String inventoryBaseUrl) {
        var requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(300);
        requestFactory.setReadTimeout(1500);
        this.inventory = builder.baseUrl(inventoryBaseUrl)
                .requestFactory(requestFactory)
                .build(); // Keep the observation configuration on the injected builder.
    }

    @PostMapping("/orders/{sku}/reserve")
    public ResponseEntity<Void> reserve(@PathVariable("sku") String sku) {
        try {
            inventory.post().uri("/reservations/{sku}", sku)
                    .retrieve().toBodilessEntity();
            return ResponseEntity.noContent().build();
        }
        catch (ResourceAccessException failure) {
            Throwable cause = failure.getMostSpecificCause();
            log.warn("Inventory reservation I/O failed: {}",
                    cause.getClass().getSimpleName());
            HttpStatus status = cause instanceof SocketTimeoutException
                    ? HttpStatus.GATEWAY_TIMEOUT : HttpStatus.BAD_GATEWAY;
            return ResponseEntity.status(status).build();
        }
        catch (RestClientResponseException failure) {
            int status = failure.getStatusCode().value();
            log.warn("Inventory reservation returned HTTP {}", status);
            return ResponseEntity.status(status == 409
                    ? HttpStatus.CONFLICT : HttpStatus.BAD_GATEWAY).build();
        }
    }
}
```

Avoid replacing the injected builder with a standalone client while troubleshooting. This version can still reach Inventory, but does not pick up Boot's observation configuration. That can turn one trace into two unrelated traces and look like a delivery problem.

```java
package com.example.orders;

import org.springframework.web.client.RestClient;

public final class UnobservedInventoryClient {
    private final RestClient inventory;

    public UnobservedInventoryClient(String baseUrl) {
        this.inventory = RestClient.create(baseUrl); // Bypasses the Boot-configured builder.
    }

    public void reserve(String sku) {
        inventory.post().uri("/reservations/{sku}", sku)
                .retrieve().toBodilessEntity();
    }
}
```

In Inventory, put the availability check in the update, rather than loading the current quantity and deciding in Java. The affected-row count tells you whether a reservation succeeded. The debug log after the update is deliberately on the far side of the database call: it lets you see whether the update finished after Orders returned its timeout.

```java
package com.example.inventory;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class InventoryApplication {
    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}

@RestController
class ReservationsController {
    private static final Logger log = LoggerFactory.getLogger(ReservationsController.class);

    private final JdbcClient jdbc;

    ReservationsController(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @PostMapping("/reservations/{sku}")
    public ResponseEntity<Void> reserve(@PathVariable("sku") String sku) {
        log.debug("Reservation SQL starting");
        int changed = jdbc.sql("""
                UPDATE stock
                SET available = available - 1
                WHERE sku = :sku AND available > 0
                """).param("sku", sku).update();
        log.debug("Reservation SQL finished, changed={}", changed);
        return changed == 1
                ? ResponseEntity.noContent().build()
                : ResponseEntity.status(HttpStatus.CONFLICT).build();
    }
}
```

Use this `src/main/resources/application.yml` in Orders. Set the trace sampling probability to `1.0` and bind operational endpoints to the loopback interface along with the application. Sampling does not configure trace storage; use correlated logs for this lab.

```yaml
spring:
  application:
    name: orders
server:
  address: 127.0.0.1
  port: 8080
clients:
  inventory:
    base-url: http://127.0.0.1:8081
management:
  endpoints:
    web:
      exposure:
        include: [health, metrics]
  tracing:
    sampling:
      probability: 1.0
```

Use this `src/main/resources/application.yml` in Inventory. Its connection pool holds database connections for reuse. Restrict the lab pool to four so it is easy to see why even a few waiting statements can matter.

```yaml
spring:
  application:
    name: inventory
  datasource:
    url: jdbc:postgresql://127.0.0.1:5432/inventory
    username: inventory
    password: local-only
    hikari:
      maximum-pool-size: 4
server:
  address: 127.0.0.1
  port: 8081
logging:
  level:
    com.example.inventory: DEBUG
management:
  endpoints:
    web:
      exposure:
        include: [health, metrics]
  tracing:
    sampling:
      probability: 1.0
```

Start a disposable database and open `psql`, the PostgreSQL command-line client. The credentials and schema are for the lab only.

```bash
docker run --rm --name failure-db \
  -e POSTGRES_DB=inventory \
  -e POSTGRES_USER=inventory \
  -e POSTGRES_PASSWORD=local-only \
  -p 127.0.0.1:5432:5432 -d postgres:19

until docker exec failure-db pg_isready -q -h 127.0.0.1 -U inventory -d inventory; do
  sleep 1
done
docker exec -it failure-db psql -U inventory -d inventory
```

```sql
CREATE TABLE stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0),
    audited_at timestamptz
);

INSERT INTO stock (sku, available)
VALUES ('MUG-42', 10), ('MUG-43', 10);
```

Run `mvn spring-boot:run` in each project, in separate terminals. Before introducing the lock, make one baseline request. It should return `204 No Content` and leave nine units. Run each write command only as directed: a successful call consumes stock.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  -X POST http://127.0.0.1:8080/orders/MUG-42/reserve
```

**Key points**
- Keep one successful request as a control before introducing the failure.
- Use the injected HTTP client builder so service calls share trace context.
- Log around the operation that can wait, not just at the controller boundary.

## Under the Hood

When Orders starts, Boot supplies the preconfigured `RestClient.Builder`. The Orders controller builds one client and keeps it for reuse; it does not build a client for each reservation. In Inventory, Boot configures a JDBC data source backed by HikariCP and a `JdbcClient` that uses it. Spring MVC registers the controller methods as request handlers at startup. The trace IDs, database connection loans, and row-lock waits arise later, as individual requests run.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Orders as Orders MVC
    participant Client as Orders RestClient
    participant Inv as Inventory MVC
    participant DB as Postgres
    Caller->>Orders: POST reserve
    Orders->>Client: Start Inventory call
    Client->>Inv: POST with traceparent
    Inv->>DB: UPDATE stock
    Note over Inv,DB: Row lock wait
    Client-->>Orders: Socket read times out
    Orders-->>Caller: 504 Gateway Timeout
    DB-->>Inv: Update completes after release
```

1. **Caller** sends `POST reserve` to **Orders MVC**. The servlet request gets a server span, and Spring MVC invokes the reservation method.
2. **Orders MVC** tells **Orders RestClient** to start the Inventory call. The client creates an HTTP client observation for the outgoing exchange.
3. **Orders RestClient** sends **Inventory MVC** a `POST` with `traceparent`. That header lets Inventory join the trace instead of starting an unrelated one.
4. **Inventory MVC** sends `UPDATE stock` to **Postgres** on a borrowed JDBC connection. The **Row lock wait** begins because the audit transaction has already updated that row and has not ended.
5. **Orders RestClient** reports that the socket read timed out to **Orders MVC**. This ends the client's wait, not the database's wait.
6. **Orders MVC** sends **Caller** `504 Gateway Timeout`. It has no answer from Inventory about the reservation's outcome.
7. After the audit session releases the lock, **Postgres** completes the update for **Inventory MVC**. In this lab, the update can commit even though the original caller has already seen a failure.

On the Orders servlet thread, Spring's `ServerHttpObservationFilter` starts an HTTP server observation and opens its scope. An observation is Micrometer's representation of work that can be timed and traced. A scope makes that work current on the thread while the request is handled. `DispatcherServlet` dispatches the request, and `RequestMappingHandlerAdapter` invokes the mapped controller method. Keeping the observation current lets the outbound call and application logs refer to the incoming request without passing an ID through every Java method.

The client built by the injected builder is a `DefaultRestClient`. When the controller executes the request, the client uses a `ClientRequestObservationContext` to associate its observation with the outgoing `ClientHttpRequest`. Micrometer's `PropagatingSenderTracingObservationHandler` creates the client span and injects trace context into the request headers. With W3C Trace Context, the `traceparent` header carries the trace ID, the outgoing span ID, and trace flags. Inventory's receiver-side tracing uses that identity as the parent of its new server span. The two services share a trace ID, not a span ID.

Inventory handles the request on its own servlet thread. `JdbcClient` delegates named-parameter work to `NamedParameterJdbcTemplate`, which binds the SKU as a JDBC parameter. The PostgreSQL JDBC driver sends the prepared statement over a connection obtained from the pool. This reservation runs as a single statement in autocommit mode, which means PostgreSQL ends its transaction as part of completing the statement.

The audit session holds a conflicting lock because it changed the same row in an open transaction. It does not matter that the reservation changes `available` while the audit changes `audited_at`. PostgreSQL makes the reservation wait for the audit transaction to finish. In that interval, the Inventory servlet thread is waiting for JDBC, the connection is still borrowed, and the database session is waiting for the lock. A fifth request needing a connection can wait in the pool if four statements are already blocked, even if it targets an entirely different SKU.

In Orders, the socket read timeout surfaces through `ResourceAccessException`. The client observation closes, and the controller catches the failure under the Orders server observation. Boot's default trace correlation uses the current trace and span IDs in the log context, so the Orders warning and the Inventory debug lines can be joined by trace ID. The `504` response does not send a cancellation command to PostgreSQL. The Inventory update and its transaction are governed by Inventory and the database.

### See It Yourself

In the first `psql` session, start the audit and leave its transaction open. The pause at the prompt stands in for the worker waiting on its reporting call. Do not run this experiment against a shared or production database.

```sql
SET application_name = 'stock-audit-lab';

BEGIN;
UPDATE stock SET audited_at = clock_timestamp()
WHERE sku = 'MUG-42'; -- Hold the row lock until this transaction ends.
```

Repeat the baseline `curl` command once. Orders should return `504`. Find the Orders warning and the Inventory `Reservation SQL starting` line with the same trace ID. There should be no matching `Reservation SQL finished` line while the audit transaction stays open.

In a second `psql` session, run the query below while the lock is still held. `pg_stat_activity` shows session activity. `pg_blocking_pids` identifies sessions blocking a given database process, including a session ahead of it in a lock queue. The query joins the waiting session to those blockers so you can see both sides at once.

```sql
SELECT waiter.pid AS waiting_pid,
       waiter.wait_event_type,
       waiter.wait_event,
       waiter.query AS waiting_sql,
       blocking.pid AS blocking_pid,
       blocker.application_name,
       blocker.state AS blocker_state,
       clock_timestamp() - blocker.xact_start AS blocker_transaction_age,
       blocker.query AS blocker_current_or_last_sql
FROM pg_stat_activity AS waiter
CROSS JOIN LATERAL unnest(pg_blocking_pids(waiter.pid)) AS blocking(pid)
LEFT JOIN pg_stat_activity AS blocker ON blocker.pid = blocking.pid
WHERE waiter.datname = current_database()
  AND waiter.wait_event_type = 'Lock';
```

Look for the stock decrement as `waiting_sql` and `stock-audit-lab` as the blocker. The audit session should be `idle in transaction`: it is not running SQL, but its transaction and locks are still open. For an idle session, `query` is its last statement, not a complete history of what the transaction did. In production you need authorized access to see other roles' activity, and query text can contain sensitive data.

Now run `ROLLBACK;` in the first session. That undoes the audit timestamp change and releases its lock. Wait for Inventory's `Reservation SQL finished, changed=1` line, then check the committed quantity in the second session.

```sql
SELECT available FROM stock WHERE sku = 'MUG-42';
```

If you ran exactly the baseline request and the blocked request, you should now see eight units. The second unit was removed after Orders returned `504`. You have reproduced both the timeout and the late side effect without changing the amount of time Orders waits.

**Key points**
- The outbound span and the downstream server span have different IDs in the same trace.
- A blocked SQL statement can hold a database connection after its HTTP caller times out.
- Capture the wait and its blocker before ending the transaction that proves the relationship.

## Fix the Lock Holder, Not the Symptom

Contain the incident before redesigning the worker. Pause new audit runs, then coordinate with the owner to let the current transaction finish or roll it back. Pausing the schedule does not release locks already held. Ending a transaction can discard valid work, so identify the session, transaction owner, and consequences before intervening.

```mermaid
flowchart TD
    A["Audit opens transaction"] --> B["Audit updates stock row"]
    B --> C["Audit waits on reporting"]
    C --> D["Reservations wait on row"]
    D --> E["Inventory pool fills"]
    E --> F["Other SKUs slow down"]
```

1. **Audit opens transaction** starts the unit of work in which the worker's database changes will commit or roll back together.
2. **Audit updates stock row** locks the row even though the worker is only recording audit activity.
3. **Audit waits on reporting** keeps that transaction open while the worker waits for a different service.
4. **Reservations wait on row** because their stock updates conflict with the unfinished audit update.
5. **Inventory pool fills** if enough reservation statements wait concurrently. Each one keeps its borrowed connection.
6. **Other SKUs slow down** once unrelated requests cannot get a connection. By then the scope of the symptoms is wider than the scope of the original lock.

The audit worker's reporting call is read-only and does not depend on stock remaining unchanged. Make that call first. After it succeeds, record the audit in a short transaction. In `psql` with autocommit on, the corrected database part is just one statement:

```sql
-- Run only after the reporting call succeeds, with no open transaction.
UPDATE stock SET audited_at = clock_timestamp()
WHERE sku = 'MUG-42'; -- This autocommit statement releases its lock when it finishes.
```

Moving the call is safe here because the timestamp records when a successful review was recorded; it does not assert that a previously read quantity is still current. If the job instead computes a new quantity from an earlier read, moving the call can introduce a lost update. In that design, validate the input version as part of the write and explicitly handle a mismatch. Shortening a transaction does not remove the need to protect the decision it makes.

Give Inventory its own limit on waiting as a separate safeguard. Here is a SQL experiment that bounds lock waiting and statement execution in the transaction that owns the update. It does not configure the Java controller or change the audit worker.

```sql
BEGIN;
SET LOCAL lock_timeout = '700ms';
SET LOCAL statement_timeout = '1100ms';
UPDATE stock SET available = available - 1
WHERE sku = 'MUG-42' AND available > 0;
COMMIT;
```

`lock_timeout` limits a lock acquisition wait; `statement_timeout` bounds the statement, including its lock wait. Neither includes time spent borrowing the connection. If the update errors in an explicit transaction, roll it back rather than continuing to issue statements in that transaction. `SET LOCAL` keeps these settings scoped to the transaction instead of changing the defaults for the next borrower of a pooled connection.

Work back from the caller's time budget when applying those limits. Leave time for connection acquisition, application work, and returning the response. Raising the Orders timeout can make one request appear to succeed if it outlasts the lock, but under load it also keeps more Orders threads waiting. Increasing the pool can admit more blocked statements without increasing the rate at which a single locked row can be updated.

**Key points**
- Release or shorten the transaction that holds the lock before tuning callers.
- Time spent borrowing a connection is separate from time spent executing SQL.
- Move external calls outside a write transaction only if the write still has a valid basis.

## What Distributed Failure Debugging Is NOT

```mermaid
flowchart TD
    A["Trace is missing"] --> B["Check correlation and sampling"]
    C["Caller receives 504"] --> D["Verify write outcome"]
    E["Need more evidence"] --> F["Collect bounded signals"]
```

1. **Trace is missing** leads to **Check correlation and sampling**, not a verdict that the request was dropped. Sampling is the decision to record only a subset of traces.
2. **Caller receives 504** leads to **Verify write outcome**, not another write. The caller stopped waiting before it learned whether the operation committed.
3. **Need more evidence** leads to **Collect bounded signals**: add the smallest measurement or log that can distinguish the remaining explanations.

### Not a Verdict From One Trace

A trace is a record of observed operations, not a recording of everything the system did. A span can be missing because a service did not propagate the header, the trace was not sampled, or the telemetry pipeline lost data. Conversely, a slow Inventory span does not name the audit worker. The database wait and blocker tell you what the span cannot.

Check a known-good request through the same route before interpreting missing data. If even the control does not show linked service logs, verify the client builder and trace propagation before using traces to argue that failing requests never arrived.

### Not a License to Retry

The lab's endpoint decrements stock every time a call succeeds. The caller cannot distinguish “Inventory never received it” from “Inventory committed it after the timeout” using `504` alone. An immediate retry can consume a second unit, and a wave of retries can deepen the queue that caused the timeout.

For an operation that must support safe retries, design a way to identify the same attempt across requests and record its outcome with the write. That property is called *idempotency*: repeating the same logical operation does not apply its effect again. This lab does not implement it. To investigate a real customer's timeout, look up the operation and its recorded outcome instead of replaying the write.

### Not a Dump of Every Signal

Collect a metric for the route template `/orders/{sku}/reserve`, not a separate metric series for every SKU or trace ID. The number of distinct label combinations is called *cardinality*. As that number grows, the metrics system spends more resources storing and querying series, right when you most need it to respond.

Full trace sampling and debug logs are useful on a quiet lab system. In production, collecting every request can overload exporters, increase storage costs, or expose data you do not need. Narrow extra logging by service and time window. Keep credentials and request bodies out, and do not turn a database blocker query into a high-frequency polling job.

**Key points**
- A missing span is a reason to verify instrumentation, not proof of a lost request.
- A timeout on a write leaves its outcome unknown until you check.
- Use bounded metric labels and narrowly scoped diagnostic logging.

## Putting It All Together

After the fix, repeat the reporting delay, not a delay in the reservation request. In the lab, simulate that delay by pausing at the audit `psql` prompt with no open transaction. While paused, send one reservation for `MUG-42` and one for the unaffected `MUG-43`. Verify that each returns `204` and decrements its SKU by exactly one. Then run the corrected audit update in autocommit mode.

```mermaid
flowchart TD
    A["Repeat slow audit reporting"] --> B["Send reservation while reporting is stalled"]
    B --> C["Check status and stock; inspect blockers if it waits"]
    C --> D["Compare errors and pool pressure"]
    D --> E["Keep fix if evidence agrees"]
    D --> F["Reopen diagnosis if it does not"]
```

1. **Repeat slow audit reporting** recreates the upstream delay that kept the old audit transaction open.
2. **Send reservation while reporting is stalled** tests the affected SKU during the failure condition, not after reporting recovers.
3. **Check status and stock; inspect blockers if it waits** verifies success and a one-unit decrement. If the reservation stalls, capture the live waiter-to-blocker relationship. An empty blocker query alone does not prove that no lock is held.
4. **Compare errors and pool pressure** tests whether the fix protects other requests under comparable traffic, not just one request in an idle environment.
5. **Keep fix if evidence agrees** means both the suspected cause and the customer-visible symptoms changed as predicted.
6. **Reopen diagnosis if it does not** means keeping the new evidence and finding the remaining wait. Do not declare recovery because one `curl` succeeded.

Use Actuator to inspect the lab's measurements. The first command selects completed Orders requests by route template and response status. The remaining commands inspect connections currently borrowed from the Inventory pool and threads waiting to borrow one.

```bash
curl -sS -G http://127.0.0.1:8080/actuator/metrics/http.server.requests \
  --data-urlencode 'tag=uri:/orders/{sku}/reserve' \
  --data-urlencode 'tag=status:504'

curl -sS http://127.0.0.1:8081/actuator/metrics/hikaricp.connections.active
curl -sS http://127.0.0.1:8081/actuator/metrics/hikaricp.connections.pending
```

The HTTP timer's count is cumulative for that process and tag combination; the old `504` does not disappear when you fix the worker. Compare the increase over similar traffic windows. The pool measurements are point-in-time values, so take them while the test is running. One blocked reservation should borrow a connection, but need not create a pool queue. In production, use a time series over the incident window rather than inferring saturation from one snapshot.

In the incident record, preserve the failed request's time and trace ID, the database evidence that tied the waiter to the blocker, and the result of repeating the slow audit after the fix. Track timed-out reservations separately until their outcomes are reconciled: restored service tells you that new requests can succeed, not what old requests already committed. When you're done with the lab, stop both Java processes and run `docker stop failure-db` to remove the disposable database container.

**Key points**
- Repeat the original trigger to verify the fix, not just the endpoint.
- Check customer responses, committed data, and resource pressure separately.
- Reconcile writes that timed out before considering the incident closed.
