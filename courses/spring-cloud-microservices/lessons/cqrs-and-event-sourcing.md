# CQRS and Event Sourcing

At 10:02, a customer places a $25.00 order. At 10:03, support cancels it. The `orders` table now says `CANCELLED`. That is enough to render a badge, but it does not tell support whether the cancellation was accepted before or after a second request arrived.

The team adds a history table and updates it alongside `orders`. Then a retry exposes a harder question: did this request cancel the order, or is it repeating a cancellation that already succeeded? The current status alone cannot answer that.

Instead, the order service records two accepted facts in order: `ORDER_PLACED` at version 1 and `ORDER_CANCELLED` at version 2. A request to cancel is a **command**: the service can accept or refuse it. An accepted cancellation is an **event**: it records what happened.

Support still needs a fast lookup, not a history replay on every page load. A worker turns the events into a one-row summary. The cancellation response can report version 2 even if that summary still says `PLACED` at version 1.

**Command Query Responsibility Segregation (CQRS) separates the model that accepts changes from the model that answers reads, while event sourcing makes the ordered record of accepted changes the source of truth.**

## Why Orders Need Two Models

The write path answers, “Is this change allowed now?” The read path answers, “What should I display?” The write path needs the latest accepted version and the rules for changing it. The read path needs a status, a total, and a version in a shape it can fetch in one query.

An **aggregate** is the state whose rules you enforce together when accepting a change. Here, one order is one aggregate: you can place it once and cancel it only after placement. Its **event stream** is the sequence of events for that order. Its **projection** is a read model built from that sequence. The summary is one projection; it is not where cancellation is authorized.

```mermaid
flowchart LR
    C["Cancel command"] --> W["Write model"]
    W --> E["Order event stream"]
    E --> P["Summary worker"]
    P --> S["Order summary"]
    Q["Order query"] --> S
```
1. The **Cancel command** asks the **Write model** to change one order. The write model checks whether the order can be cancelled.
2. The **Write model** appends an accepted cancellation to the **Order event stream**. A refused command adds no event.
3. The **Summary worker** reads accepted events from the **Order event stream**, in version order for that order.
4. The **Summary worker** updates the **Order summary** and records how far it got.
5. The **Order query** reads the **Order summary** without replaying history or acquiring the write lock.

This design has **eventual consistency** on the read side: the summary catches up after the write commits, provided the worker keeps making progress. It does not mean the write rules are eventually enforced. The service decides whether to cancel against committed history, not against the potentially stale summary.

Use the split when the difference pays for itself. If all you need is an order badge and rules that fit a single row update, a conventional table is a better starting point. Add a separate read model when you need a different shape or workload. Make events authoritative only when reconstructing accepted decisions matters enough to own the history for years.

**Key points**
- Commands can be refused; events record changes already accepted.
- Write decisions use authoritative history, not the summary shown to users.
- CQRS and event sourcing solve different problems; you can adopt either one alone.

## Build the Write and Read Paths

This implementation keeps both paths in PostgreSQL. It needs no message broker. The **stream head** stores the latest accepted version and gives concurrent writers one row to lock. The **work row** tells the worker how far an order needs to advance. The summary's version is its **checkpoint**: the last event reflected in the summary.

```mermaid
flowchart LR
    W["Command transaction"] -->|Lock before checking the version| H["Stream head"]
    W -->|Append accepted event| E["Event history"]
    W -->|Advance after append| H
    W -->|Upsert work| Q["Projection work"]
    Q --> P["Worker transaction"]
    E -->|Next bounded batch| P
    S["Summary and checkpoint"] -->|Read saved state and version| P
    P -->|Save state and version| S
    P --> Q
```
1. The **Command transaction** locks the **Stream head** before checking the expected version and deciding whether to accept a new command.
2. If the command succeeds, the **Command transaction** adds the accepted fact to **Event history**, then advances the **Stream head**.
3. The **Command transaction** updates **Projection work** in the same commit, so a committed event cannot lose its signal to the worker.
4. **Projection work** gives the **Worker transaction** an order and a target version.
5. The **Worker transaction** reads the next batch from **Event history**: up to 100 events after the summary's checkpoint, without going past the claimed target.
6. The **Worker transaction** saves the **Summary and checkpoint** together.
7. The **Worker transaction** clears finished **Projection work** or leaves it queued for another batch, in the same commit as the summary update.

### Dependencies and Tables

In a Spring Boot 4.2.0 Maven project, set `java.version` to `25` and add these dependencies to `pom.xml`. The Boot parent manages the dependency versions. Use the Boot Maven plugin to run the application locally.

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
</dependencies>
```

Put this configuration in `src/main/resources/application.yml`. Script initialization is for the local example; use versioned database migrations in a deployed service.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: orders
    password: ${ORDERS_DB_PASSWORD}
  sql:
    init:
      mode: always
```

Put the following schema in `src/main/resources/schema.sql`. Event versions start at 1 and are scoped to an order. The primary key supports ordered reads over a range of versions. A second unique constraint protects command identity within that order. `queued_at` decides which available work row to try first; it is not a record of event order.

```sql
CREATE TABLE IF NOT EXISTS order_stream (
    order_id uuid PRIMARY KEY,
    version bigint NOT NULL CHECK (version >= 0)
);

CREATE TABLE IF NOT EXISTS order_event (
    order_id uuid NOT NULL REFERENCES order_stream (order_id),
    version bigint NOT NULL CHECK (version > 0),
    command_id uuid NOT NULL,
    event_type text NOT NULL,
    amount_cents bigint NOT NULL,
    PRIMARY KEY (order_id, version),
    UNIQUE (order_id, command_id),
    CHECK (
        (event_type = 'ORDER_PLACED' AND amount_cents > 0)
        OR (event_type = 'ORDER_CANCELLED' AND amount_cents = 0)
    )
);

CREATE TABLE IF NOT EXISTS order_projection_work (
    order_id uuid PRIMARY KEY REFERENCES order_stream (order_id),
    target_version bigint NOT NULL CHECK (target_version > 0),
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS order_projection_work_queue_idx
    ON order_projection_work (queued_at, order_id);

CREATE TABLE IF NOT EXISTS order_summary (
    order_id uuid PRIMARY KEY REFERENCES order_stream (order_id),
    status text NOT NULL CHECK (status IN ('PLACED', 'CANCELLED')),
    total_cents bigint NOT NULL CHECK (total_cents > 0),
    version bigint NOT NULL CHECK (version > 0)
);
```

### Rebuild State and Accept a Command

**Replay** applies recorded events in order to reconstruct state. It must give the same result for the same history. In `OrderHistory.java`, applying a cancellation keeps the original total; zero in the cancellation event means it carries no new amount. Applying an event calls no clock, database, or remote service.

```java
package com.example.orders;

import java.sql.ResultSet;
import java.sql.SQLException;

final class OrderHistory {
    enum Kind { ORDER_PLACED, ORDER_CANCELLED }
    enum Status { NEW, PLACED, CANCELLED }

    record Event(long version, Kind kind, long amountCents) {}

    record State(Status status, long totalCents, long version) {
        static State empty() {
            return new State(Status.NEW, 0, 0);
        }

        State apply(Event event) {
            if (event.version() != version + 1) {
                throw new IllegalStateException("Noncontiguous order history");
            }
            return switch (event.kind()) {
                case ORDER_PLACED -> {
                    if (status != Status.NEW || event.amountCents() <= 0) {
                        throw new IllegalStateException("Invalid placement in history");
                    }
                    yield new State(Status.PLACED, event.amountCents(), event.version());
                }
                case ORDER_CANCELLED -> {
                    if (status != Status.PLACED) {
                        throw new IllegalStateException("Invalid cancellation in history");
                    }
                    yield new State(Status.CANCELLED, totalCents, event.version());
                }
            };
        }
    }

    static Event mapEvent(ResultSet row, int rowNumber) throws SQLException {
        return new Event(
                row.getLong("version"),
                Kind.valueOf(row.getString("event_type")),
                row.getLong("amount_cents"));
    }
}
```

The client sends the `expectedVersion` it acted on and a `commandId` that it reuses only for an identical attempt. Checking the version prevents a new request based on old information from changing the order. Checking the command ID first lets a retry recover the original acknowledgement, even after the order has advanced. In this example, each successful command emits exactly one event, so the original expected version is the event's version minus one.

`OrderCommands.java` uses Spring's `JdbcClient` to run SQL with bound parameters. A transaction makes the append, the head advance, and the work signal one atomic change: either all commit or none do.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderCommands {
    public record Ack(long version) {}

    static final class BadCommand extends RuntimeException {
        BadCommand(String message) { super(message); }
    }

    static final class Conflict extends RuntimeException {
        Conflict(String message) { super(message); }
    }

    private final JdbcClient jdbc;

    public OrderCommands(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public Ack handle(UUID orderId, UUID commandId, long expectedVersion,
                      OrderHistory.Kind kind, long amountCents) {
        if (commandId == null || expectedVersion < 0
                || (kind == OrderHistory.Kind.ORDER_PLACED && amountCents <= 0)
                || (kind == OrderHistory.Kind.ORDER_CANCELLED && amountCents != 0)) {
            throw new BadCommand("Invalid command ID, version, or amount");
        }

        jdbc.sql("""
                INSERT INTO order_stream (order_id, version) VALUES (?, 0)
                ON CONFLICT (order_id) DO NOTHING
                """).param(orderId).update();

        long head = jdbc.sql("""
                SELECT version FROM order_stream WHERE order_id = ? FOR NO KEY UPDATE
                """).param(orderId).query(Long.class).single(); // Lock through commit.

        var prior = jdbc.sql("""
                SELECT version, event_type, amount_cents FROM order_event
                WHERE order_id = ? AND command_id = ?
                """).param(orderId).param(commandId)
                .query(OrderHistory::mapEvent).optional();

        if (prior.isPresent()) {
            var event = prior.get();
            if (event.kind() != kind || event.amountCents() != amountCents
                    || event.version() - 1 != expectedVersion) {
                throw new Conflict("Command ID already used for a different request");
            }
            return new Ack(event.version());
        }

        if (expectedVersion != head) {
            throw new Conflict("Expected version " + expectedVersion + ", current " + head);
        }

        var state = OrderHistory.State.empty();
        var history = jdbc.sql("""
                SELECT version, event_type, amount_cents FROM order_event
                WHERE order_id = ? ORDER BY version
                """).param(orderId).query(OrderHistory::mapEvent).list();
        for (var event : history) {
            state = state.apply(event);
        }
        if (state.version() != head) {
            throw new IllegalStateException("Stream head does not match history");
        }
        if ((kind == OrderHistory.Kind.ORDER_PLACED && state.status() != OrderHistory.Status.NEW)
                || (kind == OrderHistory.Kind.ORDER_CANCELLED
                    && state.status() != OrderHistory.Status.PLACED)) {
            throw new Conflict("Command not allowed for status " + state.status());
        }

        long next = head + 1;
        jdbc.sql("""
                INSERT INTO order_event (order_id, version, command_id, event_type, amount_cents)
                VALUES (?, ?, ?, ?, ?)
                """).param(orderId).param(next).param(commandId)
                .param(kind.name()).param(amountCents).update();
        jdbc.sql("UPDATE order_stream SET version = ? WHERE order_id = ?")
                .param(next).param(orderId).update();
        jdbc.sql("""
                INSERT INTO order_projection_work (order_id, target_version) VALUES (?, ?)
                ON CONFLICT (order_id) DO UPDATE SET target_version = EXCLUDED.target_version
                """).param(orderId).param(next).update(); // Enqueue in the append transaction.
        return new Ack(next);
    }
}
```

### Project a Bounded Batch

`OrderProjector.java` claims one work row. `SKIP LOCKED` lets another worker take a different order rather than wait for the first worker's claim. The version range limits a batch to 100 events. This particular order can have only two events; the bound matters when you use the design with longer streams or rebuild a large projection.

```java
package com.example.orders;

import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderProjector {
    public record Summary(UUID orderId, OrderHistory.Status status,
                          long totalCents, long version) {}

    private record Work(UUID orderId, long targetVersion) {}

    private final JdbcClient jdbc;

    public OrderProjector(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<Summary> find(UUID orderId) {
        return jdbc.sql("""
                SELECT status, total_cents, version FROM order_summary WHERE order_id = ?
                """).param(orderId).query((row, rowNumber) ->
                new Summary(orderId, OrderHistory.Status.valueOf(row.getString("status")),
                        row.getLong("total_cents"), row.getLong("version"))).optional();
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public boolean projectNext() {
        var claimed = jdbc.sql("""
                SELECT order_id, target_version FROM order_projection_work
                ORDER BY queued_at, order_id LIMIT 1 FOR UPDATE SKIP LOCKED
                """).query((row, rowNumber) ->
                new Work(row.getObject("order_id", UUID.class),
                        row.getLong("target_version"))).optional();
        if (claimed.isEmpty()) {
            return false;
        }

        var work = claimed.get();
        var state = find(work.orderId())
                .map(summary -> new OrderHistory.State(
                        summary.status(), summary.totalCents(), summary.version()))
                .orElseGet(OrderHistory.State::empty);
        long start = state.version();
        long target = work.targetVersion();
        if (start >= target) {
            throw new IllegalStateException("Projection work must advance the checkpoint");
        }
        long stop = start + Math.min(100L, target - start);
        var events = jdbc.sql("""
                SELECT version, event_type, amount_cents FROM order_event
                WHERE order_id = ? AND version > ? AND version <= ?
                ORDER BY version
                """).param(work.orderId()).param(start).param(stop)
                .query(OrderHistory::mapEvent).list();
        for (var event : events) {
            state = state.apply(event);
        }
        if (state.version() != stop) {
            throw new IllegalStateException("Missing events for projection");
        }

        jdbc.sql("""
                INSERT INTO order_summary (order_id, status, total_cents, version)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (order_id) DO UPDATE SET
                    status = EXCLUDED.status, total_cents = EXCLUDED.total_cents,
                    version = EXCLUDED.version
                """).param(work.orderId()).param(state.status().name())
                .param(state.totalCents()).param(state.version()).update();
        if (stop == target) {
            jdbc.sql("DELETE FROM order_projection_work WHERE order_id = ?")
                    .param(work.orderId()).update(); // Commit with the checkpoint.
        } else {
            jdbc.sql("UPDATE order_projection_work SET queued_at = clock_timestamp() WHERE order_id = ?")
                    .param(work.orderId()).update();
        }
        return true;
    }
}
```

In `OrdersApplication.java`, keep the scheduler and the transactional worker in different beans. Each call to `projectNext()` then gets its own transaction. One polling turn attempts up to 20 batches before waiting 100 milliseconds after the turn finishes.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@SpringBootApplication
@EnableScheduling
public class OrdersApplication {
    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}

@Component
class ProjectionSchedule {
    private final OrderProjector projector;

    ProjectionSchedule(OrderProjector projector) {
        this.projector = projector;
    }

    @Scheduled(fixedDelay = 100)
    public void poll() {
        for (int batch = 0; batch < 20; batch++) {
            if (!projector.projectNext()) {
                return;
            }
        }
    }
}
```

### Expose the Version

In `OrderHttp.java`, a successful write returns the accepted version. A query with `minVersion` requests a summary at least that recent, not a historical snapshot at that version. This API uses `202 Accepted` with `Retry-After` when the summary is not ready. Without a minimum, `404` means the read model has no row; it does not prove the order was never placed.

```java
package com.example.orders;

import java.util.UUID;

import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
public class OrderHttp {
    public record Place(UUID commandId, long expectedVersion, long totalCents) {}
    public record Cancel(UUID commandId, long expectedVersion) {}

    private final OrderCommands commands;
    private final OrderProjector projector;

    public OrderHttp(OrderCommands commands, OrderProjector projector) {
        this.commands = commands;
        this.projector = projector;
    }

    @PostMapping("/{orderId}/place")
    public OrderCommands.Ack place(@PathVariable("orderId") UUID orderId, @RequestBody Place body) {
        return commands.handle(orderId, body.commandId(), body.expectedVersion(),
                OrderHistory.Kind.ORDER_PLACED, body.totalCents());
    }

    @PostMapping("/{orderId}/cancel")
    public OrderCommands.Ack cancel(@PathVariable("orderId") UUID orderId, @RequestBody Cancel body) {
        return commands.handle(orderId, body.commandId(), body.expectedVersion(),
                OrderHistory.Kind.ORDER_CANCELLED, 0);
    }

    @GetMapping("/{orderId}")
    public ResponseEntity<OrderProjector.Summary> get(
            @PathVariable("orderId") UUID orderId,
            @RequestParam(name = "minVersion", defaultValue = "0") long minVersion) {
        if (minVersion < 0) {
            throw new OrderCommands.BadCommand("Minimum version cannot be negative");
        }
        var summary = projector.find(orderId);
        if (minVersion > 0 && (summary.isEmpty() || summary.get().version() < minVersion)) {
            return ResponseEntity.status(HttpStatus.ACCEPTED)
                    .header(HttpHeaders.RETRY_AFTER, "1").build();
        }
        return ResponseEntity.of(summary);
    }

    @ExceptionHandler({OrderCommands.BadCommand.class, OrderCommands.Conflict.class})
    public ResponseEntity<ProblemDetail> commandError(RuntimeException failure) {
        HttpStatus status = failure instanceof OrderCommands.Conflict
                ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST;
        return ResponseEntity.status(status)
                .body(ProblemDetail.forStatusAndDetail(status, failure.getMessage()));
    }
}
```

**Key points**
- An accepted event and the instruction to project it commit together.
- An exact retry of an accepted command for the same order returns its original version; a valid new command with a stale version conflicts.
- A read checkpoint records what the summary actually contains, not what the write path has accepted.

## Under the Hood

Follow a cancellation with `expectedVersion=1`. The sequence shows one possible timing: the client receives the write acknowledgement before the worker catches up. The worker can also commit before the HTTP response reaches the client. Neither outcome changes the meaning of the acknowledgement.

```mermaid
sequenceDiagram
    participant H as HTTP
    participant W as Writer
    participant P as Postgres
    participant T as Worker
    H->>W: Handle cancel
    W->>P: Lock head and read history
    W->>P: Append event and queue work
    W->>P: Commit write
    W-->>H: Return version 2
    T->>P: Claim work and read events
    T->>P: Save summary and clear work
    T->>P: Commit projection
    H->>P: Read summary
    P-->>H: Summary at version 2
```
1. **HTTP** calls **Writer** with the order ID, command ID, and expected version from the cancellation request.
2. **Writer** locks the head in **Postgres** and reads the history needed to decide whether cancellation is legal.
3. **Writer** appends version 2, advances the head, and queues projection work in **Postgres**.
4. **Writer** commits the write in **Postgres**. Only now can another transaction see the new event and work together.
5. **Writer** returns version 2 to **HTTP**, which can serialize it as the acknowledgement.
6. **Worker** claims the work in **Postgres** and reads events after the saved checkpoint.
7. **Worker** saves the new summary and removes completed work in **Postgres**.
8. **Worker** commits the projection in **Postgres**. A query can now see the cancelled summary.
9. **HTTP** handles a later query and reads the summary from **Postgres**, not the event table.
10. **Postgres** returns the summary at version 2 to **HTTP**, which sends it to the caller.

### What Exists Before the Request

Spring creates the controller, the services, the scheduler bean, and the shared `JdbcClient` at startup. It wraps the two transactional services in proxies: objects that intercept calls before passing them to the application methods. The `@Transactional` annotations describe transaction behavior; they do not open transactions during bean creation.

Spring MVC registers the controller mappings. Scheduling infrastructure registers `ProjectionSchedule.poll()` with a `TaskScheduler`. The worker runs on a scheduler thread; it does not inherit the HTTP request's transaction or depend on an in-memory notification from that request. The shared handoff is the committed work row.

### How the Write Becomes Durable

1. On the servlet request thread, `DispatcherServlet` routes the request to the handler. `RequestMappingHandlerAdapter` invokes it after resolving the path variable and reading the JSON body through an HTTP message converter.
2. The controller calls `commands.handle(...)` through the service proxy. `TransactionInterceptor` starts the transaction through the JDBC transaction manager. Spring binds the JDBC connection to the current thread through `TransactionSynchronizationManager`. The JDBC operations reuse that connection through `DataSourceUtils`, so the separate SQL statements participate in one transaction.
3. PostgreSQL inserts the head if it does not exist, using the primary key to resolve concurrent first placements. The subsequent `SELECT ... FOR NO KEY UPDATE` locks the head row against competing writers while allowing the `FOR KEY SHARE` lock used to check a foreign key. A competing writer for the same order waits; after the first commits, it checks the head it actually locked, not a version read before waiting. Writers for different orders do not contend on that row.
4. `JdbcClient` maps the event result set into a Java list. The primary key on `(order_id, version)` gives PostgreSQL an access path for reading an order's events in sequence. The Java loop reduces the list to one state. This is why replay is predictable, and also why long streams cost memory and time on the write path.
5. The method returns an `Ack` to the interceptor. The interceptor commits before the controller receives that return value. If the commit fails, the controller does not receive a successful acknowledgement. If the commit succeeds but the connection to the client drops, the client can retry the exact command and recover the original acknowledgement.

### Why the Worker Cannot Lose a Concurrent Append

The worker claims the projection work row and reads history using ordinary PostgreSQL reads. The claimed target was committed with its events, so the worker can read through that target without waiting for a newer append to commit. Inserting a new summary also checks its foreign key and takes a `FOR KEY SHARE` lock on the referenced head. That lock is compatible with the writer's `FOR NO KEY UPDATE` lock. With `FOR UPDATE` instead, the worker could wait for the head while the writer waits for the work row.

If a writer reaches the work-row update while the worker owns the row lock, the writer waits. If the worker leaves the row in place, the writer updates its target. If the worker deletes it and commits, the writer can insert a new work row. In either case, the writer cannot commit the new event without leaving a signal for it.

If the worker crashes before commit, PostgreSQL rolls back both the summary change and the work-row change. If it crashes after commit, the summary already contains the checkpoint. The next worker has everything it needs in the database. No Java object tracks progress across transactions.

### See It Yourself

Temporarily add this to `application.yml`. It lets you follow JDBC activity without needing to log command payloads.

```yaml
logging:
  level:
    org.springframework.jdbc: DEBUG
```

Set a breakpoint at the start of `ProjectionSchedule.poll()` and suspend only that thread. Place an order and cancel it while the worker is paused. Run these queries in `psql`, then resume the worker and run them again.

```sql
SELECT order_id, version, event_type FROM order_event ORDER BY order_id, version;
SELECT order_id, target_version FROM order_projection_work;
SELECT order_id, status, version FROM order_summary;
```

On a fresh database, the paused state has events 1 and 2, a work target of 2, and no summary. After the worker commits, the event rows are unchanged, the work row is gone, and the summary says `CANCELLED` at version 2.

**Key points**
- The service proxy commits the write before the controller gets the acknowledgement.
- The head serializes decisions for one order; the work row serializes projection for that order.
- The worker needs only committed events, a target, and a persisted checkpoint to resume.

## Production Costs and Failure Modes

### A Version Check Is Only as Good as Its Lock

A plain read followed by an update is the wrong way to implement the command decision. Both requests can read version 1 and decide they are first. A unique event key can reject a duplicate insert, but it cannot make a decision based on stale state valid.

```sql
-- Wrong: both writers can read version 1 and decide from it.
SELECT version FROM order_stream WHERE order_id = :order_id;

-- Right: keep this lock through validation, append, and commit.
SELECT version FROM order_stream WHERE order_id = :order_id FOR NO KEY UPDATE;
```

Here `:order_id` is a bound parameter placeholder. The JDBC code uses `?`. The lock is a deliberate cost: concurrent commands for one popular order wait. Keep remote calls out of this transaction. Otherwise a slow dependency holds the head lock, other requests occupy database connections while waiting, and unrelated orders can suffer when the connection pool fills.

### Do Not Treat an Allocated Number as a Commit Position

A **cursor** is a saved position from which a scan resumes. A tempting replacement for the work table is a global number on each event and a cursor that stores the largest number seen. PostgreSQL identity values are allocated before commit, so they do not tell you which transaction committed first.

```mermaid
sequenceDiagram
    participant A as Writer A
    participant B as Writer B
    participant P as Postgres
    participant R as Poller
    A->>P: Insert event 1
    B->>P: Insert event 2
    B->>P: Commit event 2
    R->>P: Scan above cursor 0
    P-->>R: Return event 2 only
    R->>R: Save cursor 2
    A->>P: Commit event 1
    R->>P: Scan above cursor 2
    P-->>R: Return no rows
```
1. **Writer A** inserts event 1 in **Postgres** but leaves the transaction open.
2. **Writer B** inserts event 2 in **Postgres** in a separate transaction.
3. **Writer B** commits event 2 in **Postgres** before Writer A commits.
4. **Poller** asks **Postgres** for events above cursor 0.
5. **Postgres** returns event 2 only because event 1 is not yet committed.
6. **Poller** saves cursor 2 as if it had seen all earlier events.
7. **Writer A** commits event 1 in **Postgres**, making it visible.
8. **Poller** scans **Postgres** above cursor 2.
9. **Postgres** skips event 1 because the query excludes it, not because the event was rolled back.

This is the unsafe scan for an alternative schema with an identity column named `event_no`:

```sql
-- Wrong: advancing to the largest visible ID can skip a late commit.
SELECT event_no
FROM numbered_order_event
WHERE event_no > :cursor
ORDER BY event_no;
```

In the working design, the writer updates `order_projection_work` in the append transaction. The worker claims an actual pending row and reads a version range for that order. There is no global cursor to jump past a late commit. Equally important, the worker does not delete the work in one transaction and save the summary in another: a crash between those commits would leave the read model stale with nothing left to claim.

### Budget for Lag and Rebuilds

When the worker falls behind, expect more pending work, a bigger gap between accepted and projected versions, and more minimum-version reads returning `202`. Track backlog, target-to-checkpoint distance, projection failures, and write lock wait. `queued_at` is useful for queue scheduling, but partial work resets it, so it does not measure end-to-end event age.

Adding workers can help across many orders. It cannot make two workers update the same order summary at once. A bad event can fail every attempt for an order. Rollback leaves its `queued_at` unchanged, so if it is the oldest available row, successive polls can keep selecting it. Alert on repeated failures and expose the affected order for repair; do not mark the event processed just to bring the queue length down.

A **rebuild** discards a derived view and regenerates it from authoritative history. For a small service, start with a maintenance-window rebuild. Stop writers and workers, and take summary reads out of service before running this as an operator. Do not truncate the event table.

```sql
BEGIN;
TRUNCATE order_summary, order_projection_work;
INSERT INTO order_projection_work (order_id, target_version)
SELECT order_id, version FROM order_stream WHERE version > 0;
COMMIT;
```

Resume the workers while keeping writers paused. Expect no rows from the check below when the rebuild is complete. Then reopen reads and writes. For a large history, measure rebuild time before committing to this operational model; an online rebuild needs a separate view and a cutover protocol rather than truncating the live view.

```sql
SELECT stream.order_id, stream.version AS expected, summary.version AS projected
FROM order_stream AS stream
LEFT JOIN order_summary AS summary USING (order_id)
WHERE stream.version > 0
  AND summary.version IS DISTINCT FROM stream.version;
```

**Key points**
- Check the expected version while holding the same lock that protects the append.
- A sequence value is assigned independently of commit and is not a safe commit cursor.
- Monitor lag and lock wait separately; the write path can succeed while the read path falls behind.
- Rehearse rebuilding from history before you depend on it in production.

## What CQRS and Event Sourcing Is NOT

These patterns describe how you accept changes, store facts, and answer queries. They do not tell you how many databases to deploy, how to deliver events to other services, or how to undo a real-world action.

```mermaid
flowchart LR
    D["Order design"] --> M["Model boundaries"]
    D --> B["Message delivery"]
    D --> R["Business reversal"]
```
1. **Order design** uses **Model boundaries** to separate write decisions from read shapes. That does not require separate infrastructure.
2. **Order design** treats **Message delivery** as a separate decision. Writing a fact is not the same as delivering it to another service.
3. **Order design** treats **Business reversal** as a new decision. Rebuilding a view does not reverse an accepted action.

### Not a Requirement to Deploy Two Databases

The order service uses one database and two models. That buys a separate read shape without remote delivery or a second database to run. It does not isolate the write path from the worker's database load. Use separate infrastructure when you can name the isolation or access requirement and are ready to manage another failure boundary.

### Not a Message Broker or an Outbox

An event store answers, “What changes did this service accept?” A broker delivers messages to subscribers. An outbox records messages to publish reliably alongside a local transaction. This example's work table tells a local worker to rebuild part of a view; it does not promise any delivery to another service. An internal event schema and an external API contract can evolve at different rates. Do not publish every stored field just because you happen to have it.

### Not an Audit Copy or an Undo Button

If the latest row is authoritative and history is written only for review, you have an audit trail, not event sourcing. In this design, you can discard the summary and recover it from events, but you must still back up the event store. Preserve the meaning of old events when code changes. If a cancellation needs reversal, accept a new command under explicit business rules; do not delete version 2 and assume the rest of the system forgets it.

**Key points**
- Separate models do not require separate databases.
- Storing an event and delivering a message are different commitments.
- Replay reconstructs local state; it neither substitutes for a backup nor undoes actions.

## Putting It All Together

The customer and support paths meet at one number: the accepted version. Carry it from a successful command to any read that must reflect the decision. If the summary is behind, show that the command succeeded and the display is catching up. Do not send a second cancellation just because the badge still says `PLACED`.

```mermaid
flowchart LR
    C["Cancel at version 1"] --> A["Ack version 2"]
    A --> G["Read at least version 2"]
    G -->|Not yet| P["202 retry later"]
    P --> G
    G -->|Ready| S["200 cancelled summary"]
```
1. **Cancel at version 1** yields **Ack version 2** once the cancellation is committed.
2. **Ack version 2** gives the client the value to use in **Read at least version 2**.
3. If that read is **Not yet** ready, **202 retry later** tells the client not to treat an older summary as current.
4. After waiting, the client repeats **Read at least version 2**, within its own deadline.
5. When the read is **Ready**, **200 cancelled summary** returns the status and total from the projection.

With the app running and an empty database, run the following. Placement should acknowledge version 1. Both identical cancellation calls should acknowledge version 2. The final read should return either `202` while projection is pending or `200` with `CANCELLED`, `2500` cents, and version 2.

```bash
base=http://localhost:8080/orders/11111111-1111-4111-8111-111111111111

curl -i "$base/place" -H 'Content-Type: application/json' \
  -d '{"commandId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","expectedVersion":0,"totalCents":2500}'

cancel='{"commandId":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","expectedVersion":1}'
curl -i "$base/cancel" -H 'Content-Type: application/json' -d "$cancel"
curl -i "$base/cancel" -H 'Content-Type: application/json' -d "$cancel"

curl -i "$base?minVersion=2"
```

Now repeat the cancellation with a different command ID and the same expected version. It should return `409 Conflict`: it is a new command based on an old view of the order. Query the event table to confirm there are still exactly two rows for this order. That check distinguishes an API that returns a plausible response from one that also preserves the right history.

Start with one aggregate, one projection, and an explicit lag contract if you adopt this design. If the business cannot identify a decision worth reconstructing, keep ordinary state storage. If it can, make the replay rules, the write concurrency check, and the rebuild procedure part of the design before adding more projections.

**Key points**
- Carry the accepted version into reads that must reflect a command.
- Exercise both a lost-response retry and a new command with a stale version.
- Adopt event sourcing for a history you need to reconstruct, not just for a read shape you want to optimize.
