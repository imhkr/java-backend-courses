# Connection Pools with HikariCP

At 9 a.m., customers start checking whether their orders have shipped. The Java service handles `GET /orders/42` by opening a PostgreSQL connection, reading one row, and disconnecting. The query is small. Opening a connection still means establishing a network connection, authenticating, and starting a database session: the server-side state associated with that client.

The service uses JDBC, Java’s standard API for working with relational databases. A JDBC `Connection` might represent a newly opened session, but it doesn’t have to. The service can keep a physical connection open and give each request a short-lived handle to it.

With HikariCP, a JDBC connection-pooling library, the request borrows a handle, reads the order status, and closes the handle. Closing it normally makes the physical connection available to the next request. The SQL hasn’t changed. The service has stopped reconnecting for every read.

That change also gives the service a decision to make under load. If eight requests already hold all eight connections, the ninth waits for a return. If none comes back within its wait budget, the ninth fails instead of opening a ninth connection. That protects the database from this instance, but it makes slow queries and forgotten closes visible to callers.

**A connection pool is a bounded manager of reusable physical database connections that lends them to application code and takes them back when the code is done.**

## Why Reuse Database Connections?

Without pooling, the lifetime of a physical connection is usually tied to one unit of work. With pooling, the physical connection can outlive many units of work. A **checkout** starts when application code obtains a connection from the pool and ends when it returns it. An **idle** connection is open but not checked out.

```mermaid
flowchart TD
    request["Order request"]
    pool["Orders pool"]
    checkout["Connection checkout"]
    wait["Wait for a connection"]
    failure["Acquisition failure"]
    request --> pool
    pool -->|"Usable connection available"| checkout
    pool -->|"No usable connection yet"| wait
    wait -->|"Connection becomes available"| checkout
    wait -->|"Wait budget expires"| failure
    checkout -->|"Close the handle"| pool
```
1. The **Order request** asks the **Orders pool** for a connection. The pool, not the endpoint, owns the physical connections.
2. If a usable connection is available, the pool grants a **Connection checkout**. The borrower has exclusive use of that connection until it returns it.
3. If none is usable yet, the caller enters **Wait for a connection**. An existing borrower might return one, or the pool might open one if it is below its configured limit.
4. If a connection becomes available in time, the caller gets a **Connection checkout**. Otherwise, **Acquisition failure** ends the attempt without running the order query.
5. Closing the handle ends the **Connection checkout**. The **Orders pool** can lend the physical connection again if it is still usable.

A pool saves connection setup work, not query work. PostgreSQL still executes the `SELECT` for every request. A warmed pool helps when setup is expensive relative to the query, but it won’t repair a slow query or make a table lock release sooner.

Open connections also have a cost when idle: they occupy database sessions and use resources on both sides. For a one-off command that runs one query and exits, a direct connection can be simpler. A long-running service that repeatedly queries the same database is where reuse and a clear connection limit pay off.

**Key points**
- A physical connection can serve many successive checkouts, but not two borrowers at once.
- A pool avoids repeated connection setup; PostgreSQL still runs every query.
- The pool limit caps connections tracked by one pool, not database traffic. A retiring connection can briefly remain open while the pool creates its replacement, so leave headroom in the server's session budget.

## Borrow and Return a Connection

The example uses one Spring Boot application and one PostgreSQL database. The JDBC starter supplies HikariCP, and Boot selects it in this setup because it is available and the application does not declare its own `DataSource`. A `DataSource` is the JDBC interface from which application code obtains connections. Its JDK package is `javax.sql`; it is not a Jakarta EE API.

```mermaid
flowchart TD
    endpoint["Order endpoint"]
    lookup["OrderQueries"]
    acquire["Acquire connection"]
    query["Read order status"]
    cleanup["Close JDBC resources"]
    response["HTTP response"]
    endpoint --> lookup
    lookup --> acquire
    acquire -->|"Checkout succeeds"| query
    acquire -->|"Checkout fails"| response
    query -->|"Result or SQL error"| cleanup
    cleanup --> response
```
1. The **Order endpoint** delegates to **OrderQueries**, which owns the database operation and its resource lifetime.
2. **OrderQueries** calls **Acquire connection** before preparing a statement, because statements belong to a connection.
3. A successful checkout proceeds to **Read order status**. A failed checkout goes to **HTTP response** without a statement to execute or a connection to return.
4. **Read order status** leads to **Close JDBC resources** whether a row was found, no row matched, or a SQL operation failed.
5. Once cleanup finishes, the **HTTP response** reflects the outcome: success, not found, or an error. The endpoint does not hold the connection while it writes the response.

### Set up the application

Use this `pom.xml`. Actuator exposes operational measurements for the exercise later in the lesson. The PostgreSQL JDBC driver is a runtime dependency because the application compiles against the JDBC interfaces.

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
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-actuator</artifactId>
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

Put the following in `src/main/resources/application.yml`. This local pool aims to maintain two idle connections and permits up to eight total. The numeric timeout values are milliseconds. The credentials and HTTP metrics exposure are for the local exercise; in a deployment, supply credentials externally and restrict access to management endpoints.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: orders_app
    password: ${ORDERS_DB_PASSWORD}
    hikari:
      pool-name: orders-pool
      maximum-pool-size: 8 # Counts both checked-out and idle connections.
      minimum-idle: 2
      connection-timeout: 1000
      validation-timeout: 500
  sql:
    init:
      mode: never
management:
  endpoints:
    web:
      exposure:
        include: [health, metrics]
```

### Scope the checkout to the SQL

Put the Java classes in `src/main/java/com/example/orders`, one public class per file. `OrdersApplication` starts the application and discovers the endpoint and repository in its package.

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

`OrderQueries` uses try-with-resources to give each JDBC resource an owner. The `ResultSet`, which is the cursor over query results, closes first. Then the statement closes, then the connection. If preparing the statement fails after the checkout succeeds, Java still closes the connection.

```java
package com.example.orders;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Optional;
import javax.sql.DataSource;
import org.springframework.stereotype.Repository;

@Repository
public class OrderQueries {
    private final DataSource dataSource;

    public OrderQueries(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public Optional<String> findStatus(long orderId) throws SQLException {
        try (Connection connection = dataSource.getConnection(); // Return it on every exit.
             PreparedStatement statement = connection.prepareStatement(
                     "select status from public.orders where id = ?")) {
            statement.setLong(1, orderId);
            try (ResultSet rows = statement.executeQuery()) {
                return rows.next()
                        ? Optional.of(rows.getString("status"))
                        : Optional.empty();
            }
        }
    }
}
```

The repository returns a detached value: a `String` that needs no connection. The controller can build the response from that value after the checkout ends. An empty `Optional` means the order was not found; an `SQLException` means the read could not be completed. This demo lets the latter reach the framework as a server error rather than reporting it as a missing order.

```java
package com.example.orders;

import java.sql.SQLException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@RestController
public class OrderController {
    private final OrderQueries queries;

    public OrderController(OrderQueries queries) {
        this.queries = queries;
    }

    @GetMapping("/orders/{id}")
    public OrderStatus getOrder(@PathVariable("id") long orderId) throws SQLException {
        return queries.findStatus(orderId)
                .map(status -> new OrderStatus(orderId, status))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    public record OrderStatus(long id, String status) {}
}
```

### The wrong way: close the statement but not the connection

This comparison class is deliberately not registered with Spring. If you substituted it for `OrderQueries`, the read could succeed and the code would still leak the checkout. Closing a statement or result set does not close the connection that created it. Enough successful calls can exhaust the pool even when PostgreSQL has finished executing every query.

```java
package com.example.orders;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Optional;
import javax.sql.DataSource;

public class LeakyOrderQueries {
    private final DataSource dataSource;

    public LeakyOrderQueries(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public Optional<String> findStatus(long orderId) throws SQLException {
        Connection connection = dataSource.getConnection(); // Never returned.
        try (PreparedStatement statement = connection.prepareStatement(
                "select status from public.orders where id = ?")) {
            statement.setLong(1, orderId);
            try (ResultSet rows = statement.executeQuery()) {
                return rows.next()
                        ? Optional.of(rows.getString("status"))
                        : Optional.empty();
            }
        }
    }
}
```

**Key points**
- Inject the `DataSource`; acquire a `Connection` for the work rather than storing one in the repository.
- Put the connection in try-with-resources, not just the statement and result set.
- Map results to ordinary Java values before the checkout ends.

## Under the Hood

The line `dataSource.getConnection()` looks the same whether the pool has an idle connection, needs to open one, or is full. The distinction matters: all three paths run before the application can execute SQL, and only the first is normally cheap.

This sequence shows ordinary checkout and return after the pool has started. A lazy first call also has to initialize the pool before delegating to it.

```mermaid
sequenceDiagram
    participant App as OrderQueries
    participant Source as HikariDataSource
    participant Pool as HikariPool
    participant Bag as ConcurrentBag
    participant Proxy as JDBC connection proxy
    participant DB as PostgreSQL
    App->>Source: getConnection()
    Source->>Pool: getConnection()
    loop Until an entry is accepted or acquisition times out
        Pool->>Bag: Borrow with remaining timeout
        alt Entry claimed
            Bag-->>Pool: Return claimed entry
            Pool->>Pool: Check eviction and validate when needed
            opt Entry rejected
                Pool->>Bag: Remove entry
                Pool->>Pool: Recompute remaining acquisition budget
            end
        else Bag wait times out
            Bag-->>Pool: Return null
        end
    end
    alt Entry accepted
        Pool-->>Source: Return JDBC proxy
        Source-->>App: Return JDBC proxy
        App->>DB: Execute SELECT via JDBC statement and driver
        DB-->>App: Return result via driver
        App->>Proxy: close()
        Proxy->>Proxy: Clean up checkout
        Proxy->>Pool: Recycle via PoolEntry
        alt Entry marked for eviction
            Pool->>Bag: Remove entry
        else Entry not marked for eviction
            Pool->>Bag: requite(entry)
        end
    else Acquisition times out
        Pool-->>Source: Throw SQLTransientConnectionException
        Source-->>App: Propagate failure
    end
```
1. **OrderQueries** calls `getConnection()` on the configured **HikariDataSource**. The repository sees only the JDBC interface.
2. **HikariDataSource** delegates to **HikariPool**, which asks **ConcurrentBag** to claim an entry.
3. **ConcurrentBag** claims entries exclusively; it does not check their liveness. **HikariPool** rejects entries already marked for eviction and validates other entries when needed. After a rejection, it removes the entry and tries again if acquisition time remains.
4. Once **HikariPool** accepts an entry, it returns a JDBC proxy through **HikariDataSource** to **OrderQueries**.
5. **OrderQueries** uses the JDBC statement and driver to send the `SELECT`. **PostgreSQL** executes it and returns the result.
6. **OrderQueries** closes the proxy. After cleanup on the normal return path, **HikariPool** returns an unmarked entry to **ConcurrentBag** or removes it if it is marked for eviction.
7. If the bag wait expires or a rejected entry leaves no time for another attempt, **HikariPool** throws `SQLTransientConnectionException`. The caller does not receive a JDBC proxy.

### What exists at startup

Spring Boot creates and configures the `HikariDataSource` bean. The usual no-argument construction path does not build the `HikariPool` until the first `getConnection()` call. The data source synchronizes that initialization so concurrent first callers don’t create separate pools. By contrast, constructing a `HikariDataSource` directly with a `HikariConfig` starts the pool in the constructor.

The first borrower is not necessarily an HTTP request. A startup component that needs the database can trigger initialization earlier. In this example, Spring’s SQL script initialization is off; the schema is loaded separately. The important distinction is that a configured data source bean does not, by itself, prove that the pool is warm or that the database is reachable.

Each physical connection is represented inside the pool by a `PoolEntry`. The entry holds the driver’s connection and state used to coordinate borrowers and manage the connection’s lifetime. When the pool needs more entries, a background connection-creation worker can open them. The PostgreSQL driver does the network and authentication work. The pool also schedules maintenance to handle idle or aging entries. A caller waiting for room to work does not get to bypass the limit by opening its own connection.

### What a checkout does on the caller’s thread

`HikariPool.getConnection()` calls `ConcurrentBag.borrow()`. The bag can check references kept for the current thread, then scan a shared list of entries. A thread-local reference is a shortcut to an entry, not a private connection. To take it, the caller must atomically change the entry from idle to in use. If two callers see the same idle entry, only one wins that change.

When the bag cannot find an idle entry, a caller can wait for a handoff. The handoff uses a `SynchronousQueue`: a returning or newly created entry can be offered directly to a waiting borrower. It is not a queue of SQL work, and the fast paths mean you should not treat checkout order as a strict first-come, first-served guarantee.

A claimed entry is not always usable. The pool can discard an entry already marked for removal, or validate one that hasn’t been used recently. Without a configured test query, HikariCP uses JDBC `Connection.isValid()` for validation. It need not validate every recently used connection. If an entry fails the check, the pool can discard it and try again with the remaining acquisition budget. When ordinary acquisition times out, HikariCP throws `SQLTransientConnectionException`.

### What `close()` actually closes

`ProxyConnection.close()` first closes any statements still tracked for that checkout. On the normal return path, it rolls back pending work if auto-commit is off and the proxy has tracked uncommitted work. It resets tracked JDBC settings that changed, such as auto-commit or transaction isolation, and clears warnings before recycling the entry. This cleanup is a safeguard, not a substitute for explicitly committing or rolling back the work your code started.

Recycling ends the lifetime of that proxy as a usable handle. On the normal recycle path, the pool makes an entry that is not marked for eviction available through `ConcurrentBag.requite()`. Recycling does not perform a liveness check. If the connection has been marked for retirement, the pool removes it instead. That is why `close()` is mandatory for every checkout even though it usually does not disconnect from PostgreSQL.

### See It Yourself

Add this to the local `application.yml` to see HikariCP startup and pool statistics. Watch what gets logged before the first order request and what starts only after a caller needs a connection. Keep this logging local or time-limited; the metrics in the next section are better for continuous observation.

```yaml
logging:
  level:
    com.zaxxer.hikari: DEBUG
```

For the exact call path, put breakpoints at `HikariDataSource.getConnection()`, `ConcurrentBag.borrow()`, and `ProxyConnection.close()`. Send an order request and inspect the entry and the returned proxy. Send another request and look for reuse of an existing entry; it need not be the same entry if more than one is idle. Use the breakpoints to inspect order, not timing: pausing threads changes how the pool behaves.

**Key points**
- Spring can create the data source before HikariCP creates the underlying pool.
- A checkout claims a shared entry exclusively before returning a JDBC proxy.
- Closing the proxy ends the checkout; a usable physical connection can stay open.

## Size and Operate the Pool

Size a pool against two limits: how much concurrent work the database can handle and how many sessions the deployment can afford. A pool that is too small can make callers wait while the database has spare capacity. A pool that is too large can move the wait into PostgreSQL, where more queries compete for CPU, storage, and locks.

```mermaid
flowchart TD
    symptom["Slow order requests"]
    pending["Checkout waiters"]
    held["Long connection holds"]
    capacity["Check database headroom"]
    other["Measure SQL and app work"]
    symptom -->|"Callers wait for a connection"| pending
    symptom -->|"Checkout stays fast"| other
    pending -->|"Borrowers hold connections longer"| held
    pending -->|"Hold times stay normal"| capacity
    held --> other
```
1. Start with **Slow order requests** and measure acquisition time separately from the work after checkout.
2. If callers are waiting to acquire a connection, inspect **Checkout waiters**. They show where requests are queued, not why the pool is busy.
3. If checkout stays fast, **Measure SQL and app work** instead. Increasing the pool limit does not address latency outside acquisition.
4. If waiters appear while borrowers keep connections longer than usual, investigate **Long connection holds**. Then **Measure SQL and app work** to distinguish a slow or blocked query from application work done while holding the connection.
5. If callers wait while hold times stay normal, **Check database headroom** before increasing the limit. A burst or a slow connection-creation path can also explain the wait.

### Budget sessions across all instances

Suppose operations allocates 100 PostgreSQL sessions to this service after accounting for other clients and keeping operational headroom. Six running copies at eight connections each can use 48. If a rollout briefly runs ten copies, they can use 80. Budget for the maximum number of copies that can coexist, including any additional pools that connect to the same server.

Estimate the scale of demand using the number of checkouts per second and the average hold time. At a steady 300 checkouts per second with a 20-millisecond average hold, about six connections are checked out on average. At the same rate with an 80-millisecond hold, the workload would need about 24 concurrent checkouts on average to keep up. An eight-connection pool cannot sustain that second case unchanged; callers wait or fail. Neither estimate tells you how much concurrency PostgreSQL can handle or how often short bursts will fill the pool.

The example uses `minimum-idle: 2`, so the pool can grow toward eight when requests arrive and shrink when demand subsides. Growth costs connection setup time. If you omit `minimum-idle`, HikariCP defaults it to the maximum pool size, which favors readiness at the cost of more open idle sessions. Choose deliberately. Tune `max-lifetime` below a known infrastructure connection-age limit if you have one; it governs retirement, not the deadline for a query already using the connection.

### Give each wait its own budget

`connection-timeout: 1000` limits the ordinary wait to obtain a connection. It does not stop a `SELECT` after one second. `validation-timeout: 500` is for checking a connection, not for application SQL. A request deadline is a separate limit again; a client giving up on HTTP does not by itself guarantee that the JDBC operation stops.

PostgreSQL’s `statement_timeout` limits server-side statement execution, including time spent waiting for a lock. This example uses `SET LOCAL`, which changes the setting only for the current transaction, the unit of work bounded here by `BEGIN` and `COMMIT`. It does not alter the pool’s checkout wait.

```sql
begin;
set local statement_timeout = '750ms'; -- Applies to statements in this transaction.
select status from public.orders where id = 42;
commit;
```

Choose budgets that leave time for acquisition, SQL, and response work within the caller’s deadline. In a production endpoint, you might map a known acquisition failure to `503 Service Unavailable`. Don’t turn every SQL error into `503`, and don’t automatically retry pool exhaustion: a retry asks the same busy pool for another slot.

### Compare the pool’s view with PostgreSQL’s

A **gauge** shows a current value, a **timer** records durations, and a **counter** accumulates events. For this example, compare active checkouts and pending borrowers with acquisition time, usage time, and the number of timeouts. Usage is how long the application held the checkout, not just how long PostgreSQL executed SQL.

```bash
for metric in active pending acquire usage timeout; do
  curl --silent --show-error \
    "http://localhost:8080/actuator/metrics/hikaricp.connections.${metric}?tag=pool:orders-pool"
  printf '\n'
done
```

From a separate SQL session, compare those measurements with PostgreSQL’s session information. `SHOW max_connections` reports the server-wide setting, not the number of sessions allocated to your application. `pg_stat_activity` shows what the server knows about sessions, including whether they are waiting and whether a transaction is still open.

```sql
show max_connections;

select pid, state, wait_event_type, wait_event, xact_start
from pg_stat_activity
where datname = current_database()
  and usename = 'orders_app'
  and pid <> pg_backend_pid()
order by pid;
```

An active checkout in HikariCP can appear `idle` in PostgreSQL: the Java caller still owns the connection, but the server is waiting for its next command. That gap is a useful clue when code holds a connection across another operation. An `idle in transaction` session is different: it is waiting for its next command with a transaction still open, so it can retain locks or other transaction resources.

**Key points**
- Budget pool maxima across concurrent instances, including overlapping deployments.
- Size from measured hold times and database headroom, not from the number of request threads.
- Track acquisition, checkout duration, and SQL execution separately.

## What HikariCP Is NOT

```mermaid
flowchart TD
    app["Application"]
    pool["HikariCP"]
    db["PostgreSQL"]
    app -->|"Borrow and return"| pool
    pool -->|"Lend a JDBC handle"| app
    app -->|"Run SQL through the handle"| db
    app -->|"Choose commit or rollback"| db
```
1. The **Application** borrows from and returns to **HikariCP**. Those operations define who owns the checkout and for how long.
2. **HikariCP** lends a JDBC handle to the **Application**. It supplies access to a session, not data from a previous request.
3. The **Application** runs SQL through the handle and driver; **PostgreSQL** does the execution.
4. For explicitly managed transactions, the **Application**, directly or through its transaction manager, chooses commit or rollback. **PostgreSQL** carries out that decision.

### Not a query cache

Two requests for order `42` may use the same physical connection, but both run the `SELECT`. PostgreSQL may already have the relevant data in memory, which is different from HikariCP remembering the previous result. If you need to avoid repeated reads entirely, that is a separate caching decision with a freshness cost.

### Not a transaction manager

Pooling answers who can use a connection. Transaction management answers which operations commit or roll back together. For example, Spring’s `JdbcTemplate` uses `DataSourceUtils` to participate in a Spring-managed JDBC transaction. Calling the raw `HikariDataSource.getConnection()` inside such a transaction is not equivalent: it can borrow a second connection rather than use the one Spring has associated with the current transaction.

Nor is a returned session necessarily a blank session. HikariCP can track supported JDBC setter calls, but it does not parse arbitrary SQL to undo session changes. In auto-commit mode, this change to `search_path`, PostgreSQL’s list of schemas to search for unqualified names, can persist into the next checkout:

```sql
set search_path to public; -- Changes the session, not just this read.
select status from orders where id = 42;
```

If all you need is to choose the schema for that table, name it in the query and leave the session alone:

```sql
select status from public.orders where id = 42; -- No session state to undo.
```

### Not a way to multiply database capacity

A pool can bound the number of connections. It cannot make PostgreSQL complete more work than its resources allow. If eight reads are blocked by a table lock, adding eight more connections can create eight more blocked reads. The useful change is to remove or shorten the blocking work, not to increase how many requests can wait inside the database.

**Key points**
- Connection reuse does not reuse query results.
- Use transaction-aware JDBC access when the application manages transactions through Spring.
- Avoid changing session-wide SQL settings when a query-local alternative is enough.

## Putting It All Together

Reproduce a saturated pool without introducing a connection leak. A separate PostgreSQL session will hold an exclusive table lock that blocks ordinary reads of `orders`. This makes healthy application code hold its checkouts long enough for other callers to run out of time. Run this only against the local database.

```mermaid
flowchart TD
    requests["Concurrent order requests"]
    pool["Orders pool"]
    readers["Requests with a connection"]
    lock["Table lock"]
    waiters["Waiting requests"]
    timeouts["Checkout timeouts"]
    requests --> pool
    pool -->|"Connection available"| readers
    readers -->|"SELECT waits for"| lock
    pool -->|"All connections checked out"| waiters
    waiters -->|"Connection returned in time"| readers
    waiters -->|"Acquisition budget expires"| timeouts
    lock -->|"Rollback releases lock"| readers
    readers -->|"Close returns connection"| pool
```
1. **Concurrent order requests** ask the **Orders pool** for connections.
2. While connections are available, callers become **Requests with a connection** and execute their queries.
3. Those requests wait on the **Table lock**. Each still owns its checkout while PostgreSQL waits.
4. Once every connection is checked out, additional callers become **Waiting requests** rather than opening extra sessions.
5. A waiting caller joins **Requests with a connection** if it gets a returned connection in time. Otherwise it joins **Checkout timeouts** and never sends its `SELECT`.
6. Rolling back the session holding the **Table lock** lets the blocked reads continue.
7. As **Requests with a connection** finish, they close their handles and return the connections to the **Orders pool**.

Save the schema as `schema-local.sql`. This is a repeatable experiment with a fresh local database, not a production migration.

```sql
create table public.orders (
    id bigint primary key,
    status text not null
);

insert into public.orders (id, status) values (42, 'SHIPPED');
```

Start PostgreSQL and wait until the readiness check succeeds before loading the schema. Then start the Java service with Maven using JDK 25.

```bash
docker run --rm --detach --name orders-db \
  --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_DB=orders \
  --env POSTGRES_USER=orders_app \
  --env POSTGRES_PASSWORD=orders_local \
  postgres:19

docker exec orders-db pg_isready -h 127.0.0.1 -U orders_app -d orders
docker exec -i orders-db psql -v ON_ERROR_STOP=1 -U orders_app -d orders < schema-local.sql
ORDERS_DB_PASSWORD=orders_local mvn spring-boot:run
```

Confirm that a normal read returns order `42` with status `SHIPPED`.

```bash
curl --fail-with-body http://localhost:8080/orders/42
```

Open `docker exec -it orders-db psql -U orders_app -d orders` in a separate terminal. Run the following and leave that session open. The lock is held until the transaction ends.

```sql
begin;
lock table public.orders in access exclusive mode; -- Blocks the application's SELECT.
```

From another terminal, run concurrent requests. While they run, inspect the pool metrics or `pg_stat_activity` from another session. The pending gauge can fall quickly as callers time out; the timeout counter is easier to inspect after the burst.

```bash
for request_number in {1..12}; do
  curl --silent --show-error --output /dev/null --max-time 20 \
    --write-out "request=${request_number} status=%{http_code}\n" \
    http://localhost:8080/orders/42 &
done
wait
```

Once you’ve observed contention, release the lock in the session that took it. Don’t wait for every request to finish before releasing it: the reads that acquired connections are still blocked. The `curl` deadline only bounds how long the client waits.

```sql
rollback;
```

With the lock held, expect some callers to fail acquisition if the burst fills the pool and lasts beyond the wait budget. They can receive HTTP `500` in this demo because it leaves the SQL exception to the framework. The exact split depends on when the requests arrive, how quickly the pool adds connections, and when you release the lock. After release, the blocked reads can complete and later requests can succeed without an application restart.

That recovery is the distinction worth remembering. Blocked queries hold real checkouts and return them when the work can finish. Leaked checkouts are not returned even after PostgreSQL finishes the query. Both can produce acquisition timeouts; the pool metrics, database session state, and checkout scope tell you which problem to fix.

**Key points**
- Reproduce contention by blocking the SQL, not by breaking connection cleanup.
- A checkout timeout explains where a caller failed, not why the connections were busy.
- Fix the cause of long or missing returns before raising the pool limit.
