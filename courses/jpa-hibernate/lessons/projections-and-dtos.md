# Projections and DTOs

The orders screen needs four values: order ID, order number, customer name, and total. The first implementation loads 50 `PurchaseOrder` objects, walks from each order to its customer, and copies four values into the response. It works with the handful of orders in the developer database.

In production, the list endpoint starts making extra database calls. The query loaded the orders, but it did not load their customers. Reading a customer name can issue another query for each distinct customer that is not already loaded. The screen still shows only four values.

The fix starts with a different question: what does this caller need the database to return? You can select the four values directly and put them in a data transfer object, or DTO: a value that carries data across a boundary without representing a managed database entity.

After the change, the query joins orders to customers, returns four columns per row, and constructs one DTO per order. The service can close its transaction before the web layer writes the response. There is no customer object left for the serializer to load.

**A projection controls which values a query returns, and a DTO gives those values a named Java shape that callers can use without loading entities.**

## Choose the Shape Before Writing the Query

A *result shape* is the number of rows a caller expects and the values each row contains. For the orders screen, the shape is at most 50 rows, one per order, each with an ID, order number, customer name, and total. Write that down before choosing a repository return type. It tells you both what to select and which joins can preserve one row per order.

You have two separate decisions. First, decide whether to select an entity or individual values. An entity is an object mapped to persistent state; while it is managed, Hibernate tracks it in a *persistence context*, the set of managed objects for a unit of work. Second, decide how to expose the result in Java. You can return the entity, a DTO, or an interface whose getter methods expose selected values. Returning a DTO does not, by itself, mean the database selected fewer columns.

```mermaid
flowchart TD
    Need["What does the caller need?"] -->|Edit an order| Entity["Managed order"]
    Need -->|Display an order| Values["Four selected values"]
    Values -->|Concrete result type| Record["OrderSummary record"]
    Values -->|Getter contract| View["OrderSummaryView interface"]
```
1. **What does the caller need?** separates a task that changes persistent state from one that only displays data.
2. **Managed order** is useful when the caller must change the order through its domain methods and have Hibernate detect those changes.
3. **Four selected values** is the database result shape for the screen. It avoids loading whole order and customer entities.
4. **OrderSummary record** is the concrete Java value you can pass out of the transaction.
5. **OrderSummaryView interface** offers named getters instead. Spring Data supplies the implementation when you use an interface projection.

For the examples, a purchase order has exactly one customer. The customer reference is required, and the schema must enforce that relationship with a non-null foreign key. Joining one order to its one customer preserves the number of order rows. Joining one order to its collection of line items, by contrast, could return many rows for that same order.

Use a Java record when the result has a small, fixed set of values and the caller needs no persistence behavior. A record declares its fields, constructor, and accessors together; for example, `customerName()` reads a value already passed to the constructor. This lesson uses only immutable value types inside the record. A record that holds an entity would not have the same isolation from persistence.

An interface projection is useful when you prefer a repository-specific getter contract. For a flat result, each getter can match a selected value by name. The benefit is less constructor syntax in the query. The cost is a runtime name-matching contract that a Java compilation alone does not check.

**Key points**
- Define one row and its fields before picking a Java return type.
- Selecting fewer values and returning a DTO are separate decisions.
- Choose managed entities for state changes and flat projections for fixed read shapes.

## Write the Query That Matches the Screen

The example uses two entities. `PurchaseOrder` also has an `internalNote` that the list must not return. The snippets belong in separate Java files named after their types, under `com.example.orders`, in a Spring Boot application with `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver.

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

import java.math.BigDecimal;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {
    @Id
    private Long id;

    @Column(name = "order_number", nullable = false)
    private String orderNumber;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;

    @Column(nullable = false, precision = 12, scale = 2)
    private BigDecimal total;

    @Column(name = "internal_note")
    private String internalNote;

    protected PurchaseOrder() {
    }

    public Long getId() {
        return id;
    }

    public String getOrderNumber() {
        return orderNumber;
    }

    public Customer getCustomer() {
        return customer;
    }

    public BigDecimal getTotal() {
        return total;
    }
}
```

The concrete DTO is `OrderSummary`. For this example, all totals are in the same currency. `BigDecimal` preserves the decimal amount without converting it to a binary floating-point number. The interface alternative uses JavaBean-style getters: `getCustomerName()` corresponds to the property name `customerName`.

```java
package com.example.orders;

import java.math.BigDecimal;

public record OrderSummary(
        Long id,
        String orderNumber,
        String customerName,
        BigDecimal total
) {
}
```

```java
package com.example.orders;

import java.math.BigDecimal;

public interface OrderSummaryView {
    Long getId();

    String getOrderNumber();

    String getCustomerName();

    BigDecimal getTotal();
}
```

JPQL, the Jakarta Persistence Query Language, names entities and their Java attributes rather than tables and columns. In JPQL, `select new` is a *constructor expression*: it asks the persistence provider to instantiate the named class using the selected values in order. Give it the fully qualified class name. In the interface query, use an *alias*, a name attached to an individual selected expression, to match that expression to a getter.

```java
package com.example.orders;

import java.util.List;

import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

public interface OrderRepository extends JpaRepository<PurchaseOrder, Long> {
    @Query("""
            select purchaseOrder
            from PurchaseOrder purchaseOrder
            order by purchaseOrder.id desc
            """)
    List<PurchaseOrder> findRecentEntities(Pageable page);

    // Select values directly instead of loading entities and mapping them afterward.
    @Query("""
            select new com.example.orders.OrderSummary(
                purchaseOrder.id, purchaseOrder.orderNumber,
                customer.displayName, purchaseOrder.total
            )
            from PurchaseOrder purchaseOrder
            join purchaseOrder.customer customer
            order by purchaseOrder.id desc
            """)
    List<OrderSummary> findRecentSummaries(Pageable page);

    @Query("""
            select purchaseOrder.id as id,
                   purchaseOrder.orderNumber as orderNumber,
                   customer.displayName as customerName,
                   purchaseOrder.total as total
            from PurchaseOrder purchaseOrder
            join purchaseOrder.customer customer
            order by purchaseOrder.id desc
            """)
    List<OrderSummaryView> findRecentViews(Pageable page);
}
```

`Pageable` supplies a row limit and a starting position; `PageRequest.of(0, 50)` requests the first 50 results. The example orders by descending ID to keep the order deterministic and assumes that higher IDs are the intended display order. If “most recent” means creation time in your application, sort by that timestamp and add the unique ID as a tie-breaker. These methods return `List`, not `Page`: the caller does not ask the repository for the total number of matching rows.

```java
package com.example.orders;

import java.util.List;

import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderReadService {
    private final OrderRepository orders;

    public OrderReadService(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional(readOnly = true)
    public List<OrderSummary> recentViaEntities() {
        return orders.findRecentEntities(PageRequest.of(0, 50)).stream()
                .map(order -> new OrderSummary(
                        order.getId(),
                        order.getOrderNumber(),
                        order.getCustomer().getDisplayName(), // May load a customer.
                        order.getTotal()))
                .toList();
    }

    @Transactional(readOnly = true)
    public List<OrderSummary> recent() {
        return orders.findRecentSummaries(PageRequest.of(0, 50));
    }
}
```

```mermaid
flowchart LR
    Service["OrderReadService"] -->|recentViaEntities| EntityQuery["Entity query"]
    EntityQuery --> Orders["Managed orders"]
    Orders --> Names["Read customer names"]
    Names --> Dto["OrderSummary list"]
    Service -->|recent| DtoQuery["Constructor query"]
    DtoQuery --> Dto
```
1. **OrderReadService** offers two ways to return the same `OrderSummary` list so you can compare their database work.
2. With `recentViaEntities`, the **Entity query** selects orders. Hibernate builds **Managed orders**, including their mapped basic state.
3. To **Read customer names**, the service follows each customer reference. A customer that is not already available may need a separate database read.
4. The service then builds the **OrderSummary list** from the entity getters. Its clean return type does not undo any work already done.
5. With `recent`, the **Constructor query** selects the four values in one joined query. Hibernate constructs the **OrderSummary list** without building the order and customer entities for those rows.

The first method uses a transaction so it demonstrates the expensive path without also depending on an open persistence context in the web layer. A transaction marked `readOnly = true` gives the transaction infrastructure a read-only hint; it does not rewrite the select list or prevent lazy reads. This is a comparison method, not a second production implementation to maintain.

**Key points**
- `select new` matches constructor arguments by position and type.
- An interface projection matches getter properties to aliases in this explicit JPQL query.
- Both implementations return the same DTO; only the constructor query avoids loading the entities.

## Under the Hood

Follow `orders.findRecentSummaries(PageRequest.of(0, 50))`. Two kinds of objects matter: the repository and query infrastructure built during application initialization, and the query, rows, and DTO instances created or used for a specific call. Conflating them makes it hard to tell where an error or a delay occurs.

### What Exists at Startup

Hibernate builds an `EntityManagerFactory` using the entity mappings. An `EntityManager` is the Jakarta Persistence interface the application uses to create queries and work with the persistence context. The factory can supply entity managers for different units of work; it does not give all requests one shared persistence context.

Spring Data JPA uses `JpaRepositoryFactory` to create a repository proxy, an object that implements `OrderRepository` and routes its methods to the appropriate implementation. The annotated JPQL methods are represented by `SimpleJpaQuery`. During query initialization, `SimpleJpaQuery` asks an `EntityManager` to create the declared JPQL query to validate it. With ordinary eager repository initialization, a malformed constructor expression can therefore stop the application from starting. Validation is not execution: there is no screen data to return, and no result row is used to construct an `OrderSummary` at that point.

```mermaid
sequenceDiagram
    participant Service as Service
    participant Repo as Repo
    participant EM as EM
    participant DB as DB

    Service->>Repo: findRecentSummaries page
    Repo->>EM: Create and execute query
    EM->>DB: Run joined SELECT with limit
    DB-->>EM: Return four values per row
    EM-->>Repo: Return record list
    Repo-->>Service: Return record list
```
1. **Service** calls `findRecentSummaries` on **Repo**, the Spring Data repository proxy, with a first-page request.
2. **Repo** uses **EM**, the entity manager interface, to create the executable query, apply the row bounds, and request the result list.
3. Hibernate, the persistence provider implementing **EM**, sends a joined select through the database driver to **DB**, PostgreSQL.
4. **DB** returns four values per result row. It does not create Java records or return customer objects.
5. **EM** returns a list of records to **Repo** after Hibernate reads the rows and invokes the DTO constructor for each one.
6. **Repo** hands that list to **Service**. Reading the values later needs neither a query nor an open persistence context.

### What Happens on the Calling Thread

For a normal external call to `recent()` through the Spring service proxy, Spring applies `@Transactional` before entering the method. `JpaTransactionManager` makes the transaction's entity manager available on the calling thread. The repository's shared `EntityManager` reference delegates to that transaction-bound instance. The repository does not start a worker thread to assemble the result; query execution and Java result construction happen synchronously from the service's point of view.

Spring Data applies the `Pageable` row bounds to the JPA query. Hibernate parses and interprets JPQL as a query over entity mappings, then turns it into a SQL statement for PostgreSQL. It can reuse query interpretation work, but the records themselves are returned from this execution, not from repository initialization. PostgreSQL sees a regular select with a join, ordering, and a limit. The `new com.example.orders.OrderSummary(...)` text is a Java-side instruction, not SQL sent to the database.

A representative statement with a literal limit looks like this. Hibernate can choose different aliases and parameterize the limit.

```sql
select purchase_order.id,
       purchase_order.order_number,
       customer.display_name,
       purchase_order.total
from purchase_orders purchase_order
join customers customer on customer.id = purchase_order.customer_id
order by purchase_order.id desc
fetch first 50 rows only;
```

The JDBC driver, which translates Java database calls into the database protocol, exposes the returned values through a `ResultSet`. Hibernate reads the selected columns in the query's result order and uses the mapped types to obtain a `Long`, two `String` values, and a `BigDecimal`. Those values are the four constructor arguments. In this query all four are *scalar values*: individual values rather than entities. Hibernate does not add an order or customer to the persistence context merely because the query names those entities in `from` and `join`. And it neither tracks nor flushes changes to an `OrderSummary`: the record is not managed state.

The entity query takes a different path. Hibernate reads the mapped basic order fields, including `internalNote`, and resolves the row to a managed `PurchaseOrder` by its entity type and ID. Accessing a lazy association means accessing a value Hibernate can defer loading; here `getDisplayName()` can require loading the customer. The persistence context can reuse a previously loaded customer with the same identity. That is why 50 orders for one customer and 50 orders for 50 customers can produce different query counts, despite running identical service code.

The interface query uses a third path. For this flat interface projection, Spring Data JPA asks for `jakarta.persistence.Tuple` rows. A `Tuple` groups multiple result values and supports access by alias. Spring Data's `AbstractJpaQuery.TupleConverter` can expose the tuple as a map of aliases to values; Spring Data's projection machinery then uses a proxy backed by those values to implement `OrderSummaryView`. Calling `getCustomerName()` reads `customerName` from that result. It does not navigate `PurchaseOrder.customer`. This is why getting the alias right matters even if the SQL ran successfully.

### See It Yourself

On a development database, enable Hibernate's SQL logger in `application.yml`. Disable Open Session in View, the web-layer option that keeps an entity manager available for the duration of a web request, so the demonstration does not accidentally rely on persistence access after the service returns.

```yaml
spring:
  jpa:
    open-in-view: false
logging:
  level:
    org.hibernate.SQL: DEBUG
```

Seed 50 orders for 50 distinct customers and call each service method in a separate transaction without preloading the customers. Compare the select list and the number of statements, not just the JSON or elapsed time. In the entity path, the SQL includes order state the screen does not use, and customer reads can follow it. In the constructor path, look for the single joined select and the absence of `internal_note`. Finally, inspect a returned `OrderSummary` after the service returns: calling its accessors should produce no SQL.

**Key points**
- Startup validates declared JPQL; execution retrieves rows and constructs results.
- A scalar constructor projection creates DTOs without putting those order and customer entities in the persistence context.
- The explicit interface projection reads aliases from tuple-backed results, not associations from managed orders.

## Fix the Failure Modes Before Shipping

### Keep the Join at the Right Level

*Cardinality* is how many rows a query returns for each logical item. The screen needs one row per order. Its join to the required customer fits. A join to order lines would repeat an order once for every matching line. If you are only filtering orders by the presence of a matching line, an existence test expresses that requirement without returning one row per line. If the screen really needs orders and their line details, define that as a different result shape rather than hoping a flat order projection will assemble it.

```mermaid
flowchart TD
    Screen["One row per order"] -->|Required customer| One["One customer match"]
    One --> Summary["One summary row"]
    Screen -->|Join order lines| Many["One match per line"]
    Many --> Limit["Limit counts joined rows"]
    Limit --> Short["Fewer distinct orders"]
```
1. **One row per order** is the screen's contract, and it is the unit the caller expects the limit to count.
2. A **Required customer** join has **One customer match** per order when the schema enforces the relationship.
3. That yields **One summary row** per order, so a row limit is also an order limit.
4. **Join order lines** changes the shape to **One match per line**. An order with three matching lines contributes three rows.
5. **Limit counts joined rows** means those three rows consume three slots. The caller can get **Fewer distinct orders** than requested even when there are enough orders in the database.

The join type is part of the contract as well. The example uses an inner join, which returns an order only if a customer matches. If customer were optional and missing customers must still appear, use a left join and accept a nullable `customerName` in the result. Do not put a condition on the customer in the `where` clause without deciding what should happen to rows whose customer columns are null: an ordinary equality condition there excludes those rows.

### Make the Constructor Contract Obvious

Constructor projections fail when the selected values do not match the constructor. There is a quieter problem: `orderNumber` and `customerName` are both `String`. Reverse them and the query can still run, yielding believable but incorrect data.

```sql
select purchase_order.id,
       customer.display_name,       -- Wrong second slot for OrderSummary.
       purchase_order.order_number,
       purchase_order.total
from purchase_orders purchase_order
join customers customer on customer.id = purchase_order.customer_id
where purchase_order.id = 101;
```

This SQL shows the bad column order; the corresponding mistake in the JPQL constructor expression would pass the customer name into `orderNumber`. The `findRecentSummaries` expression is the correction: it selects the order number second and the display name third. For `findRecentViews`, moving the select expressions is not the equivalent mistake. Its contract is the alias: `customer.displayName as customerName` is correct. Swapping the two string aliases so that `customer.displayName` is aliased as `orderNumber` and `purchaseOrder.orderNumber` as `customerName` makes each getter return the other field's value.

Test the repository with distinguishable values, not repeated placeholders. Seed order `101` with order number `PO-2026-0101`, customer name `Juniper Repair`, and total `42.50`. Assert the actual value of each field and, if you keep the interface variant, exercise each getter. A test that asserts only the list size would miss both mistakes. This is also where to test null values if the query permits them: a nullable result needs a constructor parameter or getter type that can represent null.

### Measure the Work That Remains

A narrower result can reduce the number of bytes returned to Java and avoid building managed objects. It cannot guarantee a cheap database plan. PostgreSQL still has to find qualifying orders, match customers, and return rows in the requested order. An index, a database structure that helps locate rows without scanning the entire table, can help with the ordering or joining. Whether PostgreSQL uses it depends on the data and the query plan.

Use `EXPLAIN` to inspect the chosen plan and `EXPLAIN (ANALYZE, BUFFERS)` on a representative test database to inspect actual work. `ANALYZE` executes the query. Compare with realistic data and the actual filter and ordering used by the endpoint.

```sql
explain (analyze, buffers)
select purchase_order.id,
       purchase_order.order_number,
       customer.display_name,
       purchase_order.total
from purchase_orders purchase_order
join customers customer on customer.id = purchase_order.customer_id
order by purchase_order.id desc
fetch first 50 rows only;
```

Look at how many rows PostgreSQL processes to return 50, whether it sorts, and which table and index pages it touches. Check database time separately from application response time. Under concurrent traffic, the entity-mapping version's extra queries can keep connections busy longer; the projection version can still be slow if the database must examine many rows to find a few matches. They are different problems, and the SQL log and execution plan help distinguish them.

**Key points**
- For a row limit to return the intended page of distinct orders, produce one result row per order before applying the limit.
- Test same-type DTO fields with different values; a valid constructor can still receive the wrong data.
- Measure query count, selected columns, and database work separately.

## What Projections and DTOs Are NOT

```mermaid
flowchart LR
    Projection["This scalar projection"] -->|Returns four selected values| Read["Read result"]
    Projection -->|Does not return managed entities| Edit["Entity updates use a separate write path"]
    Projection -->|Selects a name without loading the customer entity| Fetch["Association loading is separate"]
    Projection -->|Does not check who may see an order| Auth["Authorization needs an access rule"]
```
1. **This scalar projection** returns four selected values as the **Read result**.
2. **Entity updates use a separate write path** because the scalar DTO is not managed state.
3. **Association loading is separate**: the ordinary join selects the customer's name without loading the customer entity.
4. **Authorization needs an access rule** that decides who may see which orders and fields. Returning fewer columns is not a substitute for that decision.

### Not a Writable Entity

If a user changes the total, returning a new `OrderSummary` with a different value does not update the database. Hibernate has no managed `OrderSummary` to check for changes. Use a write service that loads the order, enforces the rules for changing its total, and updates it in a transaction. Use the projection to read the resulting state when needed.

The opposite shortcut is just as misleading: `select new` does not detach an entity passed as one of its arguments. A DTO that contains a `PurchaseOrder` can still expose the entity and its associations. The scalar-only constructor in this lesson is deliberate.

### Not a Fetch Join

A *fetch join* tells Hibernate to load an association as part of an entity query. It can be useful when the caller genuinely needs the order entity and its customer entity. A projection with an ordinary `join` uses the relationship to select values, not to initialize a graph of Java objects. The query below is an entity-loading alternative, not a more efficient spelling of the four-column select.

```sql
-- A row shape for an entity-loading query, not a four-column DTO.
select purchase_order.*, customer.*
from purchase_orders purchase_order
join customers customer on customer.id = purchase_order.customer_id
where purchase_order.id = 101;
```

That SQL illustrates the wider result shape. It is not a claim that Hibernate literally generates `*`. A JPQL entity query that fetches the customer generally needs mapped state from both tables. If name is all the screen needs, there is no benefit in building both entities just to discard them.

### Not an Authorization Rule

Omitting `internalNote` reduces the chance of accidentally returning it from this endpoint. It does not restrict which orders the caller may see. For example, if the endpoint is a customer portal, the service must establish the customer's identity from a trusted authentication source and scope the query accordingly. The numeric ID in this illustrative SQL is a stand-in for that authorized identity, not a value to trust from a request parameter.

```sql
select purchase_order.id,
       purchase_order.order_number,
       customer.display_name,
       purchase_order.total
from purchase_orders purchase_order
join customers customer on customer.id = purchase_order.customer_id
where purchase_order.customer_id = 7  -- Use the authorized customer ID.
order by purchase_order.id desc
fetch first 50 rows only;
```

Apply the access predicate before the limit. Fetching the first 50 orders globally and filtering them in Java can leave a customer with an empty screen despite eligible orders farther down the list. It also brings data into the application that this request had no need to read.

**Key points**
- A scalar DTO carries values; it does not participate in dirty checking.
- This query uses an ordinary join and selects scalar values; an entity query can use a fetch join to initialize an association.
- Use field selection to reduce exposure and an authorization predicate to restrict rows.

## Putting It All Together

Keep `findRecentSummaries` as the list endpoint's production query. Its contract is explicit: up to 50 orders in descending ID order, one row per order, and four values per row. Put the query on the read path and keep updates on their own entity-based path. Retain the interface alternative only if a caller actually benefits from that getter contract.

```mermaid
flowchart LR
    Need["Orders screen"] --> Contract["Four fields per order"]
    Contract --> Query["Constructor query"]
    Query --> Record["OrderSummary list"]
    Record --> Web["Response after transaction"]
    Query --> Check["SQL and result checks"]
```
1. **Orders screen** defines the demand: a bounded list, not an object graph.
2. **Four fields per order** states the row shape and gives you a basis for reviewing the selected values and joins.
3. **Constructor query** joins each order to its customer and applies the row bound to a result with one row per order.
4. **OrderSummary list** contains only the selected values and carries no lazy entity references.
5. **Response after transaction** can read and serialize those values after the service transaction closes.
6. **SQL and result checks** verify both sides of the design: the database returns the intended columns and rows, and Java assigns each value to the intended field.

When you review a projection, ask what would break if the table grew, if customers stopped repeating across orders, or if a new field required a collection join. The first two questions expose database work that a small fixture can hide. The third exposes a result shape that may no longer fit the screen. A request for one more field is sometimes a small select-list change and sometimes a new query design.

The useful result is not just a shorter payload. It is a read path you can explain from query text to response: one bounded statement, an understood join, a predictable Java value, and no persistence work deferred until serialization.

**Key points**
- Keep the query result aligned with what the caller displays.
- Verify values, row cardinality, and SQL with realistic fixtures.
- Use the simplest read shape that meets the contract, and revisit it when the contract changes.
