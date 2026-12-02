# Fetch Joins and Entity Graphs

The order support screen used to show an order number. Now it needs the customer’s name and every line item. You add two getter calls to the code that builds the response, and the screen looks right in development.

Then an agent opens 50 orders at once. The first SQL statement reads the orders, but each call that inspects an order’s line items can issue another statement. That is *lazy loading*: Hibernate waits until you access a relationship before loading it. One query for the orders plus one for each order’s lines is the *N+1 problem*.

You try making the relationships eager, meaning Hibernate must load them with the order rather than wait for access. That changes the default fetch behavior for reads that return order entities, including the summary read if it still loads orders as entities. It does not affect a query that selects only scalar values. It also does not guarantee a single SQL statement.

Instead, you keep the mappings lazy and put the loading decision on the detail query. The detail screen gets its customer and lines before the database transaction closes. The summary screen keeps its cheaper read. Now you can inspect the cost of each operation separately.

**A fetch join names a relationship to load in the query itself, while an entity graph names the attributes to load separately from the query; both let you choose what to fetch for a particular read.**

## Choose What to Load

A *fetch plan* is the set of attributes you want available when a read returns. Start with what the caller will actually use. An order detail needs `customer` and `lines`; a summary that shows only the order ID needs neither. Leave `lines` lazy in the mapping so the summary doesn’t pay for the detail screen.

```mermaid
flowchart TD
    A["Order request"] --> B{"Need line items?"}
    B -->|No| C["Read without fetching lines"]
    B -->|Yes| D["Choose an order detail fetch plan"]
    D --> E["Read customer and lines in the transaction"]
```

1. The **Order request** identifies the operation, not just the entity type.
2. **Need line items?** asks whether the response will actually read the collection.
3. If not, **Read without fetching lines** keeps the collection out of this read.
4. If so, **Choose an order detail fetch plan** names both relationships the detail view needs.
5. **Read customer and lines in the transaction** makes the data available where you build the response, while Hibernate can still access the database if needed.

JPQL, the Jakarta Persistence Query Language, queries entities and their attributes rather than tables and columns. A regular JPQL join can help decide *which orders match*. It does not, by itself, require Hibernate to initialize the joined relationship on each returned order. Adding `fetch` tells Hibernate to use the join to load that relationship too. *Initialized* means Hibernate has loaded its contents, including the fact that a collection is empty.

The join type still matters. `join fetch ord.lines` excludes orders with no lines because an inner join requires a match. `left join fetch ord.lines` keeps those orders. The detail screen needs to show an order even if it has no lines, so the collection uses a left join. The customer uses an inner join because the schema requires every order to have one.

An entity graph describes what to load without writing those joins into JPQL. That makes it useful when the query is already clear, such as a repository method that looks up an order by ID. The trade-off is that a graph specifies the attributes you need, not the exact SQL or statement count. Inspect the SQL when that difference matters.

**Key points**
- Keep a relationship lazy by default when some reads do not need it.
- A regular join can filter results; a fetch join also loads a relationship.
- Use a left fetch join when a root entity must survive an empty relationship.

## Build Both Fetch Plans

The example has three entities: a customer, a purchase order, and an order line. An order points to one required customer and has zero or more lines. Each line holds the order’s foreign key, the database column that references the order. Put each public type in its own file under `com.example.orders`. Use Boot’s `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver.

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

    protected Customer() {}

    public String getDisplayName() {
        return displayName;
    }
}
```

```java
package com.example.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;
import java.util.ArrayList;
import java.util.List;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {
    @Id
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;

    @OneToMany(mappedBy = "purchaseOrder", fetch = FetchType.LAZY)
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {}

    public Long getId() {
        return id;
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

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "order_id", nullable = false)
    private PurchaseOrder purchaseOrder;

    @Column(nullable = false)
    private String sku;

    protected OrderLine() {}

    public Long getId() {
        return id;
    }

    public String getSku() {
        return sku;
    }
}
```

Keep the two detail reads side by side while learning. In application code, you would usually pick one. `findDetailWithJoins` spells out the joins. `findDetailById` is a *derived query*: Spring Data reads `ById` as a predicate on the `id` attribute. The graph adds loading instructions without changing that predicate.

```java
package com.example.orders;

import java.util.Optional;
import org.springframework.data.jpa.repository.EntityGraph;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface OrderRepository extends JpaRepository<PurchaseOrder, Long> {
    @Query("""
            select ord
            from PurchaseOrder ord
            join fetch ord.customer
            left join fetch ord.lines
            where ord.id = :orderId
            """) // The left join keeps an order with no lines.
    Optional<PurchaseOrder> findDetailWithJoins(@Param("orderId") long orderId);

    @EntityGraph(
            type = EntityGraph.EntityGraphType.FETCH,
            attributePaths = {"customer", "lines"}) // Name the attributes, not SQL joins.
    Optional<PurchaseOrder> findDetailById(Long orderId);
}
```

A `FETCH` graph treats listed attributes as eager and unlisted attributes as lazy under the graph’s rules. A `LOAD` graph also treats listed attributes as eager, but unlisted ones keep their mapped or default fetch behavior. Neither is a guarantee that Hibernate will read *only* the listed attributes: the provider may fetch additional state, and an already initialized relationship does not become lazy again. When you name a relationship without a nested graph, the target’s default fetch graph applies; naming `lines` does not mean “fetch every relationship reachable from a line.”

```mermaid
flowchart TD
    A["Fetch join method"] --> C["Query with explicit joins"]
    B["Entity graph method"] --> D["Query with a graph hint"]
    C --> E["Managed order with customer and lines"]
    D --> E
    E --> F["Order detail value"]
```

1. The **Fetch join method** runs a **Query with explicit joins**, giving Hibernate the join types and fetch targets in JPQL.
2. The **Entity graph method** runs a **Query with a graph hint**, an instruction attached to the query rather than written into its text.
3. The **Query with explicit joins** assembles a **Managed order with customer and lines** from the joined results. A managed order is one Hibernate is tracking in the current persistence context.
4. The **Query with a graph hint** provides the same **Managed order with customer and lines** for this read. The graph does not prescribe how Hibernate obtains them.
5. The service turns the **Managed order with customer and lines** into an **Order detail value** so the caller gets data rather than persistence objects.

Use a data transfer object, or DTO, to carry the result out of the service. The DTO contains ordinary values, not Hibernate-managed relationships. Sort the lines by ID when building it: this mapping does not define a persistent line order.

```java
package com.example.orders;

import java.util.Comparator;
import java.util.List;

public record OrderDetail(long id, String customerName, List<Line> lines) {
    public record Line(long id, String sku) {}

    static OrderDetail from(PurchaseOrder order) {
        List<Line> detailLines = order.getLines().stream()
                .sorted(Comparator.comparing(OrderLine::getId))
                .map(line -> new Line(line.getId(), line.getSku()))
                .toList();

        return new OrderDetail(
                order.getId(), order.getCustomer().getDisplayName(), detailLines);
    }
}
```

```java
package com.example.orders;

import java.util.NoSuchElementException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(readOnly = true)
public class OrderReader {
    private final OrderRepository orders;

    public OrderReader(OrderRepository orders) {
        this.orders = orders;
    }

    public OrderDetail detailWithFetchJoin(long orderId) {
        PurchaseOrder order = orders.findDetailWithJoins(orderId)
                .orElseThrow(() -> new NoSuchElementException("Order " + orderId));
        return OrderDetail.from(order); // Read entity state before the transaction ends.
    }

    public OrderDetail detailWithGraph(long orderId) {
        PurchaseOrder order = orders.findDetailById(orderId)
                .orElseThrow(() -> new NoSuchElementException("Order " + orderId));
        return OrderDetail.from(order);
    }
}
```

**Key points**
- Choose explicit fetch joins when join type and placement are part of the query design.
- Choose a graph when you want the loading instructions separate from the selection query.
- Map the fetched entities to response values inside the service transaction.

## Under the Hood

At startup, Hibernate builds its mapping metadata while bootstrapping the `EntityManagerFactory`: how to identify an order, where to find its customer foreign key, and which column links lines back to it. Spring Data’s `JpaRepositoryFactory` builds the repository proxy, an object that routes interface calls to repository implementations or queries. With normal eager repository initialization, Spring Data resolves the methods at startup. It can validate the declared JPQL without reading any order rows.

The fetch decision takes effect at runtime. The sequence below assumes a synchronous caller enters `OrderReader` through Spring’s transaction proxy with no existing transaction and no `EntityManager` already bound to the thread. JDBC is the Java database API Hibernate uses to execute SQL and read tabular results.

```mermaid
sequenceDiagram
    participant App as Caller
    participant Spring as Spring
    participant ORM as Hibernate
    participant Driver as JDBC
    participant DB as Postgres
    App->>Spring: Call order detail
    Spring->>ORM: Begin transaction
    Spring->>ORM: Run query with fetch plan
    ORM->>Driver: Prepare and bind SQL
    Driver->>DB: Execute SQL
    DB-->>Driver: Return joined rows
    Driver-->>ORM: Read result rows
    ORM-->>Spring: Return managed order
    Spring->>ORM: Finish transaction
    Spring-->>App: Return order detail
```

1. **Caller** calls **Spring** through the `OrderReader` proxy. The proxy sees `@Transactional` before the service invokes the repository.
2. **Spring** uses `JpaTransactionManager` to begin the transaction and associate an `EntityManager` with the current thread. Hibernate’s `Session` interface extends Jakarta Persistence’s `EntityManager` interface. Its persistence context tracks the entities loaded during this unit of work.
3. **Spring** runs the repository query against Hibernate. The declared JPQL carries `join fetch` in its text. For the graph method, Spring Data resolves the attribute paths into a Jakarta Persistence `EntityGraph` and applies the `jakarta.persistence.fetchgraph` query hint.
4. **Hibernate** plans the SQL. Its semantic query model represents the query in terms of entities and attributes; its SQL tree represents tables and joins. A fetch join is already explicit in the query model. A graph is a separate input to fetch planning. When Hibernate uses joins for this graph, it prepares a statement with the same relevant joins as the JPQL example and binds the order ID.
5. **JDBC** sends the statement and parameter to **Postgres**. The database executes SQL. It has no knowledge of a Hibernate session or an entity graph.
6. **Postgres** returns joined rows to **JDBC**. An order with two lines produces two rows with repeated order and customer columns. An order with no lines produces one row with null line columns because of the left join.
7. **JDBC** exposes the rows to **Hibernate** through a `ResultSet`. Hibernate uses the persistence context as an identity map: an `EntityKey` identifies a managed entity by its mapped identity, so repeated rows reuse the same order instance. Hibernate adds each line to the collection; a null line ID means there is no line to add.
8. **Hibernate** returns the managed order to **Spring**. For this single-root fetch join, Hibernate removes duplicate root references from the Java result. That does not remove any SQL rows from the transfer. The service reads the initialized relationships and builds `OrderDetail` on the same thread.
9. **Spring** finishes the transaction with **Hibernate** and closes the `EntityManager` it opened for this call. Hibernate does not start a separate thread to fetch each relationship.
10. **Spring** returns the order detail to **Caller**. Reading the DTO cannot cause another Hibernate query because it contains no entity references.

Here is the relevant SQL shape for the explicit fetch join. Hibernate’s generated aliases and column order can differ. The `?` is the JDBC parameter for the order ID.

```sql
select ord.id, buyer.id, buyer.display_name,
       line.id, line.order_id, line.sku
from purchase_orders ord
join customers buyer on buyer.id = ord.customer_id
left join order_lines line on line.order_id = ord.id
where ord.id = ?
```

The useful distinction is between the result at each layer. PostgreSQL returns rows. Hibernate reconstructs entities and collections from those rows. Your service returns a detail value. Seeing one order in Java tells you nothing about how many rows the database sent to build it.

### See It Yourself

Create this fixture in a scratch PostgreSQL database before starting the application. Order `101` has two lines; order `102` has none. That pair tests both the repeated-row and empty-collection cases.

```sql
create table customers (
    id bigint primary key,
    display_name varchar(255) not null
);

create table purchase_orders (
    id bigint primary key,
    customer_id bigint not null references customers (id)
);

create table order_lines (
    id bigint primary key,
    order_id bigint not null references purchase_orders (id),
    sku varchar(255) not null
);

insert into customers (id, display_name) values (7, 'Riley Chen');

insert into purchase_orders (id, customer_id)
values (101, 7), (102, 7), (103, 7);

insert into order_lines (id, order_id, sku)
values (1001, 101, 'PEN'), (1002, 101, 'NOTEBOOK'), (1003, 103, 'PEN');
```

Add these settings to your local `application.yml` alongside the datasource configuration. Disabling Open Session in View keeps Boot from holding a persistence context open across the web request after the service returns. Bind logging shows parameter values; use it locally, not as a default in production.

```yaml
spring:
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
    properties:
      "hibernate.query.fail_on_pagination_over_collection_fetch": true
logging:
  level:
    "org.hibernate.SQL": DEBUG
    "org.hibernate.orm.jdbc.bind": TRACE
```

Call each detail method for `101` in a separate transaction. Set a breakpoint on `OrderDetail.from(order)` in the service. Before stepping over it, find the select and the bound ID in the log. Step over it and check whether reading the customer name and iterating the lines caused any further selects. Repeat for `102` to verify that the order is present with an empty list. Use fresh transactions so a previous read cannot initialize the relationships you are trying to observe.

**Key points**
- Startup resolves mappings and repository methods; execution applies the fetch plan to a particular query.
- One managed order can represent many SQL rows.
- Check the SQL before and during DTO mapping to see where database work happens.

## Keep Row Counts Bounded

A fetch join trades extra statements for a potentially wider and longer result. One order with 40 lines produces 40 rows. If you also join a sibling collection with 15 notes, the database can produce 600 rows for that order: each line pairs with each note. The application only needed 40 lines and 15 notes. Under load, the duplicated data consumes database work, network bandwidth, and application CPU while the request holds a connection.

Hibernate can also reject a query that simultaneously join-fetches multiple *bags*. A bag is a collection that allows duplicate elements and does not give them a persistent position; an unindexed `List` such as `lines` can have this mapping. Changing two bags to sets may avoid that exception, but it does not stop the database from pairing the rows. For high-fan-out collections, fetch one collection per query for a bounded set of orders, or consider batch fetching, which loads collections for multiple orders in a secondary select.

Pagination has a different problem: the caller asks for a number of **orders**, while the joined SQL result contains a row for each **order-line pair**. A row limit could cut an order’s collection in half. Hibernate may instead read the matching result and apply pagination in memory. In Hibernate ORM 7.4, a paged collection fetch join can also silently return all matching orders if the same JPQL ran unpaged first. The fail-on-pagination setting helps catch cases Hibernate detects; do not rely on it to make this query shape safe.

```mermaid
flowchart TD
    R["Order page request"] --> F["Limit a collection fetch"]
    F --> M["Hibernate may read all matching rows"]
    R --> I["Limit ordered order IDs"]
    I --> D{"Any IDs?"}
    D -->|No| E["Return an empty list"]
    D -->|Yes| G["Fetch customer and lines for those IDs"]
    G --> O["Restore ID order and build details"]
```

1. An **Order page request** asks for a bounded number of orders, not a bounded number of joined rows.
2. If you **Limit a collection fetch**, the limit and the collection assembly compete over the same query result.
3. **Hibernate may read all matching rows** because it needs complete collections and cannot simply cut off the joined rows at the requested order count.
4. Instead, **Limit ordered order IDs** in a query with one row per order. The database can limit that result without splitting a collection.
5. **Any IDs?** checks whether the first query found anything on this page.
6. If not, **Return an empty list** without issuing a second query.
7. If so, **Fetch customer and lines for those IDs** without pagination on the fetch query.
8. **Restore ID order and build details** uses the first query’s ordering. The second query’s `IN` predicate tests membership; it does not specify order.

Here is the unsafe combination. `setMaxResults` looks like a bound on the work, but this query does not offer that guarantee.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import java.util.List;

public final class UnsafeOrderPaging {
    private UnsafeOrderPaging() {}

    public static List<PurchaseOrder> fetch(EntityManager entityManager, int size) {
        return entityManager.createQuery("""
                        select ord
                        from PurchaseOrder ord
                        left join fetch ord.lines
                        order by ord.id
                        """, PurchaseOrder.class)
                .setMaxResults(size) // Wrong: the query fetches a collection.
                .getResultList();
    }
}
```

Put `Pageable`, Spring Data’s offset-and-size argument, on the ID query instead. The return type is a `List`, so Spring Data does not need the total-count query it would use to populate a `Page`. The second query has no `Pageable` argument and fetches one collection for the selected IDs.

```java
package com.example.orders;

import java.util.Collection;
import java.util.List;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.Repository;
import org.springframework.data.repository.query.Param;

public interface OrderPageRepository extends Repository<PurchaseOrder, Long> {
    @Query("""
            select ord.id
            from PurchaseOrder ord
            order by ord.id
            """)
    List<Long> findPageOfIds(Pageable pageable); // Limit one row per order.

    @Query("""
            select ord
            from PurchaseOrder ord
            join fetch ord.customer
            left join fetch ord.lines
            where ord.id in :ids
            """)
    List<PurchaseOrder> findDetailsForIds(@Param("ids") Collection<Long> ids);
}
```

```java
package com.example.orders;

import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.stream.Collectors;
import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderPageReader {
    private final OrderPageRepository orders;

    public OrderPageReader(OrderPageRepository orders) {
        this.orders = orders;
    }

    @Transactional(readOnly = true)
    public List<OrderDetail> readPage(int pageNumber, int pageSize) {
        if (pageNumber < 0 || pageSize < 1 || pageSize > 50) {
            throw new IllegalArgumentException("Use a nonnegative page and a size of 1 to 50");
        }

        List<Long> ids = orders.findPageOfIds(PageRequest.of(pageNumber, pageSize));
        if (ids.isEmpty()) {
            return List.of();
        }

        Map<Long, PurchaseOrder> byId = orders.findDetailsForIds(ids).stream()
                .collect(Collectors.toMap(PurchaseOrder::getId, order -> order));

        return ids.stream() // Keep the order from the ID query.
                .map(byId::get)
                .filter(Objects::nonNull)
                .map(OrderDetail::from)
                .toList();
    }
}
```

This design buys a bound on the number of orders at the cost of a second statement for a nonempty page. It does not bound the number of lines per order. If one order can have thousands of lines, give the caller a separate way to page those lines rather than returning them all on the order page.

Two statements also mean two chances to observe concurrent changes. Under PostgreSQL’s default `READ COMMITTED` isolation, each statement can see a different snapshot of committed data. For example, if a selected order is deleted before the second query, this service skips it and returns a shorter page. If that is not acceptable, choose and test a transaction isolation level that gives both statements the same snapshot.

**Key points**
- Count joined rows, not just Java objects or SQL statements.
- Apply pagination to order IDs, then fetch the required relationships for those IDs.
- A page-size cap bounds orders, not their total child rows.
- Decide how a two-statement read should handle concurrent changes.

## What Fetch Joins and Entity Graphs Are NOT

```mermaid
flowchart TD
    A["Fetch plan"] --> B["Loads mapped relationships"]
    A --> C["Not a field selection"]
    A --> D["Not a collection filter"]
    A --> E["Not a transaction boundary"]
```

1. A **Fetch plan** **Loads mapped relationships** so application code can read the requested state.
2. **Not a field selection** means fetching entities is different from selecting only the values a response needs.
3. **Not a collection filter** means choosing which orders match does not redefine what belongs in their fetched collections.
4. **Not a transaction boundary** means loading some paths now does not keep the persistence context available later.

### Not a Projection

A scalar or DTO projection can select just the values the response needs without loading whole entities. If the summary needs an order ID and customer name, the following JPQL selects just those two values per result row. It has a regular join to reach `displayName`; it does not fetch `customer` as an entity or load `lines`. An entity graph is not a substitute for this when controlling the selected columns is the point.

```text
select ord.id, buyer.displayName
from PurchaseOrder ord
join ord.customer buyer
order by ord.id
```

### Not a Collection Filter

Suppose support asks for all orders containing `PEN`, with **every line** shown for each matching order. Hibernate Query Language, or HQL, extends JPQL and permits an alias on a fetch join. That makes the following mistake possible. In a fresh persistence context, the query can initialize order `101` with only `PEN`, because the `NOTEBOOK` row never reaches Hibernate.

```text
select ord
from PurchaseOrder ord
join fetch ord.lines line
where line.sku = :sku
```

Separate the two jobs. Use `exists` to qualify the order by checking for at least one matching line. Use an unrestricted fetch join to load all its lines. With `sku` bound to `PEN`, both `101` and `103` qualify, and `101` still contains `NOTEBOOK`.

```text
select ord
from PurchaseOrder ord
join fetch ord.customer
left join fetch ord.lines
where exists (
    select matching.id
    from OrderLine matching
    where matching.purchaseOrder = ord
      and matching.sku = :sku
)
```

If the caller wants *only* matching lines, return a line query or a projection that says so. Do not present a partial collection as the order’s full `lines` relationship.

### Not a Transaction Boundary

A fetch plan can make `customer` and `lines` available after the service returns, but it does not make other paths safe to traverse. If Hibernate needs to load a relationship after its session is closed, it can throw `LazyInitializationException`. Returning the `OrderDetail` from the transaction avoids depending on which getters a controller or serializer happens to call. When the response needs another value, make that decision in the service and revisit the fetch plan there.

**Key points**
- Use a projection when you need selected values rather than entities.
- Filter orders separately from fetching their complete collections.
- A fetch plan loads data; it does not extend the lifetime of the session.

## Putting It All Together

Choose a fetch plan for the operation, not for the entity in isolation. For one order, either detail method can supply the same response. For a page, bound the roots first. For a summary, leave the collections out altogether.

```mermaid
flowchart TD
    A["Need customer and lines"] --> B{"Returning a page of orders?"}
    B -->|Yes| C["Page IDs then fetch details"]
    B -->|No| D{"Want joins in the query text?"}
    D -->|Yes| E["Use a fetch join"]
    D -->|No| F["Use an entity graph"]
    C --> G["Check SQL and row counts"]
    E --> G
    F --> G
```

1. **Need customer and lines** establishes what the response must use. A summary that needs neither can skip this decision.
2. **Returning a page of orders?** asks whether the result needs a database limit on root orders.
3. If so, **Page IDs then fetch details** applies the limit where each result row represents one order.
4. If not, **Want joins in the query text?** asks whether making join types explicit will make the query easier to understand.
5. If so, **Use a fetch join** and choose join types that preserve the orders you need.
6. Otherwise, **Use an entity graph** to express the required attributes separately from the query.
7. All three routes lead to **Check SQL and row counts**. Confirm that the ID query is bounded for the page, the explicit join returns complete collections, and the graph produces a statement pattern you can afford.

Test results and cost separately. With the fixture, verify that `101` has two lines and `102` remains visible with none. Page with a size of one and verify that the first page contains `101` with **both** lines. When testing the query that qualifies orders by SKU, verify that finding `101` by `PEN` still returns `NOTEBOOK` in its lines.

Then repeat the checks with orders that have as many lines as you expect in production. A fetch plan that reduces statement count but makes the database send many more rows may be a poor trade. The target is a complete response with predictable database work, not the fewest possible SQL statements.

**Key points**
- Fetch the relationships the caller needs, at the point where it needs them.
- Verify empty collections, complete collections, and page boundaries with real data.
- Judge a fetch plan by statement count, rows transferred, and the shape of the response.
