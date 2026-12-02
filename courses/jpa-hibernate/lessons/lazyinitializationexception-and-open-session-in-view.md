# LazyInitializationException and Open Session in View

The repository test for the order detail endpoint passes. It finds order `42`, reads its two lines, and returns the expected product codes. In the deployed application, the same order produces a `LazyInitializationException` while Spring MVC writes the response.

The difference is when the lines are read. The test reads them while its database transaction is still open. The endpoint returns an order whose lines have not been loaded yet. The JSON writer reaches for them after the service transaction has ended.

You can make the error disappear by enabling Open Session in View. Now the JSON writer can load the lines. But if you return 50 orders instead of one, the writer can also issue 50 extra queries. Nothing in the controller tells you that writing the response can use the database.

A better boundary for this endpoint is to load the order and its lines together, then copy the response fields into plain Java values before returning from the service. You can now tell from the service code what it reads, and writing the JSON does not require a database connection.

**`LazyInitializationException` means Hibernate tried to load unfetched data without a usable session, and Open Session in View is a request-scoped policy that keeps that session available beyond the service transaction.**

## The Boundary That Matters

A database transaction groups work under database rules for commit, rollback, and visibility. A persistence context is the in-memory state that tracks which entity instances belong to a unit of persistence work. In JPA you access that context through an `EntityManager`; Hibernate's implementation also exposes its native `Session` interface. A session and a transaction often end together, but they are not the same thing.

An entity is *managed* while its persistence context tracks it and *detached* once that association ends. Detaching an entity does not erase what was loaded. An ordinary scalar field, such as an order number fetched with the order row, remains readable. So does a collection that was fully loaded before detachment. What you lose is the ability to ask the old context to fetch anything that is still missing.

A *lazy* mapping allows related rows to be loaded on demand; it does not prevent a fetch plan or the persistence provider from loading them earlier. Hibernate represents a lazy collection with a wrapper that knows its owner and whether the contents have been loaded. Returning that wrapper from a getter is not necessarily a load. Iterating it or copying it into a list needs the contents and can trigger one. A *fetch plan* is the choice of which data to load for a particular operation, and how to load it.

```mermaid
flowchart TD
    A["Order query"] --> B["Order and unloaded lines"]
    B --> C{"Which read happens?"}
    C -->|Read order number| D["Return stored value"]
    C -->|Iterate lines| E{"Usable session?"}
    E -->|Yes| F["Load and iterate lines"]
    E -->|No| G["Throw LazyInitializationException"]
```

1. **Order query** reads the order row and makes it available to the caller.
2. **Order and unloaded lines** means the order number is present, but the collection wrapper does not yet contain the lines.
3. **Which read happens?** separates a read of existing Java state from a read that needs database state.
4. **Return stored value** follows the **Read order number** branch. That field requires no further query, even if the order is detached.
5. **Usable session?** follows the **Iterate lines** branch. Hibernate checks whether the wrapper can still ask its session to load the missing contents.
6. **Load and iterate lines** follows **Yes**. Hibernate initializes the wrapper, then iteration can proceed.
7. **Throw LazyInitializationException** follows **No**. An unloaded collection is not an empty collection, so Hibernate does not substitute an empty result.

A common cause is returning an entity from a transactional service and letting a later layer walk its associations. The same failure can happen in a scheduled job, on a different thread, or in a debugger that evaluates a collection after the session closes. Open Session in View helps only with supported web request processing. It does not grant an entity the ability to load itself wherever it goes.

**Key points**
- The lifetime of a persistence context is separate from the lifetime of a transaction.
- Detached entities retain loaded data but cannot fetch missing data through their old context.
- Identify the operation that needs the lazy contents, not just the getter that returns the wrapper.

## Make the Response Shape Explicit

Build the order detail endpoint with `org.springframework.boot:spring-boot-starter-webmvc`, `org.springframework.boot:spring-boot-starter-data-jpa`, and the PostgreSQL JDBC driver. Place the application's `@SpringBootApplication` class in `com.example` or `com.example.orders` so Boot can discover the components and entities below. Each public type shown here belongs in its own source file.

Start with two entities. `PurchaseOrder` owns the response we want to build. `OrderLine` holds the `order_id` foreign key, so its `order` field is the owning side of the database relationship. The `lines` collection on `PurchaseOrder` reads the relationship in the opposite direction. `@OrderBy("id ASC")` makes the response's line order deterministic.

```java
package com.example.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import jakarta.persistence.OrderBy;
import jakarta.persistence.Table;
import java.util.ArrayList;
import java.util.List;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {

    @Id
    private Long id;

    private String number;

    @OneToMany(mappedBy = "order", fetch = FetchType.LAZY)
    @OrderBy("id ASC")
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {
    }

    public Long getId() {
        return id;
    }

    public String getNumber() {
        return number;
    }

    public List<OrderLine> getLines() {
        return lines;
    }
}
```

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity
@Table(name = "order_line")
public class OrderLine {

    @Id
    private Long id;

    @Column(name = "product_code", nullable = false)
    private String productCode;

    private int quantity;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "order_id", nullable = false)
    private PurchaseOrder order;

    protected OrderLine() {
    }

    public String getProductCode() {
        return productCode;
    }

    public int getQuantity() {
        return quantity;
    }
}
```

Give the repository two ways to read the order. `findById`, inherited from `JpaRepository`, does not request the lines. The second method uses a *fetch join*: a query instruction to load an association as part of reading the root entity. Use a left join so that an existing order with zero lines still produces a result. An inner join would omit it.

```java
package com.example.orders;

import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface OrderRepository extends JpaRepository<PurchaseOrder, Long> {

    @Query("""
            select purchaseOrder
            from PurchaseOrder purchaseOrder
            left join fetch purchaseOrder.lines
            where purchaseOrder.id = :orderId
            """)
    Optional<PurchaseOrder> findDetailById(@Param("orderId") long orderId);
}
```

Here is the wrong boundary. The service has a transaction, but it returns a managed entity with an unloaded collection. The transaction ends before the controller hands that entity to the JSON writer. With Open Session in View disabled, the writer can fail when it inspects or iterates `lines`. Adding `@Transactional` to the controller method is not a dependable fix: normal MVC response conversion runs after that method returns too.

```java
package com.example.orders;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

@Service
class EntityOrderReader {

    private final OrderRepository orders;

    EntityOrderReader(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional(readOnly = true)
    public PurchaseOrder read(long orderId) {
        return orders.findById(orderId) // Leaves the lines unloaded.
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }
}

@RestController
public class EntityOrderController {

    private final EntityOrderReader reader;

    public EntityOrderController(EntityOrderReader reader) {
        this.reader = reader;
    }

    @GetMapping("/demo/entity-orders/{orderId}")
    public PurchaseOrder detail(@PathVariable("orderId") long orderId) {
        return reader.read(orderId);
    }
}
```

For the right boundary, return a data transfer object (DTO): a Java value that describes what crosses the service or HTTP boundary. This DTO contains strings, numbers, and a list of other DTO values. It does not contain an entity, a Hibernate collection, or a callback that could fetch data later.

```java
package com.example.orders;

import java.util.List;

public record OrderDetail(long id, String number, List<Line> lines) {

    public OrderDetail {
        lines = List.copyOf(lines);
    }

    public record Line(String productCode, int quantity) {
    }
}
```

```java
package com.example.orders;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class OrderDetailReader {

    private final OrderRepository orders;

    public OrderDetailReader(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional(readOnly = true)
    public OrderDetail read(long orderId) {
        PurchaseOrder order = orders.findDetailById(orderId)
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));

        var lines = order.getLines().stream() // Copy values before the transaction ends.
                .map(line -> new OrderDetail.Line(line.getProductCode(), line.getQuantity()))
                .toList();

        return new OrderDetail(order.getId(), order.getNumber(), lines);
    }
}
```

```java
package com.example.orders;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderDetailController {

    private final OrderDetailReader reader;

    public OrderDetailController(OrderDetailReader reader) {
        this.reader = reader;
    }

    @GetMapping("/orders/{orderId}")
    public OrderDetail detail(@PathVariable("orderId") long orderId) {
        return reader.read(orderId);
    }
}
```

```mermaid
flowchart LR
    A["Controller"] --> B["Transactional reader"]
    B --> C["Order and lines query"]
    C --> D["Copy response fields"]
    D --> E["Close transaction"]
    E --> F["Write DTO as JSON"]
```

1. **Controller** passes the order ID to the injected service. It does not walk the entity graph.
2. **Transactional reader** begins the read transaction when called through its Spring proxy. A proxy is a wrapper that runs extra behavior around a method call.
3. **Order and lines query** reads the order and the requested collection. The missing-order case returns a `404` rather than an empty order.
4. **Copy response fields** builds `OrderDetail` while database access is still available. The result contains only the values the caller is allowed to see.
5. **Close transaction** marks the point where the transaction ends and the service-owned persistence context is closed when Open Session in View is off.
6. **Write DTO as JSON** reads ordinary Java values. It no longer depends on Hibernate to finish the response.

The fetch join and the DTO solve different problems. The join controls how the database work is done. The DTO controls what is allowed to leave the service. For a single order with a bounded number of lines, the join is easy to reason about. If an order can have thousands of lines, returning all of them is still expensive; you may need a separate endpoint that returns only a page of lines.

**Key points**
- Use a fetch plan that matches the fields a particular endpoint needs.
- Copy values inside the service transaction rather than returning Hibernate-managed structures.
- A left fetch join preserves an existing order that has no lines.

## Under the Hood

At startup, Spring creates the repository proxy and the transaction-aware service proxy. An injected `EntityManager` used by Spring Data JPA is not a single Hibernate session shared by every HTTP request. Spring supplies a shared `EntityManager` proxy that resolves the actual target for the current transaction when a call is made. Hibernate builds mapping metadata in its `SessionFactory` at startup. The session and its per-entity state belong to individual units of work at run time.

### From the controller call to the JSON writer

The ordinary servlet MVC request in this example runs on one server thread. Spring tracks transaction resources for that thread through `TransactionSynchronizationManager`. For JPA, it binds an `EntityManagerHolder` under the `EntityManagerFactory` key. That binding lets repository code and transaction code find the same persistence context without passing it as a method argument.

This is the successful path with Open Session in View off and no enclosing transaction.

```mermaid
sequenceDiagram
    participant MVC as MVC
    participant CT as Controller
    participant TX as Tx proxy
    participant TM as JpaTransactionManager
    participant RD as Reader
    participant RP as Repository proxy
    participant JPA as JPA and Hibernate
    participant DB as PostgreSQL
    MVC->>CT: Invoke detail
    CT->>TX: Call read
    TX->>TM: Start transaction
    TM->>JPA: Create EntityManager and begin JPA transaction
    TM->>TM: Bind EntityManagerHolder to the thread
    TM-->>TX: Transaction ready
    TX->>RD: Invoke read
    RD->>RP: Call findDetailById
    RP->>JPA: Execute query using thread-bound EntityManager
    JPA->>DB: Select order and lines
    DB-->>JPA: Return joined rows
    JPA-->>RP: Return loaded order
    RP-->>RD: Return loaded order
    RD-->>TX: Return DTO
    TX->>TM: Commit transaction
    TM->>JPA: Commit JPA transaction
    TM->>TM: Unbind EntityManagerHolder
    TM->>JPA: Close EntityManager
    TM-->>TX: Commit and cleanup complete
    TX-->>CT: Return DTO
    CT-->>MVC: Return DTO
    MVC->>MVC: Write JSON
```

1. **MVC** invokes `OrderDetailController.detail`. **Controller** calls `read` through **Tx proxy**. `TransactionInterceptor` reads the method's transaction settings and delegates to the configured transaction manager.
2. **JpaTransactionManager** creates an `EntityManager`, begins the JPA transaction, then binds an `EntityManagerHolder` to the current thread under the factory key.
3. **Tx proxy** invokes `OrderDetailReader.read` on **Reader**, inside the established transaction.
4. **Reader** calls `findDetailById` through **Repository proxy**. The repository uses the shared `EntityManager` proxy, which resolves the thread-bound `EntityManager`.
5. Hibernate translates the fetch query to SQL and executes it through JDBC against **PostgreSQL**, joining `purchase_order` to `order_line` and filtering by order ID.
6. **PostgreSQL** returns joined rows. Order columns repeat for each matching line; an order with no lines has a row with null line columns.
7. Hibernate uses persistence-context identity to assemble one order instance and populate its collection. The repository returns the loaded order to **Reader**.
8. **Reader** copies the already-loaded fields and returns the DTO to **Tx proxy**.
9. **JpaTransactionManager** commits the JPA transaction, unbinds the holder it created, and closes the `EntityManager`.
10. **Tx proxy** returns the DTO to **Controller** after commit and cleanup. The controller then returns it to **MVC**.
11. **MVC** handles the response body through `RequestResponseBodyMethodProcessor`, which delegates to an HTTP message converter. Jackson writes the DTO without accessing Hibernate or PostgreSQL.

With the entity-returning version, `findById` calls `EntityManager.find` through Spring Data JPA's `SimpleJpaRepository`. For a fresh context and the mappings shown, the order row is loaded but the `lines` collection is not. Hibernate uses a `PersistentBag` wrapper for this non-indexed list. The wrapper tracks whether it is initialized and has a reference to its session while attached. The session also tracks collection state, including what collection is involved and which owner key identifies its rows.

Hibernate's `AbstractPersistentCollection` handles the initialization check used when an operation needs the contents. With a usable session, the wrapper can ask Hibernate to initialize it for the owner key. With no usable session and the normal settings used here, that path throws `LazyInitializationException`. In the broken endpoint, Jackson triggers the path while processing the entity, after the transaction proxy has already cleaned up. The server log may show the Hibernate exception as a cause inside a response-writing exception rather than as the top-level error.

### What Open Session in View changes

Spring Boot's servlet JPA configuration enables Open Session in View by default unless you turn it off or supply your own arrangement. In this JPA setup, the relevant class is Spring ORM's `OpenEntityManagerInViewInterceptor`, which Boot registers as a Spring MVC web request interceptor. It opens an `EntityManager` and binds its holder before the controller runs. It is a web interceptor, not a transaction interceptor.

When the controller calls a transactional service, `JpaTransactionManager` finds that existing holder. It starts a transaction using the same manager and commits it when the service finishes, but does not close the request-owned manager. This difference in ownership is why the broken endpoint can appear to work: the collection still has a usable session when Jackson inspects it.

When response conversion needs the lines, Hibernate can execute another select using that request-bound session. That select is outside the completed service transaction. The interceptor unbinds and closes the manager at request completion in the synchronous path. Keeping an `EntityManager` open does not, by itself, specify how long one physical JDBC connection is held. Connection acquisition and release are separate concerns. A late query still needs a connection when it runs, though, and cannot be assumed to share the earlier transaction's database view.

### See It Yourself

Put this in `application.yml` for a local run. The log category for Hibernate SQL shows statements, while the Spring JPA transaction category lets you place them relative to transaction startup and cleanup. Leave bind-value logging off unless you know it is safe to log the data.

```yaml
spring:
  jpa:
    open-in-view: false
logging:
  level:
    "org.hibernate.SQL": DEBUG
    "org.springframework.orm.jpa.JpaTransactionManager": DEBUG
```

Call both endpoints for an existing order. With Open Session in View off, the entity endpoint shows the order read followed by transaction completion and a response-writing failure. The DTO endpoint shows a joined select inside the transaction and no SQL required for response writing. Now restart **locally** with `--spring.jpa.open-in-view=true` and call the entity endpoint again. Look for the line select after the service transaction commits. To inspect the decision in a debugger, break in `AbstractPersistentCollection.initialize` when the writer first needs `lines`.

**Key points**
- The repository resolves the transaction's actual `EntityManager` when the call runs.
- The transaction proxy completes transaction cleanup before MVC converts the return value.
- Open Session in View extends the persistence context, not the service transaction.
- SQL and transaction logs together show whether a statement escaped the intended boundary.

## Production: Count Queries and Rows

Suppose a list endpoint loads 50 orders and serializes each order's lines. With no fetch plan and Open Session in View on, one select can load the orders and one additional select per unloaded collection can load the lines. This is the *N+1 problem*: one statement for the roots, plus up to one distinct follow-up for each root in this example. The same persistence context can avoid reloading a collection it already initialized, but order `42` and order `43` have different collections.

Disabling Open Session in View exposes lazy reads that occur after the service transaction. In this example, the failure still surfaces during JSON conversion. It does not guarantee good query counts. If you iterate those 50 lazy collections inside a transaction while mapping to DTOs, you can issue the same 51 statements there. The explicit boundary makes it easier to observe and test the work; it does not choose the fetch plan for you.

```mermaid
flowchart TD
    A["Choose response shape"] --> B{"Which endpoint?"}
    B -->|One bounded order| C["Fetch order and lines"]
    B -->|List summary| D["Select summary fields"]
    B -->|Page with lines| E["Page order IDs"]
    E --> F["Fetch details for page IDs"]
    C --> G["Return plain values"]
    D --> G
    F --> G
```

1. **Choose response shape** starts with what the client actually needs, rather than what the entity happens to expose.
2. **Which endpoint?** distinguishes three shapes because each has a different database cost.
3. **Fetch order and lines** follows **One bounded order**. A fetch join avoids the extra line select when the collection is reasonably small.
4. **Select summary fields** follows **List summary**. Read only the fields the list needs instead of loading line entities that the client will not see.
5. **Page order IDs** follows **Page with lines**. A page is a bounded slice of results; select IDs in a deterministic order before joining to anything that can multiply rows.
6. **Fetch details for page IDs** loads only the orders selected for that page. Restore the first query's order in the response because an `IN` predicate does not preserve the order of its inputs.
7. **Return plain values** is the common finish. None of these paths leaves fetching decisions to the JSON writer.

For the third branch, the following is the shape of a two-step SQL read for the example schema. The second statement uses an illustrative ID from the first result; application code binds the actual page IDs and skips the detail query for an empty page. This is not the SQL emitted by `findDetailById`.

```sql
select id
from purchase_order
order by id
limit 20;

select purchase_order.id, purchase_order.number,
       order_line.id, order_line.product_code, order_line.quantity
from purchase_order
left join order_line on order_line.order_id = purchase_order.id
where purchase_order.id in (42)
order by purchase_order.id, order_line.id;
```

Do not take the detail `join fetch` and add a page limit to it. A collection join expands one order into several SQL rows, while the limit you want is a count of orders. Hibernate can apply pagination in memory for collection fetch joins, reading far more than the page needs. In Hibernate 7.4, a paged collection fetch join can also silently return all rows if the same JPQL ran unpaged first. Page order IDs first, or page the orders without a collection fetch join and use batch fetching, which groups the loads for several collections into fewer selects.

A join is not a free replacement for a secondary query. Joining a wide order row to a large collection repeats the order columns across the result set and adds work for PostgreSQL, JDBC, and Hibernate. Joining multiple to-many associations can multiply those rows again. Check both statement count and result size. One statement that reads a huge result can cost more than two bounded statements.

Late reads also make failures harder to handle. Under load, small additional selects compete for connections with other requests. An endpoint may show a fast service timer and still deliver a slow HTTP response because the timer stopped before serialization. If writing fails after the response has been committed to the client, the server cannot replace it with a clean error response. And a read outside the service transaction can observe a change committed after the original read. Even within one PostgreSQL transaction at the usual `READ COMMITTED` level, separate statements can see different snapshots. If consistency across reads matters, design for it explicitly rather than assuming a long-lived session provides it.

**Key points**
- Moving a lazy loop into a service transaction does not remove N+1 queries.
- Measure the whole request, including serialization, and count rows as well as statements.
- Page root IDs before joining to a collection, or use batch fetching for a bounded set of roots.
- A request-scoped session does not provide a request-wide database snapshot.

## What Open Session in View Is NOT

```mermaid
flowchart TD
    A["What do you need?"] --> B["Transaction guarantees"]
    A --> C["Predictable SQL"]
    A --> D["Data beyond the request"]
    B --> E["Service transaction"]
    C --> F["Explicit fetch plan"]
    D --> G["Plain value or new read"]
```

1. **What do you need?** asks which problem you are trying to solve before you change the lifetime of the `EntityManager`.
2. **Transaction guarantees** lead to **Service transaction**. Atomic work and isolation come from a database transaction with a deliberately chosen boundary.
3. **Predictable SQL** leads to **Explicit fetch plan**. A query or mapping choice for the use case determines what is read, rather than whichever getter a view happens to call.
4. **Data beyond the request** leads to **Plain value or new read**. Pass already-materialized values, or pass an ID and let the receiving code make a fresh read in its own transaction.

### Not a request-wide transaction

The session can remain open on both sides of a service transaction without changing where it begins or commits. A read-only transaction setting applies to that transaction, not to the rest of the HTTP request. `readOnly = true` is a hint to Spring and the underlying resource; it is not an access-control rule or a statement-count limit. PostgreSQL rejects writes to ordinary application tables if the transaction is actually set to read-only.

### Not a fetch plan

Making an association globally `EAGER` is not the same as asking for a join in one query. Eager loading requires the association to be available, but Hibernate may fulfill that requirement using secondary selects. It also forces other use cases to pay for data they might never need. Keep the association lazy and ask for the lines explicitly where they are part of the response.

### Not a way to move entities across threads

Ordinary Spring JPA transaction resources are thread-bound. A task submitted to an executor does not inherit the caller's active transaction, and a Hibernate session is not safe to share between threads. For a job that needs the committed order later, pass its ID and read it in the job's own transaction. For a job that must use exactly the values you read, pass those values in a DTO instead. Those two choices are not equivalent if the order can change before the job runs.

**Key points**
- Open Session in View does not extend commit, rollback, or isolation guarantees.
- Neither an open session nor global eager loading tells you the SQL cost of an endpoint.
- Use IDs or plain values at thread and request boundaries, not lazy entity references.

## Putting It All Together

Use a request-level test for the boundary you care about. A repository test that runs inside a test transaction can keep `lines` loadable until its assertions finish. It can prove the mapping is readable, but not that the HTTP response is independent of the persistence context. Use a full application test with MVC response conversion, turn Open Session in View off, and do not apply `@Transactional` to the test itself.

```mermaid
flowchart LR
    A["Seed committed order"] --> B["Request detail"]
    B --> C["Finish service transaction"]
    C --> D["Serialize response"]
    D --> E["Assert status and lines"]
```

1. **Seed committed order** creates fixture rows before the request starts. They are visible without relying on a test-managed transaction.
2. **Request detail** calls the real MVC route and reaches the actual service proxy and repository.
3. **Finish service transaction** closes the service-owned persistence context because Open Session in View is off.
4. **Serialize response** exercises Jackson after that context is closed. If the endpoint leaked an unloaded collection, this is where the test can expose it.
5. **Assert status and lines** checks both successful response conversion and the line data the client actually needs. A successful status alone would not catch a response that simply omits the collection.

For a disposable local PostgreSQL database, load the fixture below. The schema covers only the two mappings in the lesson. Boot must point to the same database when you run the request. Use migrations rather than this fixture script to manage your application's real schema.

```sql
create table purchase_order (
    id bigint primary key,
    number varchar(255) not null
);

create table order_line (
    id bigint primary key,
    order_id bigint not null references purchase_order (id),
    product_code varchar(255) not null,
    quantity integer not null
);

create index order_line_order_id_idx on order_line (order_id);

insert into purchase_order (id, number) values (42, 'ORD-42');

insert into order_line (id, order_id, product_code, quantity)
values (101, 42, 'SKU-RED', 2), (102, 42, 'SKU-BLUE', 1);
```

```bash
curl --fail-with-body --silent --show-error http://localhost:8080/orders/42
```

```json
{
  "id": 42,
  "number": "ORD-42",
  "lines": [
    { "productCode": "SKU-RED", "quantity": 2 },
    { "productCode": "SKU-BLUE", "quantity": 1 }
  ]
}
```

The useful regression check is not only that order `42` succeeds. Add an order with no lines and assert `200` with `lines: []`; that protects the left join. Ask for a missing ID and assert `404`. Keep query-count verification separate from the JSON shape assertion so that you can distinguish a correctness failure from a performance regression. With this fixture and a fresh persistence context, expect one joined read for the detail endpoint, not a follow-up select for its lines.

For an existing application, disabling Open Session in View may expose valid dependencies in old server-rendered pages as well as accidental ones in JSON endpoints. Inventory those paths and replace implicit reads with response-building work in the service before switching the setting broadly. If you keep it enabled temporarily for legacy views, monitor the SQL that occurs during rendering and keep new API responses independent of it.

**Key points**
- Test writing the real response with Open Session in View off and no enclosing test transaction.
- Verify the empty-collection and missing-order cases as well as the successful detail read.
- Keep database work inside a deliberate service boundary and response writing independent of Hibernate.
