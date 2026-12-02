# The Criteria API

Support wants an order search that answers a specific question: “Which paid orders placed on or after November 1 contain a red mug?” The screen should show the newest 25 matches. Any of the three filters can be left blank.

The first version has a separate query for each combination of filters. That works until support adds another filter and notices that one version sorts oldest first. The queries differ in more places than the search rules do.

So you try building a single query in Java. You add the paid condition, then add the date condition. The code looks reasonable, but shipped orders start appearing: the second condition replaced the first.

In the version you ship, each supplied filter contributes a condition, and you apply those conditions together. The red-mug condition asks whether an order has a matching line, so buying two red mugs never makes an order count twice.

**The Criteria API is Jakarta Persistence’s Java API for building queries from objects that describe what to select, which results to keep, and how to order them.**

## Model the Search

Start with what a blank field means. A missing status means “any status,” not “find orders whose status is null.” A missing start date means “no lower bound.” A missing SKU, the catalog identifier for an item, means “do not check order lines.” In the Java method, `null` represents an omitted filter; a non-null but blank SKU is rejected rather than silently widening the search.

Separate the **query shape** from the values. The shape is the structure of the query: which entity it selects, which conditions it contains, and how it sorts. Changing `PAID` to `SHIPPED` only changes a value. Adding the SKU condition changes the shape because the query must now also inspect order lines.

A **bound parameter** is a placeholder whose value is supplied separately from the query structure. Use one for each supplied filter. That lets the database compare `MUG-RED` as a value, not interpret it as query syntax. The application still decides which comparisons are allowed; a parameter does not stand in for an entity attribute or a sort direction.

```mermaid
flowchart LR
    A["Search inputs"] --> B["Optional filters"]
    B --> C["Query shape"]
    C --> D["Order results"]
```
1. **Search inputs** hold the requested status, start date, and SKU.
2. **Optional filters** distinguish a supplied value from an omitted value. A start date, when supplied, is inclusive.
3. **Query shape** contains only the conditions needed for those filters. The sort stays the same even when every filter is omitted.
4. **Order results** contain matching orders, not matching line items, with the newest orders first.

The API gives each part a name. A `CriteriaBuilder` creates query objects and expressions. A `CriteriaQuery<PurchaseOrder>` describes a query whose result elements are `PurchaseOrder` objects. A `Root<PurchaseOrder>` is the starting entity in its `FROM` clause. A **path** navigates from that root to a mapped attribute such as `placedAt`. A **predicate** is a condition, such as “`placedAt` is at or after the requested instant.”

Those objects let you decide which conditions to include before running anything. With no filters, this search deliberately returns the newest orders. If a blank search is too broad for your product, reject it explicitly instead. The query API cannot make that policy decision for you.

**Key points**
- A missing filter changes which conditions the query contains; a supplied value fills a parameter.
- A root names the starting entity, a path names an attribute, and a predicate supplies a condition.
- Define what an unfiltered search means before writing the query.

## Build the Query in Java

`PurchaseOrder` maps to `purchase_orders`. Its `placedAt` field is an `Instant`, a point on the timeline, so the search does not have to guess which time zone a cutoff belongs to. `OrderLine` maps to `order_lines` and refers to its owning order through `order_id`. Two lines on the same order may have the same SKU.

For status and date, compare attributes on the order itself. For SKU, use a **subquery**, a query nested inside another query. This one refers to the current order from the outer query, so it is called a **correlated subquery**. The `EXISTS` condition is true if that subquery finds at least one matching line. It does not add those lines to the result.

```mermaid
flowchart TD
    A["CriteriaQuery"] --> B["PurchaseOrder root"]
    B --> C["Status and placedAt paths"]
    A --> D["OrderLine subquery"]
    D --> E["Order and SKU checks"]
```
1. **CriteriaQuery** describes the outer search and declares that it returns orders.
2. **PurchaseOrder root** gives the outer query a set of orders to test and an entity to select.
3. **Status and placedAt paths** read attributes from that root. The search compares them only when the corresponding filter is present.
4. **OrderLine subquery** is included only when the caller supplies a SKU. It has its own root for order lines.
5. **Order and SKU checks** require the same line to belong to the current order and have the requested SKU. Finding any such line satisfies `EXISTS`.

Put these classes in a Spring Boot application using `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. Keep the entities and repository in the application’s scan scope. Put each public top-level type in its own file, named after that type. Keep nested types in their enclosing classes.

```java
package com.example.orders;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {

    public enum Status {
        PAID, SHIPPED
    }

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private Status status;

    @Column(name = "placed_at", nullable = false)
    private Instant placedAt;

    @OneToMany(mappedBy = "order")
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {
    }

    public Long getId() {
        return id;
    }
}
```

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity
@Table(name = "order_lines")
public class OrderLine {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "order_id", nullable = false)
    private PurchaseOrder order;

    @Column(nullable = false)
    private String sku;

    protected OrderLine() {
    }
}
```

The repository collects predicates before setting the query’s restriction. Notice the two uses of each `ParameterExpression`: first in the condition, then in `setParameter` on the executable query. If a condition is omitted, its parameter is not part of the query and is not bound.

```java
package com.example.orders;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

import jakarta.persistence.EntityManager;
import jakarta.persistence.TypedQuery;
import jakarta.persistence.criteria.CriteriaBuilder;
import jakarta.persistence.criteria.CriteriaQuery;
import jakarta.persistence.criteria.ParameterExpression;
import jakarta.persistence.criteria.Path;
import jakarta.persistence.criteria.Predicate;
import jakarta.persistence.criteria.Root;
import jakarta.persistence.criteria.Subquery;

import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class OrderSearch {

    public record Filters(PurchaseOrder.Status status, Instant placedFrom, String sku) {
    }

    private final EntityManager entityManager;

    public OrderSearch(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<PurchaseOrder> find(Filters filters, int limit) {
        Objects.requireNonNull(filters, "filters");
        if (limit < 1 || limit > 100) {
            throw new IllegalArgumentException("limit must be between 1 and 100");
        }
        if (filters.sku() != null && filters.sku().isBlank()) {
            throw new IllegalArgumentException("sku must be nonblank when supplied");
        }

        CriteriaBuilder builder = entityManager.getCriteriaBuilder();
        CriteriaQuery<PurchaseOrder> criteria = builder.createQuery(PurchaseOrder.class);
        Root<PurchaseOrder> order = criteria.from(PurchaseOrder.class);
        Path<Instant> placedAt = order.get("placedAt");

        ParameterExpression<PurchaseOrder.Status> status =
                builder.parameter(PurchaseOrder.Status.class, "status");
        ParameterExpression<Instant> placedFrom =
                builder.parameter(Instant.class, "placedFrom");
        ParameterExpression<String> sku = builder.parameter(String.class, "sku");

        List<Predicate> restrictions = new ArrayList<>();
        if (filters.status() != null) {
            restrictions.add(builder.equal(order.get("status"), status));
        }
        if (filters.placedFrom() != null) {
            restrictions.add(builder.greaterThanOrEqualTo(placedAt, placedFrom));
        }
        if (filters.sku() != null) {
            restrictions.add(hasSku(builder, criteria, order, sku));
        }

        criteria.select(order)
                .where(restrictions.toArray(Predicate[]::new)) // Apply all restrictions together.
                .orderBy(builder.desc(placedAt), builder.desc(order.get("id")));

        TypedQuery<PurchaseOrder> query = entityManager.createQuery(criteria);
        if (filters.status() != null) {
            query.setParameter(status, filters.status());
        }
        if (filters.placedFrom() != null) {
            query.setParameter(placedFrom, filters.placedFrom());
        }
        if (filters.sku() != null) {
            query.setParameter(sku, filters.sku());
        }
        return query.setMaxResults(limit).getResultList();
    }

    static Predicate hasSku(
            CriteriaBuilder builder,
            CriteriaQuery<?> outer,
            Root<PurchaseOrder> order,
            ParameterExpression<String> sku) {
        Subquery<Integer> matchingLine = outer.subquery(Integer.class);
        Root<OrderLine> line = matchingLine.from(OrderLine.class);
        matchingLine.select(builder.literal(1))
                .where(builder.equal(line.get("order"), order),
                       builder.equal(line.get("sku"), sku));
        return builder.exists(matchingLine);
    }
}
```

Passing multiple predicates to `where` combines them with `AND`. Passing none leaves this query unrestricted. In the subquery, `select 1` is enough because the outer query only asks whether a row exists; it never reads the selected value.

The sort uses `id` to break ties when multiple orders have the same `placedAt`. Without a tie-breaker, the database is free to choose among orders tied at the limit. A unique tie-breaker makes the order deterministic for a given view of the data; it does not stop newly inserted orders from appearing on the next request.

**Key points**
- Build conditions from mapped Java attributes, not SQL column names.
- Select orders from the outer query and use `EXISTS` to test for a matching line.
- Bind only parameters that appear in the built query, and give a limited result a deterministic sort.

## Under the Hood

At startup, Hibernate builds a `SessionFactory`, its implementation of Jakarta Persistence’s `EntityManagerFactory`. It reads the entity mappings and records facts it will need repeatedly: `PurchaseOrder` maps to `purchase_orders`, `placedAt` maps to `placed_at`, and `OrderLine.order` is an association backed by `order_id`. Startup builds that mapping metadata, not a Criteria query for every possible search.

At runtime, the injected `EntityManager` is a Spring-managed proxy to the actual manager in use. The sequence below assumes the caller invokes `find` through Spring, with no existing transaction or request-bound entity manager. The work stays on the caller’s thread; neither building the query nor calling `getResultList()` hands the work to a background thread.

```mermaid
sequenceDiagram
    participant C as Caller
    participant S as Spring
    participant O as OrderSearch
    participant H as Hibernate
    participant P as PostgreSQL
    C->>S: Call find
    S->>H: Open session for transaction
    S->>O: Invoke find
    O->>H: Build criteria tree
    O->>H: Create query and bind values
    O->>H: Call getResultList
    H->>P: Execute prepared SELECT
    P-->>H: Return rows
    H-->>O: Return managed orders
    O-->>S: Return list
    S-->>C: Finish transaction and return
```
1. **Caller → Spring:** The caller invokes `find` on the repository bean. Spring’s `TransactionInterceptor` reads the transaction settings before running the method body.
2. **Spring → Hibernate:** `JpaTransactionManager` obtains an `EntityManager` from the factory for the new transaction. Hibernate supplies a session, implemented by `SessionImpl`. Spring binds the manager to the current thread so calls through the injected proxy can find the same session.
3. **Spring → OrderSearch:** Spring invokes `find`. After validating the arguments, the method creates a new query for this call. The repository bean can serve multiple requests, but the mutable query objects and parameter bindings stay local to each call.
4. **OrderSearch → Hibernate:** Hibernate’s `SqmCriteriaNodeBuilder` builds a Semantic Query Model, or **SQM**: Hibernate’s object representation of a query expressed in entity terms. The select statement is an `SqmSelectStatement`; its roots, paths, and predicates describe the search. When you call `order.get("placedAt")`, Hibernate can resolve the attribute using the mapping metadata. None of this sends a `SELECT` to PostgreSQL. Hibernate does not need to turn the tree into a Java Persistence Query Language (JPQL) string and parse it again.
5. **OrderSearch → Hibernate:** `entityManager.createQuery(criteria)` gives you an executable query, implemented here by Hibernate’s `QuerySqmImpl`. The query knows which parameters are present in the statement. The calls to `setParameter` supply their values, and `setMaxResults` supplies an execution option. Neither operation fetches rows.
6. **OrderSearch → Hibernate:** `getResultList()` asks Hibernate to run the query. Hibernate resolves a `ConcreteSqmSelectQueryPlan`. When it needs to translate the query, `BaseSqmToSqlAstConverter` turns the entity-level representation into a SQL abstract syntax tree, a structure of tables, columns, and SQL expressions. A SQL translator renders that structure for PostgreSQL. Under `AUTO` flush mode, Hibernate would first flush pending changes that could affect the query result. In this sequence, Spring's `HibernateJpaDialect` set the session to `MANUAL` flush mode when it began the read-only transaction, so no automatic flush happens before the `SELECT`.
7. **Hibernate → PostgreSQL:** Hibernate’s `JdbcSelectExecutor` runs the select through JDBC, Java’s database API. Hibernate supplies the SQL to a `PreparedStatement` and binds the values using its type mappings. For example, `PAID` is mapped as an enum name, and the instant is bound as a temporal value, not appended to the SQL. PostgreSQL decides how to find the rows. It is not required to execute the correlated subquery once per order; it may instead use a plan that finds matching orders without repeatedly running the inner scan.
8. **PostgreSQL → Hibernate:** PostgreSQL returns the selected order rows through the JDBC driver. The rows include order columns, not order-line columns. The database used order lines to decide which orders survived, not to supply line objects to Java.
9. **Hibernate → OrderSearch:** Hibernate reads the result rows. It uses an `EntityKey`, which identifies an entity by its mapped type and ID, to look in the session’s **persistence context**, the collection of entities managed by that session. If the same order is already managed, Hibernate uses that instance; otherwise it creates and populates one. This identity lookup is not a query-result cache. It does not remove the need to execute the search.
10. **OrderSearch → Spring:** `find` returns the list produced by `getResultList()`. The method has finished reading the result; the caller does not need an open JDBC cursor to iterate the list.
11. **Spring → Caller:** Spring completes the transaction it opened, unbinds and closes its entity manager, and returns the list. The order objects from this session are no longer managed once that session closes.

The split between the two trees matters when you debug. The Criteria tree answers “which orders did the Java code ask for?” The SQL tells you “which tables and columns did Hibernate ask PostgreSQL to read?” The database’s execution plan answers a third question: “how did PostgreSQL do that work?” A correct answer at one layer does not guarantee a cheap answer at the next.

### See It Yourself

Add these settings to `application.yml` in a local environment, then run the search once with all filters and once without the SKU. `org.hibernate.SQL` shows the statements; `org.hibernate.orm.jdbc.bind` shows bound values. Use these logs with test data, since bind logging can expose customer inputs.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

With all filters supplied, look for the two order comparisons and the `EXISTS` condition. Without the SKU, the `EXISTS` condition and its SKU bind should disappear. Here is an equivalent SQL statement you can run directly; Hibernate’s log uses its own aliases, placeholders, and row-limit syntax.

```sql
select orders.id, orders.status, orders.placed_at
from purchase_orders as orders
where orders.status = 'PAID'
  and orders.placed_at >= timestamptz '2026-11-01 00:00:00+00'
  and exists (
      select 1
      from order_lines as lines
      where lines.order_id = orders.id
        and lines.sku = 'MUG-RED'
  )
order by orders.placed_at desc, orders.id desc
limit 25;
```

**Key points**
- Hibernate builds mapping metadata at startup and the Criteria query for this search at runtime.
- Hibernate translates the entity-level query into SQL and binds the values separately.
- Inspect SQL and bind logs before guessing why a filter is missing or a search is slow.

## Keep the Search Correct Under Load

A **join** combines matching rows from two inputs. An inner join from orders to lines produces one row per matching order-line pair. That is useful when you want line data. It is the wrong input for a plain count of orders: an order with two matching lines contributes twice. The same expansion can also make a limit apply to a different unit than the screen expects.

```mermaid
flowchart TD
    A["One order with two red lines"] --> B["Join to matching lines"]
    A --> C["Test for a matching line"]
    B --> D["Two input rows for count"]
    C --> E["One input row for count"]
```
1. **One order with two red lines** is the same starting data for both query designs.
2. **Join to matching lines** pairs the order with each line that passes the SKU comparison.
3. **Test for a matching line** asks a yes-or-no question about the order, regardless of how many lines match.
4. **Two input rows for count** is the join outcome: a plain count sees both pairs.
5. **One input row for count** is the `EXISTS` outcome: the order passes once and contributes one row.

Here are both counts over the same data. `countLineMatches` is correct if the question is how many lines match. It is wrong if its value becomes the order total on the search screen.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import jakarta.persistence.criteria.CriteriaBuilder;
import jakarta.persistence.criteria.CriteriaQuery;
import jakarta.persistence.criteria.Join;
import jakarta.persistence.criteria.ParameterExpression;
import jakarta.persistence.criteria.Root;

public final class SkuOrderCounts {

    private final EntityManager entityManager;

    public SkuOrderCounts(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public long countLineMatches(String requestedSku) {
        CriteriaBuilder builder = entityManager.getCriteriaBuilder();
        CriteriaQuery<Long> criteria = builder.createQuery(Long.class);
        Root<PurchaseOrder> order = criteria.from(PurchaseOrder.class);
        Join<PurchaseOrder, OrderLine> line = order.join("lines");
        ParameterExpression<String> sku = builder.parameter(String.class, "sku");

        criteria.select(builder.count(order)) // Wrong for order totals: counts joined rows.
                .where(builder.equal(line.get("sku"), sku));
        return entityManager.createQuery(criteria)
                .setParameter(sku, requestedSku)
                .getSingleResult();
    }

    public long countOrders(String requestedSku) {
        CriteriaBuilder builder = entityManager.getCriteriaBuilder();
        CriteriaQuery<Long> criteria = builder.createQuery(Long.class);
        Root<PurchaseOrder> order = criteria.from(PurchaseOrder.class);
        ParameterExpression<String> sku = builder.parameter(String.class, "sku");

        criteria.select(builder.count(order))
                .where(OrderSearch.hasSku(builder, criteria, order, sku)); // Count each order once.
        return entityManager.createQuery(criteria)
                .setParameter(sku, requestedSku)
                .getSingleResult();
    }
}
```

Correct shape does not guarantee low cost. The limit caps returned orders, not the number of rows PostgreSQL must inspect. With a rare SKU, the database might check many recent orders before finding 25 matches. With no filters, it can often stop much earlier if it can read orders in the requested order. An exact total is a separate request for work: it cannot stop at 25. Do not add one unless the screen needs it.

An **index** is a database structure that can help locate rows or read them in a useful order. These are two candidates to test, not defaults to apply to every order database:

```sql
create index purchase_orders_placed_at_id_idx
    on purchase_orders (placed_at desc, id desc);

create index order_lines_sku_order_id_idx
    on order_lines (sku, order_id);
```

The first index matches the search’s sort. The second can help PostgreSQL find lines for a given SKU and get their order IDs. Each index takes storage and adds work to inserts and updates. If almost every search specifies a status, compare the first index with one that starts with `status` rather than assuming you need both.

In a representative development database, prefix the earlier `SELECT` with `EXPLAIN (ANALYZE, BUFFERS)`. PostgreSQL runs the statement and reports its execution plan, observed row counts, and buffer activity. Compare a blank search, a common SKU, and a rare SKU. A literal-value test helps you inspect a plan, but it need not reproduce the plan chosen for the application’s prepared statement. If the two behave differently, investigate with the actual application query and its bindings.

**Key points**
- Use a join when the result needs a row per match; use `EXISTS` when the result needs a yes-or-no test.
- A cap on returned rows is not a cap on database work.
- Test query plans with different filter combinations and values before adding indexes.

## What the Criteria API Is NOT

JPQL expresses queries over entities and mapped attributes as text. Use it when the structure is fixed and a reader can understand the whole query faster by reading it than by stepping through Java branches. Use Criteria when runtime choices change the structure and those choices can be expressed as small, separate rules.

```mermaid
flowchart TD
    A["Query requirement"] --> B{"Does the structure vary?"}
    B -->|No| C["Prefer a fixed JPQL query"]
    B -->|Yes| D["Consider a Criteria query"]
```
1. **Query requirement** describes what must differ between requests.
2. **Does the structure vary?** asks whether the conditions or other query parts change, not whether a value such as `PAID` changes.
3. **Prefer a fixed JPQL query** is the No branch: keep the shape readable as text and bind the varying values.
4. **Consider a Criteria query** is the Yes branch: build the shape from the rules that apply, then bind the values.

### An Append-Only List of Conditions

`where` sets the query’s restriction. It does not append to it. If a status filter and a cutoff are both present, set them together. The same principle applies when a helper contributes a predicate: have it return the predicate instead of calling `where` on the shared query.

```java
package com.example.orders;

import jakarta.persistence.criteria.CriteriaQuery;
import jakarta.persistence.criteria.Predicate;

public final class RestrictionExamples {

    private RestrictionExamples() {
    }

    public static void replaceByMistake(
            CriteriaQuery<PurchaseOrder> criteria, Predicate status, Predicate cutoff) {
        criteria.where(status);
        criteria.where(cutoff); // Wrong: only the cutoff remains.
    }

    public static void applyTogether(
            CriteriaQuery<PurchaseOrder> criteria, Predicate status, Predicate cutoff) {
        criteria.where(status, cutoff); // Right: requires both status and cutoff.
    }
}
```

### A Guarantee of Compile-Time Safety

`Path<Instant> placedAt = order.get("placedAt")` gives subsequent Java code a typed expression, but `"placedAt"` is still a string. Misspell it as `"placed_at"` and the Java compiler accepts it; Hibernate rejects it when resolving the attribute. The database column name does not become an entity attribute just because the two map to each other.

A **static metamodel** describes mapped attributes as Java fields, usually generated during compilation. With it, you can pass a field such as `PurchaseOrder_.placedAt` to `get` instead of a string. That makes a mapped-attribute rename visible to the compiler. It still cannot tell you that you forgot a filter or counted lines instead of orders.

### A Replacement for Every JPQL Query

For a fixed lookup such as `select orders from PurchaseOrder orders where orders.status = :status`, Criteria adds more moving parts without making the intent clearer. Keep the fixed query and bind the status. In this lesson, Criteria earns its place because the entire subquery disappears when no SKU is supplied, and the optional conditions are assembled in one place instead of copied across query variants.

**Key points**
- A later `where` call replaces the earlier restriction.
- Typed expressions do not make string attribute names compile-time checked.
- Prefer the query form that makes the actual variation easiest to read.

## Putting It All Together

Test the search with data that distinguishes all three filters. A fixture with one order and one matching line proves very little: the wrong join looks just as good as `EXISTS`, and an accidentally dropped status condition might go unnoticed. Give each filter a row it alone must exclude.

```mermaid
flowchart LR
    A["Paid since November 1 with MUG-RED"] --> B["Status and date filters"]
    B --> C["Matching line check"]
    C --> D["Sort and cap at 25"]
    D --> E["One order from November 8"]
```
1. **Paid since November 1 with MUG-RED** supplies all three filters.
2. **Status and date filters** exclude shipped orders and orders placed before the inclusive November 1 cutoff.
3. **Matching line check** excludes the order with only a blue mug. The order with two red-mug lines qualifies once.
4. **Sort and cap at 25** applies to qualifying orders, not to their lines. The flow describes the query’s meaning, not the order PostgreSQL must evaluate its conditions.
5. **One order from November 8** is the expected result for the fixture below.

Run this fixture once against empty tables in a disposable database using the mappings above. The `WITH` clause gives the inserted orders a name so the next insert can use their generated IDs.

```sql
with inserted_orders as (
    insert into purchase_orders (status, placed_at)
    values
        ('PAID',    timestamptz '2026-11-08 12:00:00+00'),
        ('PAID',    timestamptz '2026-11-09 12:00:00+00'),
        ('SHIPPED', timestamptz '2026-11-10 12:00:00+00'),
        ('PAID',    timestamptz '2026-10-31 12:00:00+00')
    returning id, placed_at
),
fixture_lines (placed_at, sku) as (
    values
        (timestamptz '2026-11-08 12:00:00+00', 'MUG-RED'),
        (timestamptz '2026-11-08 12:00:00+00', 'MUG-RED'),
        (timestamptz '2026-11-09 12:00:00+00', 'MUG-BLUE'),
        (timestamptz '2026-11-10 12:00:00+00', 'MUG-RED'),
        (timestamptz '2026-10-31 12:00:00+00', 'MUG-RED')
)
insert into order_lines (order_id, sku)
select inserted_orders.id, fixture_lines.sku
from inserted_orders
join fixture_lines on fixture_lines.placed_at = inserted_orders.placed_at;
```

Pass the injected `OrderSearch` bean to this caller. It returns IDs without accessing the order-line collection; filtering on a collection does not load that collection into the returned entity.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;

public final class OrderSearchExample {

    private OrderSearchExample() {
    }

    public static List<Long> recentPaidRedMugOrderIds(OrderSearch search) {
        OrderSearch.Filters filters = new OrderSearch.Filters(
                PurchaseOrder.Status.PAID,
                Instant.parse("2026-11-01T00:00:00Z"),
                "MUG-RED");

        return search.find(filters, 25).stream()
                .map(PurchaseOrder::getId)
                .toList();
    }
}
```

Check that the list contains only the ID of the November 8 order. Then omit one filter at a time. Omitting status should admit the November 10 order. Omitting the date should admit the October 31 order. Omitting SKU should admit the November 9 order. For the SKU-only counts, expect four red-mug lines but three orders containing a red mug. Those checks verify the rule that matters most: the search always reasons about orders, even when it needs line data to decide which orders qualify.

**Key points**
- Give every optional filter a test row it alone excludes.
- Include two matching child rows for one parent to catch accidental row multiplication.
- Verify the result first, then inspect the SQL and plan when you need to explain its cost.
