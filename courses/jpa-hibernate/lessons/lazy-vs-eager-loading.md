# Lazy vs Eager Loading

The order history page shows 30 order numbers and dates. You change the endpoint to return the same Java objects that the order detail page uses. The JSON looks right, but a request that used to read only order headers now also reads customers and line items.

You remove the extra fields from the response. The payload shrinks, but some of the additional SQL remains. The database work did not start when the JSON writer saw those fields. Hibernate had already loaded some of the related data while building the order objects.

You split the reads by purpose. History gets a small result containing only the fields it displays. Detail gets one order and its line items. You tell Hibernate which relationships the detail query needs, then turn the result into a response before leaving the transaction.

The useful question is no longer “Which setting makes this entity fast?” It is “Which data does this operation need, and when should the database read it?”

**Lazy loading defers reading related data until it is needed, while eager loading requires the related data to be available when the owner is loaded.**

## Start With the Read You Need

In Jakarta Persistence, commonly called JPA, an *entity* is a Java object with a persistent identity. An *association* is a mapped relationship between entities. A purchase order has one customer and many line items. Hibernate implements JPA: it turns query results into entities and follows their mappings to work out when and how to load associations.

A *fetch type* is the mapping’s policy for when an association should be available. JPA defaults `@ManyToOne` and `@OneToOne` to `EAGER`, and `@OneToMany` and `@ManyToMany` to `LAZY`. If you omit `fetch` from a `@ManyToOne`, you have asked for eager loading even if the only database column on the order is `customer_id`.

The two policies are asymmetric. `EAGER` is a requirement: the persistence provider must fetch the association eagerly. `LAZY` is a hint: the provider may still load the association sooner. Neither policy specifies how many SQL statements to execute. Hibernate can satisfy an eager association with a SQL join or with a separate select. A query can also explicitly fetch an association mapped as lazy.

A *fetch plan* is the set of associations a particular load brings into memory. Think about the fetch plan from the caller’s point of view. The history page needs neither a `Customer` entity nor an `OrderLine` entity. The detail page needs line items but not the customer’s profile. The two operations can share a mapping without sharing a fetch plan.

```mermaid
flowchart TD
    A["Order read"] --> B["History page"]
    A --> C["Detail page"]
    B --> D["Order number and date"]
    C --> E["One order and its lines"]
```

1. **Order read** is the request to retrieve purchase-order data; the caller determines which fields count as useful.
2. **History page** takes the first branch and needs a summary for each order it shows.
3. **Order number and date** is the entire history result for one order. There is no reason to build customer or line-item objects to produce it.
4. **Detail page** takes the second branch and looks up a single order by its ID.
5. **One order and its lines** includes the collection the detail response will read. The customer profile is still outside the fetch plan.

Lazy associations are a useful starting point when different callers need different data. That choice does not mean you should let every caller discover its fetch plan by wandering through an object graph. It means you can choose the plan at the query that knows the use case. An eager mapping can be reasonable for a small, bounded association that nearly every entity load needs, but measure the statements it produces before making it the default for every caller.

**Key points**
- To-one associations default to `EAGER`; to-many associations default to `LAZY`.
- `EAGER` requires loaded data, not a SQL join; `LAZY` permits deferral, not a guarantee of it.
- Start with the fields the operation returns, then choose what to load.

## Map for Reuse, Fetch for the Caller

Use three entity classes. `PurchaseOrder` deliberately maps both associations as lazy. The `customer_id` column records which customer owns the order; the `order_id` column on each line records which order contains it. The Java collection is the inverse view of that second relationship: `mappedBy = "order"` names the field on `OrderLine` that maps the foreign key.

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {

    @Id
    private Long id;

    @Column(name = "order_number", nullable = false)
    private String orderNumber;

    @Column(name = "ordered_on", nullable = false)
    private LocalDate orderedOn;

    @ManyToOne(fetch = FetchType.LAZY) // History does not need a customer entity.
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;

    @OneToMany(mappedBy = "order", fetch = FetchType.LAZY)
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {
    }

    public Long getId() {
        return id;
    }

    public String getOrderNumber() {
        return orderNumber;
    }

    public LocalDate getOrderedOn() {
        return orderedOn;
    }

    public Customer getCustomer() {
        return customer;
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
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "customers")
public class Customer {

    @Id
    private Long id;

    @Column(name = "display_name", nullable = false)
    private String displayName;

    protected Customer() {
    }

    public String getDisplayName() {
        return displayName;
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
@Table(name = "order_lines")
public class OrderLine {

    @Id
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY)
    @JoinColumn(name = "order_id", nullable = false)
    private PurchaseOrder order;

    @Column(name = "sku", nullable = false)
    private String sku;

    @Column(name = "quantity", nullable = false)
    private int quantity;

    protected OrderLine() {
    }

    public Long getId() {
        return id;
    }

    public String getSku() {
        return sku;
    }

    public int getQuantity() {
        return quantity;
    }
}
```

Use `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. These examples assume that migrations create the mapped tables and the data already exists. Set the web application’s persistence boundary explicitly in `application.yml`:

```yaml
spring:
  jpa:
    open-in-view: false
```

A *persistence context* is the set of managed entity instances and loading state associated with an `EntityManager`. In this application, a transactional service reads and maps entities while that context is open. The web layer receives result records rather than entities, so serializing a response does not require the context to stay open for the rest of the request.

For history, use a *projection*: a query result that contains only the requested fields rather than an entity. For detail, use a *fetch join*: a JPQL join that tells Hibernate to initialize an association from the query result. `LEFT JOIN FETCH` retains an order even when it has no lines. An inner fetch join would omit it.

```mermaid
flowchart TD
    A["OrderQueries"] --> B["History projection"]
    A --> C["Detail fetch join"]
    B --> D["OrderSummary list"]
    C --> E["Order with loaded lines"]
    E --> F["OrderDetail record"]
```

1. **OrderQueries** is the service boundary. It exposes one method for history and one for detail.
2. **History projection** selects the number and date directly instead of selecting `PurchaseOrder` entities.
3. **OrderSummary list** contains the resulting values. Its records hold no Hibernate references to initialize later.
4. **Detail fetch join** selects the requested order and includes the rows for its lines, if any.
5. **Order with loaded lines** is the managed result inside the service. The customer is not part of this query’s fetch plan.
6. **OrderDetail record** is built from scalar order and line values before the service returns. No managed object crosses the boundary.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalDate;
import java.util.Comparator;
import java.util.List;
import java.util.Optional;

@Service
public class OrderQueries {

    private final EntityManager entityManager;

    public OrderQueries(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<OrderSummary> recentOrders() {
        return entityManager.createQuery("""
                select orderRow.orderNumber, orderRow.orderedOn
                from PurchaseOrder orderRow
                order by orderRow.orderedOn desc, orderRow.id desc
                """, Object[].class)
                .setMaxResults(30)
                .getResultList()
                .stream()
                .map(row -> new OrderSummary((String) row[0], (LocalDate) row[1]))
                .toList();
    }

    @Transactional(readOnly = true)
    public Optional<OrderDetail> findDetail(long orderId) {
        return entityManager.createQuery("""
                select orderRow
                from PurchaseOrder orderRow
                left join fetch orderRow.lines
                where orderRow.id = :orderId
                """, PurchaseOrder.class)
                .setParameter("orderId", orderId)
                .getResultList()
                .stream()
                .findFirst()
                .map(OrderQueries::toDetail);
    }

    private static OrderDetail toDetail(PurchaseOrder order) {
        List<LineDetail> lines = order.getLines().stream()
                .sorted(Comparator.comparing(OrderLine::getId))
                .map(line -> new LineDetail(line.getSku(), line.getQuantity()))
                .toList();
        return new OrderDetail(order.getOrderNumber(), order.getOrderedOn(), lines);
    }

    public record OrderSummary(String orderNumber, LocalDate orderedOn) {
    }

    public record OrderDetail(String orderNumber, LocalDate orderedOn,
                              List<LineDetail> lines) {
    }

    public record LineDetail(String sku, int quantity) {
    }
}
```

History sorts by ID after date so that a tie on the date does not make the selection of 30 orders ambiguous. Detail sorts lines by ID so the response has a stable order without relying on the database’s row order. The detail method does not apply `setMaxResults(1)`: the ID predicate already limits the query to one order, and limiting rows is not the same as limiting orders when the join produces one row per line.

The methods are read-only because they do not change application data. That transaction setting is not a fetch strategy: changing it does not change which associations the queries request.

**Key points**
- Use scalar projections for results that do not need managed entities.
- Use `LEFT JOIN FETCH` to load an association while retaining owners that have no matching children.
- Build the response inside the transaction and return values, not lazy references.

## Under the Hood

Consider a different read for order `42`: load it by ID, then call `getLines().size()` inside the transaction. Assume a fresh persistence context, no matching data in a shared cache, no bytecode enhancement, and no special collection loading configuration. Those assumptions let you follow the ordinary lazy path without an earlier operation doing the work first.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Tx as Tx proxy
    participant TM as JpaTransactionManager
    participant Service as Target service
    participant EM as Shared EntityManager
    participant Session as Hibernate Session
    participant Bag as Lines wrapper
    participant DB as PostgreSQL
    Caller->>Tx: Invoke service method
    Tx->>TM: Request transaction
    TM->>Session: Begin through EntityTransaction
    Note over TM,Session: Spring binds the EntityManager to the current thread
    TM-->>Tx: Return transaction status
    Tx->>Service: Invoke target method
    Service->>EM: Find order 42
    EM->>Session: Delegate find to the bound EntityManager
    Session->>DB: Select order row
    DB-->>Session: Return row with customer ID
    Session-->>EM: Return managed order
    EM-->>Service: Return managed order
    Service->>Bag: Call size()
    Bag->>Session: Initialize lines
    Session->>DB: Select lines for order 42
    DB-->>Session: Return line rows
    Session->>Bag: Populate collection
    Session-->>Bag: Finish initialization
    Bag-->>Service: Return size
    Service-->>Tx: Return count
    Tx->>TM: Request commit
    TM->>Session: Commit through EntityTransaction
    Note over TM,Session: Spring unbinds the EntityManager from the current thread
    TM->>Session: Close the EntityManager created for this call
    TM-->>Tx: Finish transaction cleanup
    Tx-->>Caller: Return count
```

1. **Caller** invokes the service through **Tx proxy**. The transaction advice asks **JpaTransactionManager** for a transaction before invoking the target method.
2. With no existing transaction or context in this example, the manager obtains an `EntityManager`, begins the JPA transaction, and binds the `EntityManager` to the current thread. The underlying Hibernate **Session** implements `EntityManager` and owns the persistence context.
3. **Tx proxy** invokes the **Target service**. The service calls `find` on the injected **Shared EntityManager**, which delegates to the bound **Session**.
4. With no managed instance or cache hit for order `42`, **Session** queries **PostgreSQL**. The returned row includes the customer ID, not the customer's name.
5. **Session** returns the managed order through the shared reference. Its **Lines wrapper** is still uninitialized.
6. The service calls `size()` on **Lines wrapper**. Under the stated assumptions, the wrapper asks **Session** to initialize the collection, not to run a SQL `count(*)`.
7. **Session** selects the line rows for order `42`, resolves their entity identities, and populates the wrapper. The wrapper returns its size to the service. Subsequent reads of that initialized collection need not repeat the select.
8. The service returns the count to the transaction advice. The advice asks **JpaTransactionManager** to commit; the manager commits, unbinds, and closes the `EntityManager` it created for this call.
9. **Tx proxy** returns the count to **Caller**. The count cannot trigger a later entity load.

### What startup prepares

At application startup, Spring creates the `EntityManagerFactory`. Hibernate builds its `SessionFactory` and records the mappings for `PurchaseOrder`, `Customer`, and `OrderLine`. Those mappings say which columns hold scalar values, which column holds a foreign key, which side of the line relationship owns that key, and which associations are lazy. Hibernate prepares the mapping machinery; it does not build a managed `PurchaseOrder` instance for each row in the database.

Spring also applies transaction advice to the `OrderQueries` bean. That advice is code that wraps calls to the bean. At runtime, when the caller enters an advised method, `JpaTransactionManager` obtains or joins the transaction and makes the transaction’s `EntityManager` available on the calling thread. The injected `EntityManager` is a shared reference that delegates to the current transactional one. The singleton service does not keep one Hibernate session and reuse it across web requests.

### What each read changes

Hibernate tracks managed entity identity by `EntityKey`, which identifies the entity mapping and its ID. This bookkeeping is the *first-level cache*: within one persistence context, a second lookup of an already managed order by the same identity can reuse the same Java instance. A session also tracks collections by their mapped role and owner key; the lines for order `42` are not the same collection as the lines for order `43`.

With these ordinary, non-enhanced entity classes, a lazy to-one reference can be represented by a Hibernate proxy. A *proxy* is a stand-in object that can hold the target identifier without holding the target’s full state. For this mapping, handing back the customer reference does not require reading the customer’s name. Calling `getDisplayName()` on an uninitialized customer proxy normally does. Hibernate can reuse an already managed customer rather than issuing a new select.

The lazy collection uses a different stand-in. With the example’s unordered `List` mapping and Hibernate’s default bag semantics, Hibernate uses a `PersistentBag`. A *bag* is a collection that allows duplicates and does not have a persistent list index. `getLines()` simply hands back the wrapper. Operations that need its contents, such as ordinary iteration, ask the wrapper to initialize. The `ArrayList` field initializer is useful for a new Java object, but it does not tell you whether a collection on a loaded entity has been initialized.

For the detail query, the explicit `LEFT JOIN FETCH` changes that sequence. Hibernate translates the JPQL, the query language over entity types and fields, into SQL and executes it through JDBC, Java’s database access API. Conceptually, the SQL looks like this; actual aliases and selected column order can differ:

```sql
select orders.id, orders.order_number, orders.ordered_on, orders.customer_id,
       lines.id, lines.order_id, lines.sku, lines.quantity
from purchase_orders orders
left join order_lines lines on lines.order_id = orders.id
where orders.id = ?;
```

PostgreSQL returns one joined row per matching line, or one row with null line columns if there are no lines. Hibernate uses the repeated order ID to resolve one managed order instance, assembles the collection from the child rows, and removes duplicate root references from the entity result of the fetch join. Iterating `getLines()` to build `OrderDetail` does not then issue a separate line query. Removing duplicates in Java does not undo the bytes already transferred from PostgreSQL.

On this synchronous path, the request thread runs the service, the JDBC calls, the object assembly, and the record mapping. A lazy load is not background work. The caller waits at the operation that first needs the data. Do not pass a managed order to another thread and assume the transaction or persistence context follows it.

### See It Yourself

Temporarily add these logging levels to `application.yml` in a local environment. Bind logging can expose application values, so leave it off in shared environments unless you have a specific, controlled diagnostic need.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

With fixture data for order `42`, break before `getLines().size()` in a transactional service after finding the order by ID. Evaluate `org.hibernate.Hibernate.isInitialized(order.getLines())`, then step over `size()` and evaluate it again. For a fresh context on the ordinary path above, expect `false` before, a line select at `size()`, and `true` after. Disable automatic collection rendering in the debugger: expanding the collection can itself initialize it and move the select to a confusing point in the trace. Run the fetch-join query in a separate transaction and compare: the collection is already initialized when the query returns.

**Key points**
- Startup prepares entity mappings and transaction advice; runtime loads rows into a specific persistence context.
- A to-one proxy and a collection wrapper both support deferral, but they track different things.
- A fetch join initializes the collection during result assembly, not on first iteration.
- Inspect SQL from a fresh context so earlier loads do not hide the behavior you want to measure.

## Where It Costs You in Production

Deferring association loads can reduce the work of the initial read. It can make a list expensive to finish. The *N+1 query pattern* occurs when one query loads `N` root objects and a loop triggers one more query per root. For example, suppose the history page adds a line count. If it loads 30 `PurchaseOrder` entities and calls `getLines().size()` on 30 uninitialized collections, the unbatched path can issue 31 statements. The application also builds every line entity just to compute a count.

```mermaid
flowchart TD
    A["Need line counts for history"] --> B["Load 30 orders"]
    B --> C["Call size for each order"]
    C --> D["Up to 30 line selects"]
    A --> E["Page order IDs"]
    E --> F["Count lines by order ID"]
    F --> G["Merge counts into page"]
```

1. **Need line counts for history** is the requirement: one number per displayed order, not a set of line entities.
2. **Load 30 orders** begins the entity-based approach with one query for the page.
3. **Call size for each order** visits the collection on each of those entities.
4. **Up to 30 line selects** follow on the ordinary unbatched path if those collections were not already loaded. Each select reads line rows rather than just returning a count.
5. **Page order IDs** is the alternative: first choose the displayed orders with the same limit and stable sort as the history query.
6. **Count lines by order ID** asks the database to group and count rows only for the selected IDs. It does not build line entities.
7. **Merge counts into page** preserves the order of the original page and assigns zero to an ID absent from the grouped result.

Here is the expensive version. The code runs inside a transaction, so it succeeds in development. That is why it is easy to miss.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;

@Service
public class EntityLoopCounts {

    private final EntityManager entityManager;

    public EntityLoopCounts(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<Integer> recentLineCounts() {
        return entityManager.createQuery("""
                select orderRow
                from PurchaseOrder orderRow
                order by orderRow.orderedOn desc, orderRow.id desc
                """, PurchaseOrder.class)
                .setMaxResults(30)
                .getResultList()
                .stream()
                .map(order -> order.getLines().size()) // May load all lines for this order.
                .toList();
    }
}
```

For the same result, page the IDs and aggregate in PostgreSQL. An *aggregate* computes one value from multiple rows; here `count` returns one total for each order ID that has lines.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

@Service
public class GroupedLineCounts {

    private final EntityManager entityManager;

    public GroupedLineCounts(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<Long> recentLineCounts() {
        List<Long> orderIds = entityManager.createQuery("""
                select orderRow.id
                from PurchaseOrder orderRow
                order by orderRow.orderedOn desc, orderRow.id desc
                """, Long.class)
                .setMaxResults(30)
                .getResultList();

        if (orderIds.isEmpty()) {
            return List.of();
        }

        List<Object[]> rows = entityManager.createQuery("""
                select line.order.id, count(line)
                from OrderLine line
                where line.order.id in :orderIds
                group by line.order.id
                """, Object[].class)
                .setParameter("orderIds", orderIds)
                .getResultList(); // Count matches without loading line entities.

        Map<Long, Long> counts = new HashMap<>();
        for (Object[] row : rows) {
            counts.put((Long) row[0], (Long) row[1]);
        }
        return orderIds.stream()
                .map(orderId -> counts.getOrDefault(orderId, 0L))
                .toList();
    }
}
```

That is two queries for a nonempty page, one for an empty page. It does not mean the count query is free: the database still has to find and count the matching rows. Check that `order_lines.order_id` has an appropriate index. Also decide whether the two statements must see exactly the same data. At PostgreSQL’s default Read Committed isolation, they can see different snapshots of committed data. A line inserted between the statements can appear in the count. If a single snapshot is a requirement, use a single statement or choose transaction isolation deliberately.

Do not fix the entity loop by changing `lines` to `EAGER`. That makes line loading mandatory even for a use case that never needs lines, and it does not demand a single SQL statement. Repeated selects extend the time a request occupies a database connection. Under concurrent traffic, the connection pool can fill and requests begin waiting before they can run even their first query.

Do not fix a paged list by adding a collection fetch join to the same query and assuming the page limit bounds database work. A collection fetch join can produce multiple SQL rows per order. A left fetch join also produces one row for a matching order with no lines. In Hibernate ORM 7.4, a paged collection fetch join can silently return all rows if the same JPQL ran unpaged first. Page order IDs, then fetch the requested associations for those IDs and restore page order, or use *batch fetching*, which groups initialization of several lazy associations into fewer selects. For a single order with a very large line collection, even the detail query above can do too much work. Make the lines a separately paged result when the caller does not need them all at once.

**Key points**
- Count rows in the database when the response needs a count rather than entities.
- Check database work and connection hold time under concurrent load, not just endpoint latency on a laptop.
- Do not put a collection fetch join and a root page limit on the same query.
- Set bounds on both the number of roots and the size of the collections you return.

## What Lazy vs Eager Loading Is NOT

```mermaid
flowchart TD
    A["Review a read path"] --> B["When data is available"]
    A --> C["How SQL retrieves it"]
    A --> D["Where loading is allowed"]
    B --> E["Fetch type"]
    C --> F["Query and loader"]
    D --> G["Open persistence context"]
```

1. **Review a read path** means checking three different decisions before approving the code.
2. **When data is available** asks whether the related data is required during the original load or may be deferred.
3. **Fetch type** answers that question at mapping level. A query can explicitly fetch data that the mapping permits Hibernate to defer.
4. **How SQL retrieves it** asks whether the operation uses a join, a secondary select, or no additional SQL because the data is already loaded.
5. **Query and loader** determine that statement shape. The mapping’s fetch type is an input, not the whole answer.
6. **Where loading is allowed** asks whether an operation that needs unloaded state can still reach its persistence context.
7. **Open persistence context** supplies the loading machinery in the configuration used here. Returning an entity reference from a service does not keep that context open.

### Not a Choice Between One Query and Two

A lazy association fetched explicitly may come back in the same SQL statement as the root. An eager association that a query does not join may need a secondary select before the entity result is returned. The same eager mapping can therefore produce different SQL for an ID lookup and for a query that returns a list. Read the SQL for the actual entry point rather than inferring statement count from an annotation.

The reverse mistake is treating one statement as proof of a cheap read. If a fetch join repeats an order header across thousands of line rows, that one statement can transfer more data than two well-bounded queries. Choose a plan that bounds rows and bytes as well as round trips.

### Not Permission to Read a Detached Entity as If It Were Managed

A *detached entity* is an entity instance that is no longer managed by a persistence context. Its already loaded values are still Java values. An uninitialized association is different: it still needs a loader. With Open Session in View disabled and no surrounding transaction, the following service method returns such an entity, then the caller asks for lines after the persistence context has closed.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.Objects;

@Service
public class DetachedOrderRead {

    private final EntityManager entityManager;

    public DetachedOrderRead(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public PurchaseOrder load(long orderId) {
        return Objects.requireNonNull(entityManager.find(PurchaseOrder.class, orderId));
    }

    public static int countAfterReturn(PurchaseOrder order) {
        return order.getLines().size(); // Fails if the detached collection is uninitialized.
    }
}
```

For an existing order with unloaded lines, calling `countAfterReturn` after an external call to `load` has completed can raise Hibernate’s `LazyInitializationException`. The exception tells you the loading decision happened too late. Use `OrderQueries.findDetail` when the response needs line contents, or a count query when it needs only the total. Opening the persistence context through view rendering can postpone the failure, but it lets the renderer decide what SQL runs after the service’s transaction has ended.

### Not a Response-Field Policy

`LAZY` does not mean “hide the customer,” and `EAGER` does not mean “include the customer.” If a JSON serializer or a logging routine walks a getter that needs unloaded state, it can trigger a load while the context is open or fail after it closes. Conversely, a customer may already be loaded and still have no place in the response. Use a result type such as `OrderDetail` to say which fields cross the boundary. Keep that contract separate from how Hibernate retrieves them.

**Key points**
- Fetch timing, SQL shape, and the persistence-context boundary are separate decisions.
- Fix late access by choosing and reading the required data at the service boundary.
- Use response types to control which fields leave the application.

## Putting It All Together

Start a read-path review with the fields the caller needs and the largest result the caller can request. For history, the limit is 30 headers and the shape is two scalar fields per header. For detail, the root is one order, but the collection still needs its own size assumption. Write both bounds down; “one order” says nothing about how many rows its lines add.

```mermaid
flowchart TD
    A["Name the result and its bounds"] --> B["Choose a query shape"]
    B --> C["Read and map in the service"]
    C --> D["Measure SQL and rows"]
    D --> E["Check the response boundary"]
```

1. **Name the result and its bounds** means listing the needed fields and setting limits on roots and children.
2. **Choose a query shape** means projecting header fields, fetching lines for a bounded detail read, or aggregating counts without returning the lines.
3. **Read and map in the service** means materializing the complete response before the transaction completes.
4. **Measure SQL and rows** means checking both the number of statements and the volume they return on representative data.
5. **Check the response boundary** means verifying that only values cross it and that rendering the result issues no SQL.

When you verify the history path, seed orders with different line counts and give some of them the same order date. Check that the ID sort breaks ties and that the projection reads no customer or line data. Then run detail for an order with no lines, one with several, and a missing ID. Those cases distinguish an empty collection from a missing order and catch an accidental switch from a left join to an inner join.

Finally, repeat the checks with a fresh persistence context and with realistic order sizes. A test that previously loaded the same orders can hide lazy selects. A fixture with one line per order can hide the cost of a join. For history, the success condition is that adding more lines to an order does not add work to the header projection. For detail, it is that the explicitly requested lines are available during mapping and that nothing tries to fetch more data during rendering.

**Key points**
- Review fetch plans per operation, not per entity in isolation.
- Verify empty, ordinary, and large results with a fresh persistence context.
- Measure statement count and row volume, then verify that response rendering issues no SQL.
