# Monolith vs Microservices

At 11:58 a.m., a customer clicks **Place order** for two units of `MUG-BLUE`. The order application saves the order and subtracts two units from stock. Both changes go to the same PostgreSQL database. If either change fails, the database can undo both. The team can test and ship that whole checkout path together.

At noon, a stock import consumes most of the application's database connections. Checkout slows down even though the order code hasn't changed. Later that afternoon, the warehouse team fixes the import, but shipping the fix means replacing the same running application that takes orders.

The team considers moving inventory into a separate application. Now it could release warehouse changes without replacing checkout. It could also add inventory instances without adding order instances. Neither benefit is automatic: the two applications could still compete for the same database resources.

The first test of the split reveals a new problem. Inventory saves a reservation, but checkout never gets the reply. The customer sees an error, and the stock remains reserved. The team used to ask, “Did the transaction commit?” Now it also has to ask, “What did the other application do, and how can we find out?”

**A monolith is an application whose parts ship together as one deployable unit, while a microservice is an independently deployable application that owns a business capability and exposes an interface other applications can use.**

## The Boundary That Changes

A deployable unit is what you version, roll out, and replace together. If order and inventory code are packaged into one Spring Boot application and you replace that application to update either feature, you have a monolith. Running three copies of it for availability or capacity does not change that. Each copy, called a *replica*, still contains both features.

A *modular monolith* keeps that single deployment but gives each part a defined responsibility and interface. For example, order code asks an inventory module to reserve stock rather than updating the stock table itself. This is a boundary you can put in place before you know whether independent deployments would help. The code example in this lesson keeps the SQL together to make the transaction visible; it is not a prescription for how to organize a growing monolith.

A business capability is something the business needs to accomplish, such as taking orders or managing stock. When inventory becomes a service, it decides whether stock can be reserved. Orders submits a request through an agreed interface, called a *contract*. Orders no longer treats inventory's tables as its own. Otherwise, a warehouse schema change can still force a coordinated checkout release despite the two processes.

```mermaid
flowchart LR
    Client["Checkout client"] --> Store["Store application"]
    Store --> Shared["Store database"]
    Client --> Orders["Orders service"]
    Orders --> Inventory["Inventory service"]
    Orders --> OrdersDb["Orders database"]
    Inventory --> StockDb["Inventory database"]
```

1. The **Checkout client** sends a purchase request to the **Store application** in the monolith design. That one application contains both order and inventory code.
2. The **Store application** writes stock and order changes to the **Store database**, where a single transaction can commit or undo both.
3. In the split design, the **Checkout client** instead sends the purchase request to the **Orders service**. These are alternative designs, not two destinations for one request.
4. The **Orders service** calls the **Inventory service** because only inventory can decide whether the requested units are available.
5. The **Orders service** writes its order state to the **Orders database**.
6. The **Inventory service** writes its reservation state to the **Inventory database**. The two databases represent separate ownership and transaction boundaries; they do not have to run on separate machines. The arrows show who talks to whom, not the order of commits.

The monolith's drawbacks are real. You release unrelated features together, usually scale the entire application instead of just the busy feature, and can slow checkout by exhausting a shared connection pool, the application's collection of reusable database connections. As the codebase grows, unclear ownership can also make ordinary changes risky. Splitting the deployment helps with some of these problems; it does not fix tangled responsibilities by itself.

Choose the monolith when one team owns checkout and inventory, the stock rules are still changing, and releasing or scaling the whole application works. It gives you fewer deployables to operate, ordinary Java calls between modules, and a local transaction for rules that genuinely need to change together. Revisit the decision when you can name a recurring cost that a split would remove, such as weekly warehouse changes blocked by checkout's release schedule.

**Key points**
- Count what ships together, not how many replicas are running.
- Separate code responsibilities before paying for separate deployments.
- Independent releases and scaling are benefits only if the workloads and contracts permit them.

## One Checkout, Two Designs

A *transaction* groups database changes so they can succeed or fail together. In the monolith, use one transaction for the stock decrement and the order insert. In the split design, inventory commits its own reservation, and orders records its own result. The same customer action now crosses two transaction boundaries.

```mermaid
flowchart TD
    Submit["Place order"] --> Take["Try to reserve two mugs"]
    Take -->|Not enough stock, one application| Decline["Decline the order"]
    Take -->|Not enough stock, two applications| Refused["Commit refusal in inventory"]
    Take -->|Stock available| HasStock["Stock decrement succeeds"]
    HasStock -->|One application| Together["Commit stock and order together"]
    HasStock -->|Two applications| Held["Commit reservation in inventory"]
    Held -->|204 received| Record["Record confirmation in orders"]
    Refused -->|409 received| Reject["Record rejection in orders"]
    Held -->|Reply is lost| Unknown["Order outcome needs checking"]
    Refused -->|Reply is lost| Unknown
```

1. **Place order** starts checkout for `MUG-BLUE`. Both designs reach **Try to reserve two mugs** before confirming the order.
2. If there are fewer than two units, the monolith can **Decline the order** immediately. In the split design, **Commit refusal in inventory** records that decision without taking stock, but orders has not received it yet.
3. If stock is available, **Stock decrement succeeds** means the database update affected a row. That is not yet the same as a commit.
4. With one application, **Commit stock and order together** makes both writes durable as part of the same transaction. Failure before commit can undo both.
5. With two applications, **Commit reservation in inventory** makes that change durable independently of the order write.
6. If orders receives `204`, it can **Record confirmation in orders**. If it receives `409`, it can **Record rejection in orders**. Either local write can fail independently of inventory's commit.
7. If either reply is lost, **Order outcome needs checking** means orders cannot distinguish acceptance from refusal based on the missing reply.

The examples use `JdbcClient`, Spring's interface for issuing SQL through JDBC, Java's database access API. Use `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver for database access. For the HTTP examples, use `spring-boot-starter-webmvc` in inventory and `spring-boot-starter-restclient` in orders. These are components of separate applications, not three implementations to register in one application.

The stock table below is used by the monolith and, in the split design, by inventory. `purchase_orders` belongs to the monolith or the orders service, depending on the design. Apply each `create table` only to the database that owns that table. In a fresh example database that contains `stock`, the last statement seeds 12 mugs.

```sql
create table stock (
    sku text primary key,
    available integer not null check (available >= 0)
);

create table purchase_orders (
    order_id uuid primary key,
    sku text not null,
    units integer not null check (units > 0),
    state text not null
);

insert into stock (sku, available) values ('MUG-BLUE', 12);
```

In the monolith, invoke `place` from another Spring bean, such as an HTTP controller. A Spring *bean* is an object managed by Spring. The call must go through the transaction-aware object Spring gives the caller. Both statements below use the same `DataSource`, the object that supplies database connections.

```java
package com.example.store;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StoreCheckout {
    private final JdbcClient jdbc;

    public StoreCheckout(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public UUID place(UUID orderId, String sku, int units) {
        if (units <= 0) {
            throw new IllegalArgumentException("Units must be positive");
        }

        int changed = jdbc.sql("""
                update stock
                set available = available - :units
                where sku = :sku and available >= :units
                """)
                .param("sku", sku)
                .param("units", units)
                .update(); // Check and decrement in the same statement.

        if (changed != 1) {
            throw new IllegalStateException("Insufficient stock for " + sku);
        }

        jdbc.sql("""
                insert into purchase_orders (order_id, sku, units, state)
                values (:orderId, :sku, :units, 'CONFIRMED')
                """)
                .param("orderId", orderId)
                .param("sku", sku)
                .param("units", units)
                .update();

        return orderId;
    }
}
```

With 12 mugs in stock, a successful checkout for two leaves 10 and creates one confirmed order. If the order ID already exists and the insert fails, the stock decrement rolls back. Combining the availability test and decrement in one SQL statement also avoids the race where two callers separately read the same available count and both decide they can buy the last units.

In the split, do not start by replacing a local method call with HTTP inside the same order transaction. The following is the wrong transaction shape, even if the HTTP call normally completes quickly. It uses the inventory interface defined next.

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutWithRemoteCallInTransaction {
    private final JdbcClient jdbc;
    private final InventoryHttpClient inventory;

    public CheckoutWithRemoteCallInTransaction(
            JdbcClient jdbc, InventoryHttpClient inventory) {
        this.jdbc = jdbc;
        this.inventory = inventory;
    }

    @Transactional
    public void place(UUID orderId, String sku, int units) {
        jdbc.sql("""
                insert into purchase_orders (order_id, sku, units, state)
                values (:orderId, :sku, :units, 'PENDING')
                """)
                .param("orderId", orderId)
                .param("sku", sku)
                .param("units", units)
                .update();

        inventory.reserve(orderId, sku, units); // Waits after a local write.

        jdbc.sql("""
                update purchase_orders set state = 'CONFIRMED'
                where order_id = :orderId
                """)
                .param("orderId", orderId)
                .update();
    }
}
```

The alternative is to commit the pending order, call inventory without an open order transaction, and write the known outcome separately. To make the example safe to call again after a lost reply, inventory must recognize the *same request ID*. Here the order ID doubles as that ID because each order has one stock reservation. An *idempotent* operation can be repeated with the same ID and input without repeating its business effect.

Apply this additional table only to the inventory database. The table stores both the inputs and the outcome so a repeat request gets the original decision, including a refusal. `null` is only a temporary state inside the inventory transaction while it makes that decision.

```sql
create table stock_reservations (
    order_id uuid primary key,
    sku text not null,
    units integer not null check (units > 0),
    accepted boolean
);
```

The inventory endpoint accepts an HTTP `PUT` addressed by order ID. It returns `204 No Content` for a recorded success and `409 Conflict` for a recorded stock refusal. A request that reuses an ID with different inputs gets `400 Bad Request` instead. The endpoint calls a separate bean so the inventory transaction finishes before the controller constructs its response.

```java
package com.example.inventory;

import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@Service
class StockReservations {
    private final JdbcClient jdbc;

    StockReservations(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public boolean reserve(UUID orderId, String sku, int units) {
        if (units <= 0) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Invalid units");
        }

        int inserted = jdbc.sql("""
                insert into stock_reservations (order_id, sku, units)
                values (:orderId, :sku, :units)
                on conflict (order_id) do nothing
                """)
                .param("orderId", orderId)
                .param("sku", sku)
                .param("units", units)
                .update();

        if (inserted == 0) {
            return jdbc.sql("""
                    select accepted from stock_reservations
                    where order_id = :orderId and sku = :sku and units = :units
                    """)
                    .param("orderId", orderId)
                    .param("sku", sku)
                    .param("units", units)
                    .query(Boolean.class)
                    .optional()
                    .orElseThrow(() -> new ResponseStatusException(
                            HttpStatus.BAD_REQUEST, "Reservation inputs changed"));
        }

        boolean accepted = jdbc.sql("""
                update stock set available = available - :units
                where sku = :sku and available >= :units
                """)
                .param("sku", sku)
                .param("units", units)
                .update() == 1;

        jdbc.sql("""
                update stock_reservations set accepted = :accepted
                where order_id = :orderId
                """)
                .param("accepted", accepted)
                .param("orderId", orderId)
                .update();
        return accepted;
    }
}

@RestController
public class InventoryReservationsController {
    private final StockReservations reservations;

    InventoryReservationsController(StockReservations reservations) {
        this.reservations = reservations;
    }

    @PutMapping("/reservations/{orderId}")
    public ResponseEntity<Void> reserve(
            @PathVariable("orderId") UUID orderId,
            @RequestParam("sku") String sku,
            @RequestParam("units") int units) {
        if (reservations.reserve(orderId, sku, units)) {
            return ResponseEntity.noContent().build();
        }
        return ResponseEntity.status(HttpStatus.CONFLICT).build();
    }
}
```

On the orders side, use a blocking `RestClient`: the calling thread waits for the HTTP operation to finish. The connect timeout limits connection establishment; the read timeout limits waiting on reads. Neither setting is a guarantee of one total checkout deadline. In this contract, only `409` means refused; an exception reaching the caller is not evidence that inventory did nothing.

```java
package com.example.orders;

import java.time.Duration;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

@Component
public class InventoryHttpClient {
    private final RestClient client;

    public InventoryHttpClient(@Value("${inventory.base-url}") String baseUrl) {
        var factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(Duration.ofMillis(500));
        factory.setReadTimeout(Duration.ofSeconds(2));
        this.client = RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(factory)
                .build();
    }

    public boolean reserve(UUID orderId, String sku, int units) {
        try {
            var response = client.put()
                    .uri("/reservations/{orderId}?sku={sku}&units={units}",
                            orderId, sku, units)
                    .retrieve()
                    .toBodilessEntity();
            if (response.getStatusCode().value() != HttpStatus.NO_CONTENT.value()) {
                throw new RestClientException(
                        "Unexpected inventory response: " + response.getStatusCode());
            }
            return true;
        }
        catch (HttpClientErrorException.Conflict declined) {
            return false;
        }
    }
}
```

In the orders application's `application.yml`, point the client at inventory. `localhost` here assumes the two applications run directly on the same development machine. The durations in the Java code are example budgets, not production recommendations.

```yaml
inventory:
  base-url: http://localhost:8081
```

Set a different port in the inventory application's `application.yml` so it can run beside a local orders application.

```yaml
server:
  port: 8081
```

This version of checkout assumes it is called with no enclosing transaction and that the orders connection pool uses normal auto-commit, where each standalone statement commits on success. It accepts a repeat call with the same order ID and inputs, but it does not silently accept changed inputs. The stock outcome is written only if the order is still pending.

```java
package com.example.orders;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClientException;

@Service
public class CheckoutWithRecordedOutcome {
    private final JdbcClient jdbc;
    private final InventoryHttpClient inventory;

    public CheckoutWithRecordedOutcome(JdbcClient jdbc, InventoryHttpClient inventory) {
        this.jdbc = jdbc;
        this.inventory = inventory;
    }

    public String place(UUID orderId, String sku, int units) {
        if (units <= 0) {
            throw new IllegalArgumentException("Units must be positive");
        }

        jdbc.sql("""
                insert into purchase_orders (order_id, sku, units, state)
                values (:orderId, :sku, :units, 'PENDING')
                on conflict (order_id) do nothing
                """)
                .param("orderId", orderId)
                .param("sku", sku)
                .param("units", units)
                .update();

        String current = jdbc.sql("""
                select state from purchase_orders
                where order_id = :orderId and sku = :sku and units = :units
                """)
                .param("orderId", orderId)
                .param("sku", sku)
                .param("units", units)
                .query(String.class)
                .optional()
                .orElseThrow(() -> new IllegalArgumentException("Order inputs changed"));

        if (!current.equals("PENDING")) {
            return current;
        }

        boolean accepted;
        try {
            accepted = inventory.reserve(orderId, sku, units); // No open order transaction.
        }
        catch (RestClientException unknown) {
            return "PENDING"; // No authoritative inventory outcome was received.
        }

        String outcome = accepted ? "CONFIRMED" : "REJECTED";
        jdbc.sql("""
                update purchase_orders set state = :state
                where order_id = :orderId and state = 'PENDING'
                """)
                .param("state", outcome)
                .param("orderId", orderId)
                .update();
        return outcome;
    }
}
```

A second caller may finish the same order while the first caller receives an exception. In that case, `PENDING` from the first call means that attempt did not obtain a decision, not that the stored state must still be pending. This is teaching code: it preserves enough information to resume, but it does not include a background worker, operator alerts, or an endpoint that exposes the stored order state to customers.

**Key points**
- A local transaction can commit the stock decrement and order insert together.
- A transaction held open across HTTP consumes local resources without making the remote commit atomic.
- A stable request ID and a recorded outcome make an uncertain call safe to resolve later.

## Under the Hood

Start with `@Transactional` on `StoreCheckout.place`. At startup, Spring's annotation-driven transaction infrastructure finds the transaction metadata and exposes an eligible bean through a *proxy*, an object that intercepts calls before forwarding them to the actual bean. `AnnotationTransactionAttributeSource` reads the annotation metadata, and `TransactionInterceptor` uses that metadata to wrap calls with transaction management. Startup prepares this machinery; it does not start a checkout transaction.

At run time, a caller invokes the proxy on its request thread. With the default transaction policy, the call joins an existing transaction if there is one; the example assumes there isn't. A JDBC transaction manager such as `JdbcTransactionManager` starts one for the data source. Spring's `TransactionSynchronizationManager` associates a holder for the JDBC connection with the current thread. That association lets separate JDBC calls reuse one connection rather than opening separate transactions.

`JdbcClient` delegates JDBC execution to Spring's JDBC template infrastructure. `JdbcTemplate` obtains a connection through `DataSourceUtils`, which can find the connection already bound to the thread. The JDBC driver sends the update and insert to PostgreSQL. PostgreSQL coordinates conflicting writes to the same stock row; a checkout can wait for another transaction's stock update even though it never calls a separate application. When the method returns normally, the interceptor asks the manager to commit before returning to the caller. An unchecked exception that escapes the method causes rollback by default. The manager removes the thread association and releases the connection when the transaction ends.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Tx as Tx proxy
    participant Store as StoreCheckout
    participant JDBC as Spring JDBC
    participant DB as Store DB
    Caller->>Tx: place order
    Tx->>JDBC: begin and bind connection
    Tx->>Store: invoke place
    Store->>JDBC: update stock
    JDBC->>DB: execute stock update
    DB-->>JDBC: return affected row count
    JDBC-->>Store: return affected row count
    Store->>JDBC: insert confirmed order
    JDBC->>DB: execute order insert
    DB-->>JDBC: acknowledge insert
    JDBC-->>Store: return affected row count
    Store-->>Tx: return order ID
    Tx->>JDBC: commit transaction
    JDBC->>DB: send commit
    DB-->>JDBC: confirm commit
    JDBC->>JDBC: unbind and release connection
    JDBC-->>Tx: commit returns after cleanup
    Tx-->>Caller: return order ID
```

1. **Caller** sends `place order` to **Tx proxy**, not directly to the `StoreCheckout` target. This gives the interceptor a chance to start a transaction.
2. **Tx proxy** asks **Spring JDBC**, which includes the JDBC transaction manager here, to begin and bind a connection. **Tx proxy** then invokes **StoreCheckout** on the same thread.
3. **StoreCheckout** gives **Spring JDBC** the stock update. **Spring JDBC** sends it to **Store DB** over the bound connection. The database returns an affected row count; JDBC returns that count to **StoreCheckout** so it can decide whether to continue.
4. On the success path, **StoreCheckout** gives **Spring JDBC** the order insert. **Spring JDBC** sends it to **Store DB** on the same connection. **Store DB** acknowledges the insert, and **Spring JDBC** returns its row count. Acknowledging the statement is not yet committing it.
5. **StoreCheckout** returns the order ID to **Tx proxy**. **Tx proxy** asks **Spring JDBC** to commit, and the JDBC connection sends the commit to **Store DB**.
6. **Store DB** confirms the commit. **Spring JDBC** completes cleanup and releases the connection before returning to **Tx proxy**. Only then does **Tx proxy** deliver the order ID to **Caller**.

If the insert fails, the success path stops at that statement. The exception travels back through the proxy, which rolls the transaction back instead of returning an order ID. If you call `place` from another method on the same target object, that call bypasses the proxy; putting `@Transactional` on the method does not intercept such a call.

Now follow `InventoryHttpClient.reserve`. The orders application builds its `RestClient` when it constructs the client bean at startup. At run time, `put()` selects the HTTP method, `uri(...)` expands the order ID and query parameters, and `toBodilessEntity()` executes the request and, if status handling does not throw, returns the status and headers as a `ResponseEntity<Void>` without decoding a response body. `SimpleClientHttpRequestFactory` uses the JDK's `HttpURLConnection` to perform the exchange. This is not a Java call into the inventory bean.

Embedded Tomcat in the inventory application accepts the request. On a server request thread, Spring MVC's `DispatcherServlet` routes it to `InventoryReservationsController.reserve`. The controller calls the separately injected `StockReservations` bean through its transaction proxy. Inventory's transaction manager binds an inventory connection to *that* thread; it has no access to the transaction state bound to the orders thread. The order ID travels in the URL, but neither a JDBC connection nor a database transaction travels with it.

Within inventory, PostgreSQL's unique constraint on `stock_reservations.order_id` determines which request can create the reservation record. Under the usual PostgreSQL `READ COMMITTED` isolation, a concurrent duplicate can wait on that unique key, then the subsequent `SELECT` can read the first request's committed decision. Because inventory records the decision and changes stock in one transaction, a duplicate reads the outcome rather than decrementing stock again. The same stock row can still be a bottleneck for different orders.

Only after the inventory transaction completes does the controller return an HTTP status. If the status never reaches orders, inventory's committed data is unaffected. An orders transaction cannot roll it back. That ordering, more than the syntax of the HTTP client or the number of running applications, is the important change.

### See It Yourself

Set these log levels in a local `application.yml`. The interceptor trace lets you see where Spring enters and completes advised methods. The JDBC debug logger lets you see statement execution without needing to infer it from the final row counts.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

For the monolith, call `StoreCheckout.place` twice through its bean with the same ID. Check `stock.available`: only one decrement should survive. For the split, send the same reservation twice with the same ID and inputs. Start with enough stock for two units. These commands display the returned HTTP headers so you can compare the two outcomes.

```bash
order_id=3fa85f64-5717-4562-b3fc-2c963f66afa6
url="http://localhost:8081/reservations/${order_id}?sku=MUG-BLUE&units=2"
curl -i -X PUT "$url"
curl -i -X PUT "$url"
```

Query the inventory database. If both requests were accepted, you should see one accepted reservation, not two, and stock should be down two units from where it started.

```sql
select order_id, sku, units, accepted
from stock_reservations
where order_id = '3fa85f64-5717-4562-b3fc-2c963f66afa6';

select available from stock where sku = 'MUG-BLUE';
```

**Key points**
- Spring prepares the transaction proxy at startup and binds a JDBC connection when a transactional call runs.
- When `place` starts a new transaction, Spring commits it before returning success to the caller. When `place` joins an existing transaction, the outer transaction controls the final commit.
- Across HTTP, inventory starts and commits a different transaction on a different request thread.

## What Breaks Under Load

In the monolith, a long-running import can borrow enough connections to make checkout wait for one. If the import updates the same stock rows, checkout can also wait on database locks. Measure which wait dominates before choosing a remedy. Limiting import concurrency can help with competed-for resources without requiring a service split. Separate applications with separate pools can reduce contention for pooled connections, but if both still run against one overloaded database server, they can still compete for its CPU and disk.

In the split design, the wrong checkout example first writes the pending row and then waits for inventory while still holding a connection. A few slow calls can become many concurrent holders. Increasing the pool may move saturation to the database instead of making checkout faster. The improved transaction shape releases the orders connection before HTTP. It does not release the calling thread while the blocking client waits, nor does it reduce the amount of work inventory must do.

```mermaid
flowchart TD
    Write["Write pending order"] -->|Wrong path| Held["Keep the orders transaction open"]
    Write -->|Better path| Released["Commit and release the orders connection"]
    Held --> SlowHeld["Wait for inventory while holding the connection"]
    SlowHeld -->|Enough concurrent waiters| Full["Orders connection pool fills"]
    Full --> Other["Unrelated order queries wait"]
    Released --> Waiting["Checkout threads still wait for inventory"]
    Waiting -->|Mitigate with| Budget["Bound waits and concurrent calls"]
```

1. Both paths **Write pending order** before calling inventory.
2. The wrong path chooses to **Keep the orders transaction open** and starts the HTTP call before committing.
3. Checkout can **Wait for inventory while holding the connection**. If enough concurrent calls do this, the **Orders connection pool fills**.
4. **Unrelated order queries wait** because they borrow from the same pool, even if they never call inventory.
5. On the better path, the pending write commits and the local JDBC calls return their connections before HTTP: **Commit and release the orders connection**.
6. **Checkout threads still wait for inventory** because the HTTP client is blocking. The difference is that this wait does not hold an orders connection.
7. **Bound waits and concurrent calls** means limiting the HTTP wait and setting a concurrency cap that leaves capacity for unrelated requests. Reject excess calls promptly or bound their admission wait as well.

A timeout is a waiting limit, not a cancellation receipt. If a timed-out request is repeated with a new reservation ID, inventory can take stock twice. If every checkout retries as soon as its timer expires, an already busy inventory service receives more work. Preserve the original ID, avoid immediate unlimited retries, and assign responsibility for resolving old pending orders.

One way to investigate the example is to count unfinished work in the orders database. The count tells you whether pending work is accumulating, not how long it has waited. In production, record when an order entered `PENDING` so you can track its age and alert when recovery does not keep up.

```sql
select count(*) as pending_orders
from purchase_orders
where state = 'PENDING';
```

The operational trade is concrete: you now need to deploy and monitor another application, protect its interface, and handle outcomes that arrive late or not at all. In return, you can isolate some outages and give inventory its own release and capacity decisions. If most checkout requests still synchronously need inventory, an inventory outage still prevents order confirmation. Splitting lets orders remain available for things like order history, provided those paths do not depend on inventory or share exhausted resources.

**Key points**
- Diagnose pool waits and lock waits before splitting to solve a performance problem.
- Release local database resources before a remote wait, then bound that wait separately.
- Treat a missing reply as an unknown outcome, not a stock refusal.

## What Microservices Are NOT

```mermaid
flowchart TD
    Claim["Claim of independence"] --> Replica["More replicas of one package"]
    Claim --> Schema["Two packages share private tables"]
    Claim --> Remote["Separate commits over HTTP"]
    Replica --> Units["Check what ships together"]
    Schema --> Owner["Check who can change the schema"]
    Remote --> Recovery["Check who resolves a lost reply"]
```

1. **Claim of independence** starts the review. Ask what kind of independence the system actually provides.
2. **More replicas of one package** is a capacity or availability choice. **Check what ships together**: if each replica contains both features and both change with one version, you still deploy a monolith.
3. **Two packages share private tables** may look independent on a deployment dashboard. **Check who can change the schema**: if either application can break the other's SQL by changing its tables, the deployments remain coupled.
4. **Separate commits over HTTP** lets each application control its own database work. **Check who resolves a lost reply**: checkout needs a way to recover when inventory commits but confirmation does not reach orders.

### Not More Copies of the Same Application

Scaling a monolith horizontally means running more replicas of the whole application. That can be the simplest fix if checkout is limited by application CPU and the database can handle the added traffic. It can make things worse if each replica opens more connections to a database that is already saturated. Decide what is constrained before deciding what to replicate.

### Not Separate Packages With Shared Ownership

Two applications can run on the same database server without owning the same tables. The important distinction is whether orders can write inventory data directly or depend on inventory's internal schema. If it does, warehouse changes can still require an orders release. Calling inventory through its contract gives it room to change how it stores reservations without rewriting checkout.

### Not One Transaction With an HTTP Hop

`@Transactional` in orders does not include the inventory service. Nor does changing an HTTP method to `PUT` implement idempotency on its own. The inventory example gets that behavior from the unique order ID, input checks, and the stored decision. A split that omits this work can have more deployments without a reliable way to recover customer orders.

**Key points**
- Replication changes capacity and availability, not the deployment boundary.
- Separate deployment files do not make data ownership independent.
- HTTP method names do not replace transaction boundaries or persisted decisions.

## Putting It All Together

Start with the pain you can show. If the only evidence is a slow stock import, measure pool waits and stock-row contention. If you can schedule or limit the import without hurting warehouse operations, do that first. If inventory releases repeatedly block order releases even after you clarify ownership, independent deployment may be worth the extra work.

```mermaid
flowchart TD
    Cost["Name the recurring cost"] --> Local["Try a change inside the monolith"]
    Local -->|Cost falls enough| Stay["Keep one deployment"]
    Local -->|Independent work still blocked| Test["Test an inventory split"]
    Test -->|Recovery and release work| Split["Operate inventory separately"]
    Test -->|Boundary or recovery fails| Improve["Improve the module boundary"]
    Improve --> Local
```

1. **Name the recurring cost** using evidence, such as linked releases or import-induced checkout waits. That gives you a reason to change and a way to judge the result.
2. **Try a change inside the monolith** first: give inventory a clear interface, then limit the import or change its schedule if contention is the problem.
3. If the cost falls enough, **Keep one deployment**. You retain one checkout transaction and avoid creating a new network dependency.
4. If independent work is still blocked, **Test an inventory split**. Verify that inventory can release without changing orders and that an old pending order can be resolved after a lost reply.
5. If recovery and independent releases work, **Operate inventory separately**. Give the new deployable an owner and monitor both its own workload and its effect on checkout.
6. If the boundary or recovery fails, **Improve the module boundary** rather than cutting it at the current shape. Return to **Try a change inside the monolith** and measure again.

For the mug shop, a sensible first step is a modular monolith with a clear inventory interface, a single checkout transaction, and a limit on stock-import concurrency. The decision changes if warehouse releases need to move independently and the team can take responsibility for pending orders and remote failures. The goal is not to maximize the number of deployables. It is to remove a real constraint without making the checkout promise harder to keep.

**Key points**
- Prefer the simplest deployment that meets your release, capacity, and isolation needs.
- Before splitting, verify independent releases, data ownership, and recovery from a lost reply.
- Keep a monolith by choice when its local transactions and lower operating cost fit the business.
