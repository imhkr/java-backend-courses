# Finding Service Boundaries

On Monday, the team behind a furniture store splits its checkout code into three Spring Boot applications: one for orders, one for order lines, and one for inventory. An order line records a product and the quantity the customer wants. The split looks tidy because each application owns a different kind of record.

On Friday, the store changes its cancellation policy. Customers can now cancel an entire order before packing is authorized. The orders application can mark the order cancelled, but deleting its lines takes another request. If that request fails, cancellation can still take effect. The lines might all remain, a non-atomic deletion might remove only some, or the deletion might succeed without its reply reaching Ordering. Meanwhile, the warehouse needs a clear answer about whether packing can start.

The team redraws the split around decisions. Ordering owns the order and its lines, keeps the original purchase record, and decides whether cancellation or the start of packing wins. Inventory owns the count of units it can promise. When an order is cancelled, Inventory still has work to do: return the reserved units to the available count.

Now the team can ask a better question than “Which table gets its own application?” It can ask “Which decisions need one owner, and what should happen when that owner cannot reach another part of the system?” The answers are useful even if the team ships one application for another year.

**A service boundary defines which business decisions and data a service owns, and what other parts of the system may ask it to do without changing that data directly.**

## Start With Business Decisions

A business capability is something the organization needs to do, such as accept orders or allocate stock. Start with verbs that the business cares about: *place an order*, *cancel an order*, *start packing*, *reserve stock*, *release a reservation*. A noun such as `OrderLine` tells you what data exists. A verb gives you a decision to assign to an owner.

For each decision, ask what must be true when it finishes. An *invariant* is a rule that must hold whenever a change becomes visible to other work. In this example, an order cannot be both cancelled and cleared to start packing. If cancellation and packing race, Ordering has to choose one outcome. Both operations belong with the state that makes that decision possible.

Inventory has a different invariant: it must not promise more units of a product than it has available. That rule spans different orders and sometimes different sales channels. Putting stock counts inside each order would leave no single place to decide who gets the last desk. Inventory owns that decision even though customer checkout is one reason to make it.

```mermaid
flowchart LR
    CX["Customer requests cancellation"] --> OR["Ordering decides order state"]
    WH["Warehouse requests packing authorization"] --> OR
    OR --> HL["Order and lines stay together"]
    OR -->|Cancellation accepted| IV["Inventory decides reservation state"]
    OT["Another order requests stock"] --> IV
    IV --> ST["Available stock and reservations"]
```
1. **Customer requests cancellation** goes to **Ordering decides order state**. Ordering accepts cancellation only if packing has not already been authorized and the order is still eligible.
2. **Warehouse requests packing authorization** goes to the same **Ordering decides order state** box, so competing requests are judged against the same order state.
3. **Order and lines stay together** means Ordering keeps the original purchase record and changes its status. Cancellation does not erase what the customer bought.
4. On **Cancellation accepted**, Ordering requests a release from **Inventory decides reservation state**. Ordering asks for a business outcome rather than setting the stock count itself.
5. **Another order requests stock** goes directly to **Inventory decides reservation state**. Inventory can weigh that request against reservations from every order.
6. **Available stock and reservations** are data that Inventory changes together so a unit cannot be promised twice.

The words used in each area are another clue. A *product* in a catalog has a name and a description. A *product* on an order line is a reference plus the description and price agreed at purchase. A *product* in Inventory is something counted and reserved. A *bounded context* is a part of the business in which a model and its language have a consistent meaning. Finding different meanings is a reason to investigate a boundary, not a reason to deploy three services. Here, keeping the purchase-time description in Ordering lets the catalog rename the desk without rewriting anyone's receipt.

Use recent changes as evidence. If every change to order placement also changes a separate Order Lines API, if the same team releases both together, and if neither can do useful work when the other is down, the split has delivered little independence. On the other hand, one feature that touches Ordering and Inventory does not prove they belong together. What matters is whether the decisions remain distinct, whether the contract stays small, and whether each side can change its internal implementation without coordinating a release.

**Key points**
- Start with decisions and invariants, not tables or Java classes.
- Put competing decisions with the same owner when they must agree immediately.
- Treat differences in language and change patterns as evidence, not deployment rules.

## Make Ownership Visible in Code

A *module* is a part of an application with an explicit public interface and internal implementation. Start with modules in one Spring Boot application when you are still learning the domain. Ordering and Inventory can share a process and still have separate ownership. A *contract* is an agreement about what callers may ask for and what the answer means. An ordinary Java interface is enough to explore that agreement before you need to send anything over a network.

```mermaid
flowchart LR
    CC["Checkout caller"] --> OP["PlaceOrder"]
    OP --> IP["StockReservations"]
    IP --> IM["Inventory implementation"]
    IM --> SR["Inventory stock and reservation tables"]
    OP --> OD["Ordering purchase record"]
```
1. **Checkout caller** asks **PlaceOrder** to accept a purchase. It does not orchestrate stock updates and order writes itself.
2. **PlaceOrder** calls **StockReservations** with a product and quantity. This contract asks for a reservation, not a stock count.
3. **StockReservations** is implemented by **Inventory implementation**, where the stock decision belongs.
4. **Inventory implementation** conditionally decrements the stock row. If the decrement succeeds, it inserts a row in the reservation table in the same transaction.
5. **PlaceOrder** records the **Ordering purchase record** only when it has a reservation ID. Inventory does not write order lines.

Here is the wrong interface. It exposes storage operations, leaving checkout to implement the stock rule. Suppose there are two desks left and two checkouts each request two. If both callers read before either writes, both report success and both write zero. The final count looks plausible even though the store promised four desks.

```java
package com.example.ordering;

public final class CheckoutWithStockWrites {
    public interface StockRows {
        int available(String sku);
        void saveAvailable(String sku, int remaining);
    }

    private final StockRows stock;

    public CheckoutWithStockWrites(StockRows stock) {
        this.stock = stock;
    }

    public boolean tryAllocate(String sku, int quantity) {
        int available = stock.available(sku); // The decision uses a staleable read.
        if (available < quantity) {
            return false;
        }
        stock.saveAvailable(sku, available - quantity);
        return true;
    }
}
```

Instead, let Inventory publish `StockReservations`. A SKU is the code used to identify a stocked product. The request names a SKU and a positive quantity. An empty result means Inventory made a decision and found insufficient stock. A database error is not that result: it must propagate as a failure. This distinction matters just as much later if the contract crosses a network.

```java
package com.example.inventory;

import java.util.Objects;
import java.util.Optional;
import java.util.UUID;

public interface StockReservations {
    record Request(String sku, int quantity) {
        public Request {
            if (Objects.requireNonNull(sku).isBlank() || quantity < 1) {
                throw new IllegalArgumentException("Provide a SKU and a positive quantity");
            }
        }
    }

    Optional<UUID> tryReserve(Request request);
}
```

For a first implementation, PostgreSQL can make the stock decision in a conditional update. A *transaction* groups database changes so they all take effect together or none do. Stock decrement and reservation creation belong in the same Inventory operation. The reservation ID lets Ordering refer to the outcome without copying or modifying Inventory's state.

```java
package com.example.inventory;

import java.util.Optional;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
class JdbcStockReservations implements StockReservations {
    private final JdbcTemplate jdbc;

    JdbcStockReservations(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    @Transactional
    public Optional<UUID> tryReserve(Request request) {
        int changed = jdbc.update("""
                UPDATE inventory_stock
                SET available = available - ?
                WHERE sku = ? AND available >= ?
                """, request.quantity(), request.sku(), request.quantity());

        if (changed == 0) {
            return Optional.empty();
        }

        UUID reservationId = UUID.randomUUID();
        jdbc.update("""
                INSERT INTO inventory_reservations (id, sku, quantity)
                VALUES (?, ?, ?)
                """, reservationId, request.sku(), request.quantity());
        return Optional.of(reservationId);
    }
}
```

The update is the decision: it checks availability where it changes the count. There is no earlier read for another transaction to invalidate. This example treats an unknown SKU as unavailable and assumes that SKU keys identify one stock row each. If callers need a different response for an unknown SKU, make that an explicit part of the contract rather than having them inspect Inventory's tables.

Ordering records an order and its line in a single transaction. The example handles one line so you can follow the boundary without also working through how to reserve a whole cart. An *exception* signals a failure that interrupts the current Java call. Here, Ordering turns a normal Inventory refusal into its own `OutOfStockException`, which a checkout caller can handle separately from an infrastructure failure.

```java
package com.example.ordering;

import java.util.Objects;
import java.util.UUID;

import com.example.inventory.StockReservations;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PlaceOrder {
    public static final class OutOfStockException extends RuntimeException {
        public OutOfStockException(String sku) {
            super("Insufficient stock for " + sku);
        }
    }

    private final StockReservations reservations;
    private final JdbcTemplate jdbc;

    public PlaceOrder(StockReservations reservations, JdbcTemplate jdbc) {
        this.reservations = reservations;
        this.jdbc = jdbc;
    }

    @Transactional
    public UUID place(String sku, String description, int quantity) {
        Objects.requireNonNull(description);
        var request = new StockReservations.Request(sku, quantity);
        UUID reservationId = reservations.tryReserve(request)
                .orElseThrow(() -> new OutOfStockException(sku));

        UUID orderId = UUID.randomUUID();
        jdbc.update("""
                INSERT INTO orders (id, status, reservation_id)
                VALUES (?, 'PLACED', ?)
                """, orderId, reservationId);
        jdbc.update("""
                INSERT INTO order_lines (order_id, sku, description, quantity)
                VALUES (?, ?, ?, ?)
                """, orderId, sku, description, quantity);
        return orderId;
    }
}
```

`@Service` lets Spring discover the two application components. `@Transactional` declares that Spring should run a method within a transaction. Put both packages under the application's `com.example` scanning root, use Boot's `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver, and supply one configured `DataSource`, the object the application uses to get database connections. The following SQL can be applied to a local PostgreSQL database. Use the statement groups as ownership rules: Ordering manages `orders` and `order_lines`; Inventory manages `inventory_stock` and `inventory_reservations`.

```sql
CREATE TABLE inventory_stock (
    sku text PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

CREATE TABLE inventory_reservations (
    id uuid PRIMARY KEY,
    sku text NOT NULL REFERENCES inventory_stock (sku),
    quantity integer NOT NULL CHECK (quantity > 0)
);

CREATE TABLE orders (
    id uuid PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('PLACED', 'PACKING', 'CANCELLED')),
    reservation_id uuid NOT NULL
);

CREATE TABLE order_lines (
    order_id uuid NOT NULL REFERENCES orders (id),
    sku text NOT NULL,
    description text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    PRIMARY KEY (order_id, sku)
);

INSERT INTO inventory_stock (sku, available) VALUES ('DESK-OAK', 2);
```

A *foreign key* makes the database check that a referenced row exists. The foreign key from `order_lines` to `orders` is internal to Ordering. There is deliberately no foreign key from `orders.reservation_id` into Inventory. Ordering holds the identifier as an opaque reference: it can give the ID back to Inventory without knowing how to look it up. The shared database still permits a developer to run a cross-module query, so the schema by itself is not a wall. Keep those queries out of write paths and review changes for ownership, rather than interpreting the shared connection as permission to update every table.

**Key points**
- Expose `tryReserve`, not a pair of operations that read and write someone else's count.
- Preserve the distinction between a business refusal and an operation that failed.
- Keep transactionally related order data together and identify module-owned tables explicitly.

## Under the Hood

Java package names do not move a call to another process. Nor does `@Transactional` start a transaction just because the line has an annotation. In this example, Spring arranges for method calls to pass through a *proxy*, an object placed in front of the actual component so it can run extra work around each call. PostgreSQL, not the proxy, settles the race over the last two units.

At startup, component scanning registers definitions for `PlaceOrder` and `JdbcStockReservations`. A *bean definition* is a recipe Spring uses to construct and configure an object. With transaction management enabled by Boot for the configured JDBC transaction manager, Spring's `BeanFactoryTransactionAttributeSourceAdvisor` identifies eligible calls based on their transaction metadata. A Spring bean post-processor can then wrap the created component with a proxy. Callers obtain the Spring bean for `PlaceOrder`, and its injected `StockReservations` dependency is also a Spring-managed reference. No checkout transaction runs during that setup.

For the successful call shown below, assume the caller has no active transaction and the application uses one JDBC transaction manager, one `DataSource`, and PostgreSQL's default `READ COMMITTED` isolation. *Isolation* is the set of rules that governs what concurrent transactions can see and which changes they can make together. The default Spring propagation setting is `REQUIRED`: a method joins a suitable transaction already associated with the calling thread, or starts one if there is none.

```mermaid
sequenceDiagram
    participant C as Caller
    participant OP as Ordering proxy and advice
    participant M as JDBC transaction manager
    participant O as PlaceOrder target
    participant IP as Inventory proxy and advice
    participant I as Inventory target
    participant P as PostgreSQL
    C->>OP: Call place
    OP->>M: Request REQUIRED transaction
    M-->>OP: Return new transaction status with connection bound
    OP->>O: Invoke place
    O->>IP: Call tryReserve
    IP->>M: Request REQUIRED transaction
    M-->>IP: Return participating transaction status
    IP->>I: Invoke tryReserve
    I->>P: Execute conditional stock update
    I->>P: Insert reservation after successful update
    I-->>IP: Return result containing reservation ID
    IP->>M: Complete participating scope
    M-->>IP: Return without a database commit
    IP-->>O: Return reservation result
    O->>P: Insert order and line on the same connection
    O-->>OP: Return order ID
    OP->>M: Commit transaction
    M->>P: Commit through the JDBC connection
    P-->>M: Confirm commit
    M-->>OP: Return from commit
    OP-->>C: Return order ID
```
1. **Caller** enters the **Ordering proxy**, where Spring's `TransactionInterceptor` runs before the `place` method body.
2. The interceptor asks the **JDBC transaction manager** for a `REQUIRED` transaction. With none active, the manager obtains a connection, disables auto-commit if it is enabled, and binds the connection to the current thread. With the PostgreSQL JDBC driver, disabling auto-commit does not itself send `BEGIN`; the driver starts the database transaction when the first transactional statement executes.
3. The interceptor invokes the **PlaceOrder target** on the same thread. It validates the request and calls the **Inventory proxy** through its `StockReservations` reference.
4. Inventory's interceptor asks the same manager for a `REQUIRED` transaction. The manager finds the existing transaction, so the **Inventory target** runs within it.
5. **Inventory** uses `JdbcTemplate` to update stock and insert the reservation. `JdbcTemplate` uses `DataSourceUtils` to obtain the connection bound to this thread for the `DataSource`.
6. **Inventory** returns the reservation result through its proxy. Its interceptor completes the participating scope without committing the connection, so the ID is not evidence of a database commit.
7. **Ordering** inserts the order and line using the same connection and returns the order ID to its interceptor. The interceptor asks the transaction manager to commit. Only after the commit succeeds does the proxy return the ID to **Caller**.

The thread association is practical, not architectural. `TransactionSynchronizationManager` keeps thread-local resources, including a connection holder keyed by the `DataSource`. It lets calls in both modules use the same connection without passing it through `PlaceOrder` and `StockReservations`. A call to a separately deployed Inventory runs on a different application thread in a different process. It cannot join this local JDBC transaction simply because it has the same annotation.

Consider the two customers who each request the last two desks. The first successful `UPDATE` takes a row lock, which prevents a competing writer from changing that row until the holding transaction finishes. Under `READ COMMITTED`, the second updater waits if it reaches the row while the first transaction is still in progress. When the first commits, PostgreSQL rechecks the second update's condition against the changed row. The count is now zero, so `available >= 2` is false and the second `UPDATE` affects zero rows. If the first rolls back instead, the available stock has not been consumed by that transaction and the second updater can proceed if the condition holds.

That lock is held through the **Ordering** inserts as well. Sharing a transaction gives you the useful guarantee that a failed order insert can undo the stock decrement and the reservation insert. The cost is that a slow write in Ordering lengthens the wait for anyone trying to reserve that same SKU. Spring rolls back on `RuntimeException` and `Error` by default when they escape the transactional call. A checked exception does not trigger that default rollback rule. `JdbcTemplate` translates database access errors into unchecked `DataAccessException` types, so those failures can escape and abort the operation.

### See It Yourself

Set the Spring and JDBC logging levels in `application.yml` on a development instance. Invoke `PlaceOrder` through its Spring-managed bean. The logs let you follow the two intercepted calls and the SQL; for a step-by-step debugger view, put breakpoints in `TransactionInterceptor.invoke` and in your own `tryReserve` method.

```yaml
logging:
  level:
    org.springframework.transaction.interceptor: TRACE
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

To observe the database rule independently of the Java code, use a disposable database with the sample `DESK-OAK` row at two units. In the first PostgreSQL session, run the following and leave the transaction open:

```sql
BEGIN;

UPDATE inventory_stock
SET available = available - 2
WHERE sku = 'DESK-OAK' AND available >= 2;

-- Keep this transaction open while session two runs its update.
```

In a second session, run the competing update with no other work in that session:

```sql
UPDATE inventory_stock
SET available = available - 2
WHERE sku = 'DESK-OAK' AND available >= 2;
```

While session two waits, execute `COMMIT;` in session one. Session two completes with `UPDATE 0`. This exercise changes the count without creating a reservation, so use it only to inspect locking on disposable data. Reset the row before testing the Java application.

**Key points**
- Spring builds the proxies at startup; transaction interception happens at call time.
- The two module calls share a thread-bound connection in this example.
- If the competing writer commits its update, PostgreSQL rechecks the waiting statement's stock condition against the updated row. If the writer rolls back, the waiting statement can proceed against the original row.
- The outer transaction commits the purchase and reservation together and holds the stock lock until it finishes.

## Make Failure Part of the Boundary

Suppose Inventory starts handling stock for both the web store and the retail counters. The team wants to deploy Inventory separately so checkout releases do not interrupt store operations. The Java contract still helps describe ownership, but a remote call changes what Ordering can know. A *timeout* is the caller's limit on how long it waits. It is not a declaration that the operation on the other side stopped.

```mermaid
flowchart LR
    CQ["Ordering sends reservation request"] -->|Delivered| RS["Inventory evaluates request"]
    CQ -->|Not delivered and no definitive reply| UK["Ordering records unknown outcome"]
    RS -->|Stock reserved| CM["Inventory commits reservation"]
    RS -->|Insufficient stock| RF["Inventory refuses reservation"]
    RS -->|Still processing at deadline| UK
    CM -->|Confirmation arrives in time| OK["Ordering records confirmed hold"]
    RF -->|Refusal arrives in time| NO["Ordering records stock refusal"]
    CM -->|No timely reply| UK
    RF -->|No timely reply| UK
    UK --> RC["Reconcile using the original request ID"]
```
1. **Ordering sends reservation request** with an ID that remains the same if the request must be checked or sent again.
2. **Inventory evaluates request** if it arrives. If the request never arrives or is still being processed at the deadline, Ordering may have no definitive answer.
3. **Inventory commits reservation** to make a successful hold effective, independently of whether Ordering receives confirmation. With insufficient stock, **Inventory refuses reservation** instead.
4. A timely confirmation lets **Ordering record a confirmed hold** with the reservation ID. A timely refusal lets **Ordering record a stock refusal**.
5. With no definitive reply by the deadline, **Ordering records an unknown outcome**. A timeout does not tell Ordering whether Inventory received, refused, or committed the request.
6. **Reconcile using the original request ID** means checking the outcome or retrying under the same ID with a contract that prevents a duplicate hold.

A *stable request ID* identifies a logical attempt across multiple transmissions. It is not the reservation ID generated in the sample after Inventory has decided to reserve stock. The sample contract is deliberately local and lacks the operations and durable records that the remote case requires. Before extracting Inventory, decide what a second delivery of the same request means, who checks unknown outcomes, and who releases a hold when the order cannot finish. Do not preserve the sample's return type unchanged and map every timeout to `Optional.empty()`: a customer might be told nothing was reserved while Inventory is holding units the customer can no longer buy.

The same distinction applies to a cancellation. If the store allows cancellation to succeed while Inventory is unavailable, Ordering can say “cancelled” once its decision is durable, but it cannot promise that the desk is already available for resale. Decide how an unfinished release is recorded and surfaced to staff. If the business instead requires cancellation and stock return to become visible together, an independent deployment cannot provide the current local guarantee by adding another `@Transactional` annotation. Reconsider the split or negotiate a business rule that permits an intermediate state.

Under load, the failure is not always a clean error. Releasing a popular desk can send many requests to one SKU at once. In the local implementation, writers queue behind one row; waiting writers occupy database connections, and enough waiting requests can exhaust the app's connection pool. In a remote design, Inventory still has that row contention and Ordering may now also have requests waiting on the network. Adding more Inventory replicas does not let PostgreSQL update the same stock row in parallel. Keep the local transaction short. Do not add payment calls or notifications inside it while it holds the stock lock. Observe wait time on popular SKUs before deciding whether the data model needs to change.

A boundary is also a support agreement. Decide which team investigates stock that remains reserved for a cancelled order, what identifier lets them compare the two records, and how old an unresolved attempt may become before someone acts. If nobody can answer those questions, separate deployment has moved work from development into an incident without giving the incident a clear owner.

**Key points**
- A timeout means you did not get an answer, not that Inventory refused or rolled back.
- Extract only when you know how to resolve partial outcomes and who owns that work.
- More processes do not remove contention on one database row.

## What a Service Boundary Is NOT

```mermaid
flowchart LR
    TB["One table per service"] --> CQ["Test the business decision"]
    PK["One package per service"] --> CQ
    TM["One team chart per design"] --> CQ
    CQ -->|Needs immediate agreement| KP["Keep the decision together"]
    CQ -->|Can handle partial outcomes| EV["Evaluate a separate deployment"]
```
1. **One table per service** starts with storage. **Test the business decision** asks instead what must be decided together, such as cancellation and clearance to start packing.
2. **One package per service** starts with code layout. **Test the business decision** checks whether callers really go through the owner or can still bypass it with a direct write.
3. **One team chart per design** starts with reporting lines. **Test the business decision** checks whether teams can make changes without sharing control of the same rule.
4. If a decision **Needs immediate agreement**, **Keep the decision together** under one owner, so a single operation can enforce the rule.
5. If the workflow **Can handle partial outcomes**, **Evaluate a separate deployment**. The ability to split is a prerequisite, not proof that the split is worth operating.

### Not a Service for Each Table

`orders` and `order_lines` support the same purchase record. A separate application for order lines either adds failure points to ordinary order changes or forces every reader to guess what an incomplete order means. Keep them together even when order lines have their own storage and their own Java types. Conversely, a single old table is not proof of a single capability. If it holds stock counts and purchase descriptions, start by finding the writers and separating those responsibilities in code.

### Not a Package Name or an API Route

A package can contain a good boundary, but it does not create one. If `PlaceOrder` calls `StockReservations` and an administrative screen decrements `inventory_stock` directly, the real owner is whoever happens to run the next write. The same problem survives if you add an HTTP route that accepts arbitrary stock counts from checkout. Review all mutation paths, including scheduled jobs and operator tools. Every path that changes inventory has to preserve Inventory's rules.

### Not a Copy of the Organization Chart

Team ownership helps when it gives people the authority to change and operate a capability. Drawing boundaries around current reporting lines can produce the opposite result: two teams that must approve every change because together they own one decision. If checkout and warehouse tools belong to different teams, that does not mean they should each get to set order state. Give the decision one owner and agree on what the other team can ask it to do. Revisit the arrangement when business responsibilities change, not just when a manager moves.

**Key points**
- Data structures, source layout, and team structure can suggest boundaries; none defines one.
- A boundary is real only if callers cannot bypass the owner's business rules in normal operation.
- Separate deployment needs a benefit beyond a clean-looking diagram.

## Putting It All Together

Start with the store's two disputes: who gets the last desk, and whether cancellation or packing wins. Inventory decides the first, and Ordering decides the second. An order and its lines stay together. A reservation crosses the boundary by reference. No caller needs to set both an order status and a stock count to finish its part of the work.

```mermaid
flowchart LR
    NS["Name the decisions"] --> OW["Assign one owner to each rule"]
    OW --> LM["Build local modules"]
    LM --> TC["Test races and refusal"]
    TC --> EX{"Is separate deployment worth it?"}
    EX -->|No| KP["Keep the modules local"]
    EX -->|Yes| UF["Design for unknown outcomes"]
```
1. **Name the decisions** starts with real operations: reserve the last desk, cancel the purchase, or start packing.
2. **Assign one owner to each rule** puts stock availability in Inventory and the packing-versus-cancellation decision in Ordering.
3. **Build local modules** makes the dependency visible in code and keeps early changes cheap while you learn what callers need.
4. **Test races and refusal** checks the design with two checkouts for the last units, an order write that fails after a reservation, and competing cancellation and packing requests when those operations are implemented.
5. **Is separate deployment worth it?** asks whether independent releases, a different workload, or an operational requirement pays for another system to run.
6. **No** leads to **Keep the modules local**, retaining clear ownership and the local transaction without adding a network dependency.
7. **Yes** leads to **Design for unknown outcomes**, so retries, late replies, and unfinished work have defined business meanings before you move the call.

Use observable results rather than the number of modules to judge the design. With two desks available and two concurrent calls to `place` for two desks each, exactly one should commit an order and the other should get `OutOfStockException`, assuming no infrastructure errors. If the order-line insert fails after stock was reserved, the stock count and reservation should return to their prior state when the local transaction rolls back. Those tests tell you whether the code actually enforces the rules you used to draw the boundary.

Then review the boundary against a change the business might really ask for. If Inventory starts choosing between two warehouses, Ordering should still ask for a reservation rather than learn how to allocate warehouse stock. If the store changes how it prints purchase descriptions, Inventory should not need code or contract changes, even though both modules still ship in the same deployment. If every such change needs both modules to edit the same data, revisit who owns the decision before spending time on independent infrastructure.

For this store, start with one deployment and two explicit owners. Write down the one local guarantee you would lose by splitting: successful order placement and its reservation commit together. Extract Inventory only when you can explain both what the store gains and what customers and staff will see when one side finishes and the other cannot tell whether it did.

**Key points**
- Prove the ownership model with business changes, concurrent requests, and failure cases.
- A local module is a useful destination, not a failed attempt at a microservice.
- Before extracting a service, state which local guarantees disappear and what replaces them.
