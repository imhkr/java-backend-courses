# Layered, Hexagonal and Clean Architecture

A warehouse service lets customers reserve stock. The first version works: a Spring controller reads a row from PostgreSQL, checks the available quantity, subtracts the requested units, and writes the row back. The whole feature fits on one screen.

Then two requests arrive for the last three units. Each reads three, each approves two, and each writes back one. The database ends up with a plausible number, but the service has promised four units it cannot ship. Meanwhile, a new warehouse import needs to make the same decision without calling the HTTP endpoint.

The team first moves the code into a conventional web, service, and persistence stack. The import can now call the service directly. That helps, but the service still decides how to read database rows, and its tests still need to account for database behavior just to check a rule like “never reserve more than is available.”

In the next version, the stock rule runs in plain Java. HTTP and the import call the same operation. PostgreSQL still decides whether a proposed update can safely commit, but replacing the storage code would not change what counts as a valid reservation. The question is no longer “Which package should this class go in?” It is “Who owns this decision, and what must that code know to make it?”

**An architecture boundary separates responsibilities and specifies which code may depend on which other code.**

## Three Ways to Draw the Boundary

A **layer** groups code with a shared responsibility. In a familiar three-layer design, the web layer translates HTTP, the service layer coordinates operations, and the persistence layer reads and writes data. A conventional top-down design lets the service import the persistence layer. That is a reasonable trade when a feature mostly reads and edits records and its rules are easy to see. The layers keep HTTP out of storage code without requiring a separate interface for every call.

**Hexagonal architecture**, also called ports and adapters, distinguishes the application from the ways the outside world talks to it. A **port** is a contract at that boundary; an **adapter** translates between that contract and an outside technology. An inbound port offers an operation such as reserving stock. An outbound port states something that operation needs, such as “save this update only if nobody has changed the stock since I read it.” The application owns both contracts. An HTTP adapter calls the first; a PostgreSQL adapter implements the second.

**Clean Architecture** adds a distinction inside the application. The **domain** holds business rules that make sense independently of a particular operation. A **use case** coordinates one operation from start to finish. Stock can never go negative is a domain rule; load stock, reserve units, and try to save the result is a use case. Clean Architecture's dependency rule says that source-code dependencies point inward, toward those rules. A source-code dependency is what the compiler needs to resolve a referenced type; it is not the direction a call happens to travel at runtime.

```mermaid
flowchart LR
    HTTP["HTTP adapter"] --> INPUT["ReserveStock port"]
    IMPORT["Warehouse import"] --> INPUT
    USE["ReserveStockService"] --> INPUT
    USE --> DOMAIN["Stock rule"]
    USE --> STORE["StockStore port"]
    POSTGRES["PostgreSQL adapter"] --> STORE
```
1. The **HTTP adapter** calls the **ReserveStock port** rather than reaching into storage.
2. The **Warehouse import** can call the same **ReserveStock port** without making an HTTP request. It is a second possible caller, not a component you need to build for the example.
3. **ReserveStockService** implements the **ReserveStock port**. This arrow is a source dependency: the service knows the contract it implements.
4. **ReserveStockService** invokes the **Stock rule** to decide whether the requested quantity is allowed.
5. **ReserveStockService** uses the **StockStore port** to read and conditionally update stock without naming a database technology.
6. The **PostgreSQL adapter** implements the **StockStore port**. The service will call this adapter at runtime, even though the service never references the adapter's type; the source dependency points from the adapter to the port.

These are not three mutually exclusive templates. The design you will build is layered inside: the use case depends on the domain. It is hexagonal at its edges: outside code uses or implements ports. It follows the Clean Architecture dependency rule: the application does not import the outside code. The important change from the conventional stack is who owns the storage contract. Asking storage to implement an application-owned interface is **dependency inversion**.

That change costs something. Someone must name the contract, write the adapter, and test that the implementation honors it. If you cannot name a meaningful guarantee beyond `save` or `findAll`, a separate abstraction may buy little. Here the guarantee is specific: a reservation based on stale stock must not overwrite a newer reservation.

**Key points**
- Layers group responsibilities; ports define how code crosses the application boundary.
- The use case coordinates the operation; the domain decides what is allowed.
- Runtime calls can go outward while source dependencies still point inward.

## Build the Reservation Boundary

The examples below use a Spring Boot web application with the web MVC and JDBC starters and the PostgreSQL JDBC driver. Put each public Java type in its own file. The `stock` package is the application core; `stockhttp` and `stockjdbc` are the outside adapters. Start with the smallest useful rule: a request must ask for a positive quantity, and a reservation cannot make available stock negative.

```mermaid
flowchart TD
    CMD["Reserve command"] --> LOAD["Load stock"]
    LOAD -->|Missing| ABSENT["NOT_FOUND"]
    LOAD -->|Present| RULE["Check available units"]
    RULE -->|Too few| SHORT["INSUFFICIENT_STOCK"]
    RULE -->|Enough| SAVE["Save if version matches"]
    SAVE -->|One row updated| OK["RESERVED (pending commit)"]
    SAVE -->|No row updated| STALE["CONFLICT"]
```
1. A **Reserve command** carries a stock identifier and a positive quantity. Invalid commands are rejected before the flow shown here.
2. **Load stock** retrieves the available units and the version, a number that advances with each successful update.
3. If the row is **Missing**, the service returns **NOT_FOUND**; there is nothing to reserve.
4. If the row is **Present**, **Check available units** applies the business rule to that snapshot.
5. If there are **Too few** units, **INSUFFICIENT_STOCK** reports a business refusal without attempting a write.
6. If there are **Enough** units, **Save if version matches** attempts the write using the version just read.
7. **One row updated** means the service returns **RESERVED** to the wrapper. On the standalone HTTP path, the wrapper returns that result to the controller only after commit succeeds.
8. **No row updated** means the snapshot no longer identifies an updatable row, so the service reports **CONFLICT** rather than claiming a reservation.

### Keep the rule in plain Java

`Stock` is an immutable snapshot: reserving units produces another value rather than mutating the original. The version is not a stock rule. It is carried with the snapshot so the use case can ask the store whether the proposed change still applies.

```java
package com.example.stock;

import java.util.Objects;
import java.util.Optional;
import java.util.UUID;

public record Stock(UUID id, int available, long version) {
    public Stock {
        Objects.requireNonNull(id);
        if (available < 0 || version < 0) {
            throw new IllegalArgumentException("Invalid stock snapshot");
        }
    }

    public Optional<Stock> afterReservation(int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("Quantity must be positive");
        }
        if (quantity > available) {
            return Optional.empty();
        }
        return Optional.of(new Stock(id, available - quantity, version));
    }
}
```

### Name the contracts from the application's point of view

The inbound port takes a **command**, an input value that describes a requested change. The four results are outcomes the caller can act on. They are not HTTP status codes; an import can handle a conflict without knowing what `409` means.

```java
package com.example.stock;

import java.util.Objects;
import java.util.UUID;

public interface ReserveStock {
    Result reserve(Command command);

    record Command(UUID stockId, int quantity) {
        public Command {
            Objects.requireNonNull(stockId);
            if (quantity <= 0) {
                throw new IllegalArgumentException("Quantity must be positive");
            }
        }
    }

    enum Result {
        RESERVED, NOT_FOUND, INSUFFICIENT_STOCK, CONFLICT
    }
}
```

The outbound port accepts a replacement snapshot with the version the service read. A successful implementation saves the new quantity and advances that version as one indivisible operation.

```java
package com.example.stock;

import java.util.Optional;
import java.util.UUID;

public interface StockStore {
    Optional<Stock> find(UUID id);

    // Replace the quantity and advance the version only if it still matches.
    boolean saveIfUnchanged(Stock replacement);
}
```

The use case reads in the order you would describe it to someone on call. It distinguishes “the rule said no” from “the proposed update lost a race.” Collapsing those outcomes makes it harder for a caller to decide whether to change the request or try again.

```java
package com.example.stock;

public final class ReserveStockService implements ReserveStock {
    private final StockStore store;

    public ReserveStockService(StockStore store) {
        this.store = store;
    }

    @Override
    public Result reserve(Command command) {
        var current = store.find(command.stockId());
        if (current.isEmpty()) {
            return Result.NOT_FOUND;
        }

        var replacement = current.orElseThrow().afterReservation(command.quantity());
        if (replacement.isEmpty()) {
            return Result.INSUFFICIENT_STOCK;
        }

        return store.saveIfUnchanged(replacement.orElseThrow())
                ? Result.RESERVED
                : Result.CONFLICT;
    }
}
```

### Translate HTTP at the edge

The endpoint turns request input into a command and turns the result into an HTTP status. A malformed UUID or unreadable request body is rejected by Spring MVC before the method runs. The method rejects a missing, zero, or negative quantity before constructing the command; the command also validates itself so callers outside HTTP cannot bypass its invariant.

```java
package com.example.stockhttp;

import com.example.stock.ReserveStock;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public final class ReservationController {
    private final ReserveStock reservations;

    public ReservationController(ReserveStock reservations) {
        this.reservations = reservations;
    }

    @PostMapping("/stock/{id}/reservations")
    public ResponseEntity<Void> reserve(
            @PathVariable("id") UUID id, @RequestBody ReservationBody body) {
        Integer quantity = body.quantity();
        if (quantity == null || quantity <= 0) {
            return ResponseEntity.badRequest().build();
        }

        HttpStatus status = switch (
                reservations.reserve(new ReserveStock.Command(id, quantity))) {
            case RESERVED -> HttpStatus.NO_CONTENT;
            case NOT_FOUND -> HttpStatus.NOT_FOUND;
            case INSUFFICIENT_STOCK, CONFLICT -> HttpStatus.CONFLICT;
        };
        return ResponseEntity.status(status).build();
    }

    public record ReservationBody(Integer quantity) {}
}
```

This endpoint records only the decrement: it does not create a separately addressable reservation. Both conflict outcomes map to `409` in the minimal HTTP contract shown here. If callers need to decide whether to retry, return distinct machine-readable reasons rather than asking them to infer the difference from the status alone.

**Key points**
- The core compiles without Spring MVC, Spring JDBC, or the PostgreSQL driver.
- The storage port promises conditional replacement, not generic persistence.
- Request validation and HTTP response mapping belong at the HTTP edge.

## Under the Hood

A **transaction** groups database work so that it commits or rolls back as a unit. In this example the transaction wraps the use case, not the controller. Start with the storage adapter, which implements the conditional write using one SQL statement.

```java
package com.example.stockjdbc;

import com.example.stock.Stock;
import com.example.stock.StockStore;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;

public final class JdbcStockStore implements StockStore {
    private final JdbcTemplate jdbc;

    public JdbcStockStore(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public Optional<Stock> find(UUID id) {
        return jdbc.query("""
                select id, available, version
                from stock
                where id = ?
                """, (row, index) -> new Stock(
                        row.getObject("id", UUID.class),
                        row.getInt("available"),
                        row.getLong("version")), id)
                .stream()
                .findFirst();
    }

    @Override
    public boolean saveIfUnchanged(Stock replacement) {
        // The version check and the write must be in the same statement.
        return jdbc.update("""
                update stock
                set available = ?, version = version + 1
                where id = ? and version = ?
                """, replacement.available(), replacement.id(), replacement.version()) == 1;
    }
}
```

The **composition root** is the outside code that selects implementations and wires them together. Here it also places the transaction around the use case. `TransactionTemplate` is Spring's programmatic transaction API: you give it a callback, and it manages transaction completion around that callback. The core remains plain Java, and no transactional method proxy is needed for this design.

```java
package com.example;

import com.example.stock.ReserveStock;
import com.example.stock.ReserveStockService;
import com.example.stock.StockStore;
import com.example.stockjdbc.JdbcStockStore;
import javax.sql.DataSource;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@SpringBootApplication
public class StockApplication {
    public static void main(String[] args) {
        SpringApplication.run(StockApplication.class, args);
    }

    @Bean
    public StockStore stockStore(JdbcTemplate jdbc) {
        return new JdbcStockStore(jdbc);
    }

    @Bean
    public ReserveStock reserveStock(StockStore store, DataSource dataSource) {
        var service = new ReserveStockService(store);
        var transactions = new TransactionTemplate(new JdbcTransactionManager(dataSource));
        return command -> transactions.execute(status -> service.reserve(command));
    }
}
```

`DataSource` is part of Java SE's JDBC API, so its package is `javax.sql`, not `jakarta.sql`. It supplies database connections. Here the auto-configured `JdbcTemplate` and the transaction manager must refer to the same `DataSource`. In an application with several data sources or callers that already open transactions, select and share the transaction manager deliberately rather than assuming separate configuration will compose.

### What Spring builds at startup

For this servlet application, Spring Boot creates an application context backed by a `DefaultListableBeanFactory`. The factory exists before refresh starts. During refresh, configuration processing discovers the controller's component definition and reads the definitions for the `@Bean` methods. A **bean definition** describes how to create a managed object; it is not the object itself.

When the factory creates the singleton objects, it resolves their dependencies by type. The `stockStore` factory method takes the configured `JdbcTemplate`. The `reserveStock` factory method builds a plain service and a transaction template, then returns a lambda implementing `ReserveStock`. The factory injects that lambda into the controller. The singleton for `ReserveStock` is the wrapper, not the plain service inside it, so the controller cannot accidentally select the unwrapped service by type.

Spring MVC's `RequestMappingHandlerMapping` registers the route from `@PostMapping`. With embedded Tomcat, Boot creates the web server during refresh, but the port opens when `WebServerStartStopLifecycle` starts, after the singleton creation phase. A request arriving on that port is not responsible for building the service graph.

### What happens on one request

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant API as Controller
    participant TX as Transaction
    participant CORE as Use case
    participant DB as PostgreSQL
    MVC->>API: Invoke mapped handler
    API->>TX: Reserve command
    TX->>TX: Get connection, turn off auto-commit, bind to thread
    TX->>CORE: Run callback
    CORE->>JdbcStockStore: Call find through StockStore
    JdbcStockStore->>DB: SELECT via JDBC (the driver sends BEGIN first)
    DB-->>JdbcStockStore: Query result row
    JdbcStockStore-->>CORE: Mapped Stock snapshot
    CORE->>CORE: Check stock rule
    CORE->>JdbcStockStore: Call saveIfUnchanged through StockStore
    JdbcStockStore->>DB: Conditional UPDATE via JDBC
    DB-->>JdbcStockStore: Updated row count
    JdbcStockStore-->>CORE: Whether one row was updated
    CORE-->>TX: Reservation result
    TX->>DB: Commit transaction
    TX-->>API: Return committed result
    API-->>MVC: HTTP response status
```
1. **MVC** dispatches to the **Controller**. `DispatcherServlet` works with `RequestMappingHandlerMapping` to find the handler and `RequestMappingHandlerAdapter` to invoke it after binding the path and reading the body.
2. The **Controller** validates the quantity, constructs the command, and calls its injected `ReserveStock`. The lambda takes the call into **Transaction**.
3. **Transaction**, through `TransactionTemplate` and `JdbcTransactionManager`, obtains a JDBC connection from the pool and turns off auto-commit. No message reaches **PostgreSQL** yet; the driver sends BEGIN ahead of the first statement. Spring binds the connection to the current thread so later JDBC calls can reuse it.
4. **Transaction** runs the callback on that same thread. The callback invokes the **Use case**.
5. The **Use case** calls `StockStore.find`. `JdbcStockStore` uses `JdbcTemplate`, which obtains the thread-bound connection through `DataSourceUtils` and sends the parameterized query to **PostgreSQL**.
6. **PostgreSQL** returns the row. `JdbcTemplate` calls the adapter's row-mapping function to construct a `Stock` snapshot; the adapter returns it to the **Use case**.
7. The **Use case** checks the stock rule by invoking `afterReservation`. On the path shown, the rule produces a replacement snapshot. A missing row or insufficient quantity takes the earlier return path and skips the update.
8. The **Use case** passes that snapshot to the adapter, which sends the conditional update to **PostgreSQL** on the same connection.
9. **PostgreSQL** returns an updated row count. The adapter turns one into `true` and zero into `false`, so the **Use case** need not interpret SQL results.
10. The **Use case** returns its application result to **Transaction**. At this point `RESERVED` is still only a proposed result.
11. **Transaction** commits with **PostgreSQL**, then cleans up the thread-bound resource and releases the connection. If the callback throws an unchecked exception or an error, the template takes the rollback path instead. If commit fails, the normal success path does not run.
12. After a successful commit, **Transaction** returns the result to the **Controller**. This trace assumes the HTTP call starts a new transaction; if the wrapper joins an existing one, the outer caller controls final commit.
13. The **Controller** returns its response status to **MVC**, which writes the HTTP response. The database commit therefore precedes the `204` on this HTTP path.

Each request has its own command, snapshots, and transaction state. Concurrent requests share the singleton controller and use case, but those objects hold no per-request mutable fields. This is blocking JDBC: a request waiting on a database lock still occupies its execution thread and, once acquired, its connection. Submitting the update to another thread would not carry along Spring's thread-bound JDBC connection.

### See It Yourself

In local `application.yml`, turn on transaction-manager and JDBC logging. Set a breakpoint in `ReserveStockService.reserve` and a second one in `JdbcStockStore.saveIfUnchanged`. Step out of the adapter and then out of the use case: the commit belongs to the wrapper, not either of those classes.

```yaml
logging:
  level:
    org.springframework.jdbc.support.JdbcTransactionManager: DEBUG
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

**Key points**
- Spring builds the singleton object graph and registers the route before the port opens.
- The transaction template wraps the use case explicitly and the JDBC calls reuse its thread-bound connection.
- A use case return value is not proof of commit; the wrapper must complete first.

## The Races Your Packages Cannot Prevent

A database transaction alone does not fix a read followed by a stale overwrite. Under PostgreSQL's `READ COMMITTED` isolation level, separate statements can observe different committed states. Two requests can both read the same stock and pass the Java rule before either writes. This statement is the wrong way to persist their proposed values:

```sql
-- Wrong: a stale snapshot can overwrite a newer quantity.
UPDATE stock
SET available = 1
WHERE id = 'ca6c52d3-f018-4d75-a905-0ab26259978a';
```

This is a **lost update**: a later write overwrites the effect of an earlier one without taking it into account. A constraint such as `CHECK (available >= 0)` cannot catch this example because `1` is not negative. The version predicate in the adapter fixes the race by making PostgreSQL verify the original assumption as part of the write. This is **optimistic concurrency control**: you do the work on a snapshot and detect interference when you try to save instead of locking the row before deciding.

```mermaid
sequenceDiagram
    participant FIRST as Request A
    participant DB as PostgreSQL
    participant NEXT as Request B
    FIRST->>DB: Read 3 units at version 7
    NEXT->>DB: Read 3 units at version 7
    FIRST->>DB: Write 1 if version is 7
    NEXT->>DB: Write 1 if version is 7
    FIRST->>DB: Commit version 8
    DB-->>NEXT: No row updated
    NEXT->>NEXT: Return conflict after commit
```
1. **Request A** reads three units at version seven from **PostgreSQL** and decides it can reserve two.
2. **Request B** reads the same quantity and version from **PostgreSQL** and independently makes the same decision.
3. **Request A** sends the conditional update. **PostgreSQL** locks the row for that update and produces version eight in A's transaction.
4. **Request B** sends its update before A commits. **PostgreSQL** makes B wait for the transaction modifying the row.
5. **Request A** commits version eight. The row is now visible with one available unit and the lock no longer blocks B.
6. Under `READ COMMITTED`, **PostgreSQL** rechecks B's version predicate against the updated row. Version eight is not seven, so B updates no row.
7. **Request B** treats the zero-row update as a conflict and commits without decrementing anything. Only A can report success.

Every writer of the stock quantity must participate in the version protocol. A batch adjustment or manual correction that changes `available` without advancing `version` defeats the check. A database constraint is still useful as a second line of defense against invalid values:

```sql
CREATE TABLE stock (
    id uuid PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0),
    version bigint NOT NULL CHECK (version >= 0)
);

INSERT INTO stock (id, available, version)
VALUES ('ca6c52d3-f018-4d75-a905-0ab26259978a', 3, 7);
```

The design is optimistic, not wait-free. A popular stock item can make requests queue on the same row, hold pool connections, and then lose the race anyway. A **connection pool** limits and reuses database connections; if enough requests are stuck waiting, unrelated requests may have to wait for a connection too. Watch lock waits, connection acquisition time, and the rate of application conflicts together. A low Java execution time does not rule out a database bottleneck.

For a simple numerical rule on a hot row, it may be cheaper to let a single SQL statement check and decrement the quantity. For this table, one alternative write is:

```sql
-- Alternative: PostgreSQL checks and subtracts the units in one write.
UPDATE stock
SET available = available - 2, version = version + 1
WHERE id = 'ca6c52d3-f018-4d75-a905-0ab26259978a'
  AND available >= 2;
```

That alternative removes the initial read from the reservation path. It does not remove contention on a hot row, and a zero-row result no longer distinguishes missing stock from insufficient stock. Pick that design when the simpler operation and contract fit; do not swap it in as an implementation of `saveIfUnchanged`, which promises different behavior.

Finally, distinguish a **known conflict** from an **unknown outcome**. If a caller receives the conflict result, it knows this attempt did not decrement the stock. If it times out after the database commits but before receiving the response, it does not know. Optimistic concurrency will not stop a fresh request from decrementing again. If clients must retry safely, accept an **idempotency key**, a caller-supplied identifier for one logical attempt, and atomically record the key and outcome with the decrement. This sample does not provide that guarantee.

**Key points**
- A transaction does not make an unconditional read-modify-write safe.
- Every stock writer must honor the version protocol; a nonnegative check is not a substitute.
- A conflict, a lock wait, and a timeout after commit are different failure modes.

## What Layered, Hexagonal and Clean Architecture Are NOT

```mermaid
flowchart TD
    ASK["Review an architecture change"] --> DIR["Check import direction"]
    ASK --> JOB["Check each abstraction's job"]
    ASK --> COST["Check the cost of change"]
```
1. Start by asking what should get easier when you **Review an architecture change**. The arrows are three complementary checks, not alternative routes through a request.
2. **Check import direction**: outside code may import the application's contracts, but the application must not name a concrete outside adapter.
3. **Check each abstraction's job**: a port should describe a real boundary and a meaningful guarantee, not duplicate a class for its own sake.
4. **Check the cost of change**: use as much structure as the rules and likely changes justify, and no more.

### Not a package naming convention

Moving a direct database dependency underneath a folder called `core` does not invert it. Here is a compilable example of the wrong dependency. The import forces application code to compile with the PostgreSQL-facing adapter, and the write can be called without going through the reservation rule or transaction wrapper.

```java
package com.example.stock;

import com.example.stockjdbc.JdbcStockStore; // Wrong: the core names an outer adapter.

public final class AdapterCoupledStockWriter {
    private final JdbcStockStore store;

    public AdapterCoupledStockWriter(JdbcStockStore store) {
        this.store = store;
    }

    public boolean write(Stock replacement) {
        return store.saveIfUnchanged(replacement);
    }
}
```

The right dependency appears in `ReserveStockService`: it takes `StockStore`, and the outside composition root chooses `JdbcStockStore`. Package names make the design legible, but a single build module does not enforce that direction. If the rule matters across a growing codebase, enforce it with module dependencies or an automated dependency check. Review the public entry points too; an interface alone cannot stop an operation from bypassing the use case.

### Not an interface for every class

`Stock` needs no interface. There is one rule for how a quantity changes, and constructing a snapshot in a test is cheaper than mocking a collaborator. `StockStore` earns an interface because the use case needs a guarantee from outside the application. `ReserveStock` earns one because it gives callers a stable operation and lets the composition root wrap that operation without changing its callers. If all an interface does is mirror an internal helper's methods, keep the helper concrete.

### Not a deployment or a promise of future portability

All the example code can run in one JVM and talk to one PostgreSQL database. These boundaries control references in the code; they do not call for a service per adapter. Moving the store over a network would add partial failures and would not preserve the local JDBC transaction. Another database is a reasonable replacement only if its adapter can meet the same conditional-write contract. For a screen that edits reference data with no meaningful business decision, a direct layered service may be easier to maintain than this design.

**Key points**
- Validate dependency direction with imports or build rules, not folder names.
- Add an interface where it protects a real contract.
- A code boundary does not imply a network boundary or interchangeable infrastructure.

## Putting It All Together

Use the rule, the use case, and the adapter as separate places to prove different claims. A plain Java test can prove that reserving more than is available fails and that a valid reservation produces a new snapshot. A use case test with a **fake**, a small working implementation of `StockStore` for tests, can prove that the service maps a rejected conditional write to `CONFLICT`. It cannot prove PostgreSQL's behavior when two sessions contend for the same row.

```mermaid
flowchart LR
    RULE["Rule test"] --> USE["Use case test"]
    USE --> DB["PostgreSQL adapter test"]
    DB --> HTTP["HTTP smoke test"]
```
1. The **Rule test** starts with a `Stock` value and proves that the business decision needs no framework or storage.
2. The **Use case test** adds a fake store and proves how the service handles the store's promised outcomes. This is the next boundary to test, not a dependency on the first test.
3. The **PostgreSQL adapter test** uses two independent `READ COMMITTED` transactions. Arrange for both to read version seven before either attempts the update. Assert that one update returns `true` and commits, the other returns `false` rather than throwing, and a fresh read shows one unit at version eight.
4. The **HTTP smoke test** exercises one complete request to check route binding, wiring, status mapping, and the committed database effect. It complements the deterministic concurrency test rather than replacing it.

After creating the table and seed row in the database the app uses, send this request to a local instance. With the seed state shown, the expected status is `204`. The query should then show one available unit at version eight. A second identical request against that state should get `409` because there are too few units; it does not reproduce the stale-write race.

```bash
curl -i -X POST \
  http://localhost:8080/stock/ca6c52d3-f018-4d75-a905-0ab26259978a/reservations \
  -H 'Content-Type: application/json' \
  -d '{"quantity":2}'
```

```sql
SELECT available, version
FROM stock
WHERE id = 'ca6c52d3-f018-4d75-a905-0ab26259978a';
```

Start with layers when their responsibilities are all the separation you need. Put a port where the application needs to own a contract, as it does for the conditional stock update. Separate the domain rule from the use case when they have different reasons to change. The useful result is not a particular diagram: it is that you can change the HTTP response, test the quantity rule, and verify the database race without treating them as one problem.

**Key points**
- Prove business rules in plain Java and storage guarantees against the real database.
- Make the concurrency test control the order of reads and writes.
- Choose boundaries based on what must change independently and what must remain true.
