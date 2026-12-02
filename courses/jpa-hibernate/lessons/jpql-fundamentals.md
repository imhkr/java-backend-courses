# JPQL Fundamentals

Support opens the account page for `NORTH-17` and waits while the application loads a customer's entire order history. The Java code then throws away shipped orders, drops anything placed before November 1, and sorts what remains. The page only needs the newest 50 pending orders.

You could write SQL against `purchase_orders` and `customers`. But your application already has an object model: a `PurchaseOrder` entity, a Java class mapped to stored data, has a `customer` attribute and an `OrderStatus`. You want to express the filter in that vocabulary without asking Java to do the database's work.

After the change, PostgreSQL finds the matching orders, sorts them, and applies the limit. Hibernate turns the returned rows into `PurchaseOrder` objects. When two orders share a timestamp, the larger order ID comes first, so the choice of which order fits under the limit is no longer accidental.

The useful question is not whether you can avoid SQL. Hibernate still sends SQL. The question is which part you want to write yourself: the request in terms of your mapped objects, or the statement in terms of the database's tables and columns.

**JPQL, the Jakarta Persistence Query Language, expresses queries and bulk changes in terms of mapped Java entities and their attributes so a persistence provider can translate them into database operations.**

## Query the Object Model

A JPQL query starts from an **entity name**. In `from PurchaseOrder o`, `PurchaseOrder` is the name registered by `@Entity`; `o` is an alias, a short name for the order being considered. The entity is backed by `purchase_orders`, but that table name does not belong in the JPQL `from` clause.

An **attribute** is a mapped part of an entity. These classes use field access because `@Id` is on a field. That makes `o.placedAt` the JPQL name, even though the SQL column is `placed_at`. In a class that uses property access instead, JPQL uses the mapped Java property name, not necessarily the name of a backing field.

An **association** is an attribute that refers to another entity. The `customer` association tells Hibernate how an order relates to a customer. JPQL can follow that association without spelling out which foreign key column matches which primary key column.

```mermaid
flowchart LR
    O["PurchaseOrder"] -->|"customer"| C["Customer"]
    O -->|"maps to"| OT["purchase_orders"]
    C -->|"maps to"| CT["customers"]
    OT -->|"customer_id foreign key"| CT
```
1. `PurchaseOrder` reaches `Customer` through its mapped `customer` attribute. This is the path you write in JPQL.
2. `PurchaseOrder` maps to `purchase_orders`, where an order's identifier is stored in `order_id`.
3. `Customer` maps to `customers`, where a customer's identifier is stored in `customer_id`.
4. The `customer_id` foreign key in `purchase_orders` refers to `customers.customer_id`. Hibernate uses those columns to translate a join along `customer`.

Here is the model. The order stores its placement time as an `Instant`, a point on the UTC timeline. It stores the enum by name rather than by position, so SQL sees `PENDING`, not an integer that depends on enum declaration order.

```java
package com.example.orders;

public enum OrderStatus {
    PENDING, SHIPPED, CANCELLED
}
```

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity(name = "Customer")
@Table(name = "customers")
public class Customer {
    @Id
    @Column(name = "customer_id")
    private Long id;

    @Column(name = "account_code", nullable = false, unique = true)
    private String accountCode;

    protected Customer() {
    }

    public String getAccountCode() {
        return accountCode;
    }
}
```

```java
package com.example.orders;

import java.time.Instant;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity(name = "PurchaseOrder")
@Table(name = "purchase_orders")
public class PurchaseOrder {
    @Id
    @Column(name = "order_id")
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;

    @Column(name = "placed_at", nullable = false)
    private Instant placedAt;

    @Enumerated(EnumType.STRING)
    @Column(name = "order_status", nullable = false)
    private OrderStatus status;

    protected PurchaseOrder() {
    }

    public Long getId() {
        return id;
    }

    public Customer getCustomer() {
        return customer;
    }
}
```

Hibernate ORM implements Jakarta Persistence and also accepts HQL, the Hibernate Query Language. HQL includes JPQL and adds Hibernate-specific syntax. Both use mapped entity and attribute names. This lesson uses the standardized JPQL forms; a query accepted by Hibernate is not necessarily portable to another provider if it uses HQL extensions.

**Key points**
- JPQL and HQL reference mapped entities and attributes; SQL references tables and columns.
- In `from PurchaseOrder o`, `o` ranges over `PurchaseOrder` instances; it is not a SQL table alias.
- An association lets you write the relationship once in the mapping and follow it from queries.

## Write a Typed Query

The account page needs an entity result: `select o` asks for orders, not just their identifiers. A `TypedQuery<PurchaseOrder>` expresses that result type in Java. It does not make the query string compile-time checked; Hibernate still has to validate that string against the mappings.

The `where` clause contains the conditions an order must meet. A **named parameter** such as `:since` leaves a place for a value without making that value part of the query text. Call `setParameter("since", since)` without the colon. Binding an `Instant` or an `OrderStatus` also lets Hibernate apply the attribute's mapped database type.

```mermaid
flowchart LR
    Inputs["Account code and cutoff"] --> Bind["Bound values"]
    Bind --> Match["Matching pending orders"]
    Match --> Sort["Newest first with ID tie-breaker"]
    Sort --> Limit["At most 50 orders"]
```
1. `Account code and cutoff` are inputs to the lookup. They can vary without changing what the query means.
2. `Bound values` supplies the account code, the cutoff, and the fixed `PENDING` status separately from the JPQL text.
3. `Matching pending orders` keeps orders that belong to the account, have that status, and were placed at or after the cutoff.
4. `Newest first with ID tie-breaker` sorts by placement time, then by descending ID where timestamps match.
5. `At most 50 orders` applies the caller's validated limit after filtering and sorting. A caller may ask for fewer than 50.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;

import jakarta.persistence.EntityManager;
import jakarta.persistence.TypedQuery;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(readOnly = true)
public class OrderQueries {
    private final EntityManager entityManager;

    public OrderQueries(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public List<PurchaseOrder> findPending(
            String accountCode, Instant since, int limit) {
        if (limit < 1 || limit > 50) {
            throw new IllegalArgumentException("limit must be between 1 and 50");
        }

        TypedQuery<PurchaseOrder> query = entityManager.createQuery("""
                select o
                from PurchaseOrder o
                join o.customer c
                where c.accountCode = :accountCode
                  and o.status = :status
                  and o.placedAt >= :since
                order by o.placedAt desc, o.id desc
                """, PurchaseOrder.class);

        query.setParameter("accountCode", accountCode); // Bind data, not JPQL text.
        query.setParameter("status", OrderStatus.PENDING);
        query.setParameter("since", since);
        query.setMaxResults(limit); // Bound the result before execution.
        return query.getResultList();
    }

    public long countPending(String accountCode, Instant since) {
        return entityManager.createQuery("""
                select count(o)
                from PurchaseOrder o
                join o.customer c
                where c.accountCode = :accountCode
                  and o.status = :status
                  and o.placedAt >= :since
                """, Long.class)
                .setParameter("accountCode", accountCode)
                .setParameter("status", OrderStatus.PENDING)
                .setParameter("since", since)
                .getSingleResult();
    }
}
```

`join o.customer c` is an **inner join**: an order contributes only if the relationship produces a matching customer row. The same account condition can be written as `o.customer.accountCode = :accountCode`; navigating through the association in that expression also has inner-join semantics. The explicit alias is helpful when several conditions refer to the customer. This join does not multiply order rows because each order refers to one customer.

Use `getResultList()` for a lookup that can return zero or many orders. No match produces an empty list. `countPending` shows a **scalar result**, a value rather than an entity. An ungrouped `count(o)` produces one `Long`, including `0L` for no matches, so `getSingleResult()` fits that query. Don't issue the count just to find out how many orders are in the returned list. It is a second database operation that counts all matches, not just the limited result.

`@Transactional(readOnly = true)` sets up the read unit of work when the service is called through Spring. Read-only is a hint at the Spring transaction boundary, not a portable rule that every provider enforces identically. If PostgreSQL actually runs the transaction in read-only mode, it rejects writes to ordinary tables.

**Key points**
- Bind values with `setParameter`; keep the JPQL text fixed.
- Use `setMaxResults` for a portable limit and a unique tie-breaker for predictable ordering.
- Match the result API to the query: a list for zero or many entities, one value for an ungrouped count.

## Under the Hood

At startup, Hibernate reads the entity mappings and builds a `SessionFactory`, its implementation of the Jakarta Persistence `EntityManagerFactory` contract. The factory holds the mapping information needed to connect `PurchaseOrder.customer` to a foreign key and `PurchaseOrder.status` to a string column. It does not prepare the dynamic text block in `findPending` just because Spring created the service.

At run time, a call through the Spring transaction proxy starts or joins a transaction. In this single-database Spring Boot application, `JpaTransactionManager` makes the transaction's `EntityManager` available on the calling thread. The injected `EntityManager` is a shared proxy: `SharedEntityManagerCreator` supplies the proxy that delegates to the current transaction's manager. Sharing that proxy in a singleton service does not share a Hibernate session between requests.

The following sequence starts after the transaction is available. `JDBC` is the Java database API used to send the SQL and read the results.

```mermaid
sequenceDiagram
    participant App as Service
    participant Hib as Hibernate
    participant Q as Query engine
    participant J as JDBC
    participant Pg as PostgreSQL
    App->>Hib: createQuery
    Hib->>Q: Resolve JPQL
    Q-->>Hib: Typed query meaning
    Hib-->>App: Return TypedQuery
    App->>Hib: Bind values and set limit
    App->>Hib: getResultList
    Hib->>Hib: Resolve select query plan
    Hib->>Hib: Execute plan and build or reuse SQL and result mapping
    Hib->>J: Prepare bind and execute
    J->>Pg: Send SQL and values
    Pg-->>J: Matching rows
    J-->>Hib: ResultSet
    Hib-->>App: Managed orders
```
1. `Service` calls `createQuery` with the JPQL text and `PurchaseOrder.class`. The shared proxy delegates the call to `Hibernate`.
2. `Hibernate` asks the `Query engine` to resolve the text. On a cache miss, the engine parses the text and checks entity names, attribute paths, and the selection against the mapping information.
3. The `Query engine` returns the typed meaning of the query to `Hibernate`. Hibernate returns a `TypedQuery` to `Service`; the order lookup has not executed yet.
4. `Service` sets the parameter values and the limit on the `Hibernate` query object. These settings belong to this execution, not to a shared interpretation.
5. `Service` calls `getResultList`. The Hibernate query object resolves a select query plan, reusing a cached plan when possible. Executing that plan builds or reuses the JDBC SQL and result mapping.
6. `Hibernate` uses `JDBC` to prepare the statement, bind the values, and execute it. `JDBC` communicates the SQL and values to `PostgreSQL`.
7. `PostgreSQL` applies the join, filters, ordering, and limit and returns matching rows to `JDBC`. The driver exposes the returned columns to `Hibernate` through a `ResultSet`.
8. `Hibernate` assembles or reuses the order objects and returns them to `Service`. They are managed by the current persistence context at that point, before control leaves the transaction.

### From Query Text to SQL

Inside Hibernate, the `QueryEngine` can find an existing interpretation in its `QueryInterpretationCache`. When it needs a new one, `StandardHqlTranslator` parses the text and uses `SemanticQueryBuilder` to build the **Semantic Query Model**, or SQM. This is a tree of operations expressed in terms of the mapped model: select an order, join its customer, compare the account code with a parameter. It is not yet a tree of SQL tables and columns. That distinction explains why a misspelled attribute can fail at `createQuery`, before the application sends this `SELECT`.

Hibernate represents the query object with `SqmQueryImpl` (named `QuerySqmImpl` before Hibernate 7). Its parameter bindings and result limit are separate from the interpretation that can be reused. Two calls for different accounts don't need different JPQL strings or different parse trees. They do need separate bound values.

For this kind of selection, `ConcreteSqmSelectQueryPlan` coordinates execution. Hibernate converts the SQM to a **SQL abstract syntax tree**, a structured representation of the relational statement. It then renders SQL using rules supplied by the **dialect**, the part of Hibernate that describes the target database's SQL capabilities. `PostgreSQLDialect` contributes PostgreSQL-specific rules. The dialect is not a string-replacement step that swaps field names for column names; Hibernate resolves the mapping first, then renders the relational operations.

The SQL below is representative. Hibernate chooses the aliases, column order, and limit syntax; the `?` markers are JDBC placeholders, not text to paste into `psql`.

```sql
select o.order_id, o.customer_id, o.placed_at, o.order_status
from purchase_orders o
join customers c on c.customer_id = o.customer_id
where c.account_code = ?
  and o.order_status = ?
  and o.placed_at >= ?
order by o.placed_at desc, o.order_id desc
fetch first ? rows only;
```

Hibernate binds values to a JDBC `PreparedStatement` and executes it. The mapped enum becomes a string value, and the cutoff is bound as a temporal value. PostgreSQL, not Hibernate, chooses the database execution plan: for example, whether to use an index or scan rows. Reusing Hibernate's interpretation or execution plan does not mean PostgreSQL reuses a plan, and neither form of plan reuse means the result rows are cached.

### From Rows to Java Objects

The **persistence context** is the session's record of managed objects. Hibernate keeps an identity map, a lookup keyed by entity identity. For a result row with order ID `102`, it can use an `EntityKey` to find the existing managed order rather than create a second Java object for that identity. A query can still execute against the database even when all its resulting entities are already managed.

On a read-write path, Hibernate may first **flush**, meaning it sends pending changes to the database, if the query needs to see those changes under automatic flush rules. The SQL trace can therefore show writes before a `SELECT`. The read-only lookup here is not intended to modify managed objects.

The service call, query processing, JDBC execution, and result assembly are synchronous on the calling application thread. While the database responds, that thread waits, and the query occupies a database connection. Parsing reuse can't make a slow SQL plan or a large result cheap.

### See It Yourself

Put this in `application.yml` and activate `jpql-trace` locally. Disabling Open EntityManager in View keeps a web request from retaining an entity manager for use after the service transaction. The logging profile is separate so normal runs do not print parameter values.

```yaml
spring:
  jpa:
    open-in-view: false
---
spring:
  config:
    activate:
      on-profile: jpql-trace
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Set a breakpoint in `StandardHqlTranslator.translate` and run the test at the end of the lesson in a fresh JVM. The first call for a query can stop in translation; a later call can reuse its interpretation and still print another SQL execution. Check the bind log for `NORTH-17` and `PENDING`. Keep bind tracing out of production unless you have a specific, controlled reason to collect it: parameter values can contain sensitive data.

**Key points**
- Hibernate builds mapping metadata at startup and interprets a dynamic JPQL string when you create the query.
- Hibernate plans and renders SQL; PostgreSQL chooses how to execute it.
- The persistence context reuses entity identities, not arbitrary query results.

## Keep Queries Predictable in Production

The first failure mode is writing SQL names in a JPQL string. A related failure is splicing a value into the query instead of binding it. Both are valid Java, so neither is caught by a successful Java build.

```java
package com.example.orders;

import java.util.List;

import jakarta.persistence.EntityManager;

public class WrongOrderQueries {
    private final EntityManager entityManager;

    public WrongOrderQueries(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public List<PurchaseOrder> usingSqlNames() {
        return entityManager.createQuery("""
                select o from purchase_orders o
                where o.order_status = :status
                """, PurchaseOrder.class) // Wrong: table and column names in JPQL.
                .setParameter("status", OrderStatus.PENDING)
                .getResultList();
    }

    public List<PurchaseOrder> concatenatingInput(String accountCode) {
        return entityManager.createQuery("""
                select o
                from PurchaseOrder o
                join o.customer c
                where c.accountCode = '%s'
                  and o.status = :status
                """.formatted(accountCode), PurchaseOrder.class) // Wrong: input becomes query text.
                .setParameter("status", OrderStatus.PENDING)
                .getResultList(); // Wrong for this page: no limit.
    }
}
```

The first method fails because `purchase_orders` is not a registered entity name. The second may appear to work for `NORTH-17`, but a quote in an input can break the query, and untrusted input can change its meaning. Formatting in an account code also creates different query text for each account, making interpretation reuse harder. `OrderQueries.findPending` fixes both problems: mapped names in the text, bound values outside it, and an explicit result limit.

A limit protects how many orders you receive; it does not cap how many rows PostgreSQL must examine. Without a useful access path, PostgreSQL can still scan many orders to find the newest 50 that qualify. Conversely, an unlimited entity result can occupy the connection longer and consume heap for the returned list and managed entities. A test with six orders will not expose either cost.

```mermaid
flowchart TD
    Slow["Slow order lookup"] --> Trace["Count statements and capture SQL"]
    Trace -->|"one slow statement"| Plan["Inspect PostgreSQL plan"]
    Trace -->|"repeated selects"| Access["Check association access"]
    Plan -->|"scan or sort an index might help"| Index["Test an index"]
```
1. `Slow order lookup` is the symptom. Start at `Count statements and capture SQL` to separate time spent in one statement from time spent making many trips.
2. If there is `one slow statement`, go to `Inspect PostgreSQL plan`. Check what the database read, filtered, and sorted.
3. If there are `repeated selects`, go to `Check association access`. The initial query may be fast while later Java code issues additional selects as it uses related objects.
4. From `Inspect PostgreSQL plan`, go to `Test an index` if the database reads or sorts more rows than the result suggests. Compare plans on representative data before adopting the index.

For the single-statement path, substitute representative values in the captured SQL and inspect a plan in a test or staging database. `EXPLAIN ANALYZE` actually executes the statement. A plan using literal values is useful evidence, but it need not match every plan the application gets through a prepared statement.

```sql
explain (analyze, buffers)
select o.order_id, o.customer_id, o.placed_at, o.order_status
from purchase_orders o
join customers c on c.customer_id = o.customer_id
where c.account_code = 'NORTH-17'
  and o.order_status = 'PENDING'
  and o.placed_at >= timestamptz '2026-11-01 00:00:00+00'
order by o.placed_at desc, o.order_id desc
fetch first 50 rows only;
```

If PostgreSQL finds the customer first, an index on the orders can help it walk that customer's pending orders in the requested order. The first two columns support equality conditions; the remaining columns support the time range and the ordering. Test rather than assume the planner will prefer it. An index takes disk space and adds work to inserts and status changes.

```sql
create index purchase_orders_customer_status_placed_id_idx
    on purchase_orders (customer_id, order_status, placed_at desc, order_id desc);
```

Don't extend the limited lookup by adding a **collection fetch join**, which loads all elements of a to-many association alongside each root entity. One root can then occupy several SQL rows, so limiting rows and limiting roots are different operations. Hibernate ORM 7.4 can silently return all results for a paged collection fetch query if the same JPQL was run unpaged first. Keep the limit on the root query: page the IDs first and load their data separately, or use batch fetching, which loads related data for several roots in one follow-up query.

**Key points**
- Java compilation cannot validate names or protect values embedded in a JPQL string.
- A bounded result protects application memory, but measuring the SQL tells you how much work the database still does.
- Keep limits and collection fetch joins out of the same query.

## What JPQL Is NOT

JPQL is a good default when the mapped model expresses the query well. It doesn't decide which database features you need, which related objects the caller will use, or how a change should interact with objects already loaded in memory.

```mermaid
flowchart TD
    Need["What does the operation need?"]
    Need -->|"SQL-only syntax"| Native["Native SQL"]
    Need -->|"Related object now"| Fetch["Fetch join"]
    Need -->|"One change across many rows"| Bulk["Bulk update"]
```
1. Start at `What does the operation need?` rather than assuming a normal entity selection covers every case.
2. Follow `SQL-only syntax` to `Native SQL` if the statement needs a feature that your query language cannot express in the required form.
3. Follow `Related object now` to `Fetch join` when you need both the selected entity and an associated entity initialized as part of this lookup.
4. Follow `One change across many rows` to `Bulk update` when the database can apply the rule directly and you don't need per-entity processing.

### Native SQL by Another Name

**Native SQL** is SQL you supply directly instead of asking Hibernate to translate JPQL. PostgreSQL's `DISTINCT ON` is one example of syntax that isn't JPQL. This statement keeps the first order for each customer according to the given sort order:

```sql
select distinct on (customer_id) customer_id, order_id
from purchase_orders
order by customer_id, placed_at desc, order_id desc;
```

Use SQL directly when the database feature or the control over the statement is worth depending on that database and its physical schema. Native SQL is not automatically faster. If a native statement and generated SQL produce equivalent database plans and return equivalent data, changing the language you wrote them in isn't a database optimization. Compare the statements and the cost of assembling their results before choosing.

### A Fetch Instruction Just Because It Joins

The `join o.customer c` in `findPending` lets PostgreSQL filter by the customer. It does not tell Hibernate to initialize `o.customer` in each returned order. A **fetch join** does: it asks Hibernate to load the association as part of the query. For a detail lookup where you know the caller needs the customer, make that choice explicit.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderDetailsQueries {
    private final EntityManager entityManager;

    public OrderDetailsQueries(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public PurchaseOrder findWithCustomer(long orderId) {
        return entityManager.createQuery("""
                select o
                from PurchaseOrder o
                join fetch o.customer
                where o.id = :orderId
                """, PurchaseOrder.class) // Fetch the customer as part of this lookup.
                .setParameter("orderId", orderId)
                .getSingleResultOrNull();
    }
}
```

The primary key makes the match unique. `getSingleResultOrNull()` returns `null` when no order matches. Unlike loading a collection, loading this one customer doesn't multiply order rows. It still retrieves customer state, so don't add it to a list lookup whose caller never reads the customer.

### An Entity-by-Entity Update API

JPQL `update` and `delete` are **bulk operations**: they apply a change to all matches without loading and mutating each matching entity. That saves object work, but it also skips per-entity lifecycle processing and does not update already-managed objects to reflect the change.

```java
package com.example.orders;

import java.time.Instant;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderBulkUpdates {
    private final EntityManager entityManager;

    public OrderBulkUpdates(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public int cancelPendingBefore(Instant cutoff) {
        entityManager.flush();
        int changed = entityManager.createQuery("""
                update PurchaseOrder o
                set o.status = :cancelled
                where o.status = :pending and o.placedAt < :cutoff
                """)
                .setParameter("cancelled", OrderStatus.CANCELLED)
                .setParameter("pending", OrderStatus.PENDING)
                .setParameter("cutoff", cutoff)
                .executeUpdate();
        entityManager.clear(); // Stop reusing managed objects with pre-update state.
        return changed;
    }
}
```

Run this as a dedicated write operation that owns its persistence context. The flush sends pending changes before the bulk update; the clear detaches **all** managed objects, not just orders. Clearing doesn't repair objects the caller still holds. If cancellation requires a per-order check or callback, load and change the entities instead. Bulk SQL also still needs to find and lock the rows it changes, so avoiding Java object allocation doesn't make a large write free.

**Key points**
- Use native SQL for a concrete database feature or measured need, not for presumed speed.
- A normal join lets you query an association; a fetch join tells Hibernate to load it.
- Bulk changes bypass managed object updates and require a deliberate persistence-context boundary.

## Putting It All Together

A useful test must prove more than “the query returns an order.” Give it records that would slip through if you omitted an account filter, a status filter, or the cutoff. Use two identical timestamps to exercise tie-breaking. To verify that the ID tie-breaker is present, inspect the generated `ORDER BY` as well. Then reduce the limit to prove that the right two orders survive.

```mermaid
flowchart LR
    Seed["Six orders"] --> Match["Three matching orders"]
    Match --> Sort["102 then 101 then 106"]
    Sort --> Cap["102 then 101 with limit 2"]
```
1. `Six orders` seeds two customers and a mix of statuses and timestamps, including one order exactly at the cutoff.
2. `Three matching orders` excludes the shipped order, the other customer's order, and the order placed one second too early.
3. `102 then 101 then 106` puts the two newer orders first. The newer pair shares a timestamp, so descending ID puts `102` ahead of `101`; `106` is included at the cutoff.
4. `102 then 101 with limit 2` removes `106` only after ordering. That is the result the smaller request must return.

Use `spring-boot-starter-data-jpa` and the `org.postgresql:postgresql` driver. For the integration test, add `spring-boot-starter-test` and the Testcontainers modules `testcontainers-postgresql` and `testcontainers-junit-jupiter`, both under `org.testcontainers`. If your course project already has a Spring Boot entry point in this package or a parent package, keep it. Otherwise, this one is sufficient:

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

The test creates its schema in a disposable PostgreSQL container. `@Sql` inserts the fixture before the test calls the service. The test itself is not transactional, so each call goes through the service's own transaction boundary.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.jdbc.Sql;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

import static org.junit.jupiter.api.Assertions.assertEquals;

@Testcontainers
@SpringBootTest(properties = "spring.jpa.hibernate.ddl-auto=create-drop")
class OrderQueriesTest {
    @Container
    static final PostgreSQLContainer POSTGRES = new PostgreSQLContainer("postgres:19");

    private final OrderQueries queries;

    @Autowired
    OrderQueriesTest(OrderQueries queries) {
        this.queries = queries;
    }

    @DynamicPropertySource
    static void configureDatabase(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
    }

    @Test
    @Sql(statements = {
            """
            insert into customers (customer_id, account_code)
            values (1, 'NORTH-17'), (2, 'SOUTH-08');
            """,
            """
            insert into purchase_orders (order_id, customer_id, placed_at, order_status)
            values
                (101, 1, '2026-11-02T09:00:00Z', 'PENDING'),
                (102, 1, '2026-11-02T09:00:00Z', 'PENDING'),
                (103, 1, '2026-11-05T00:00:00Z', 'SHIPPED'),
                (104, 2, '2026-11-05T00:00:00Z', 'PENDING'),
                (105, 1, '2026-10-31T23:59:59Z', 'PENDING'),
                (106, 1, '2026-11-01T00:00:00Z', 'PENDING');
            """
    })
    void filtersOrdersBeforeApplyingADeterministicLimit() {
        Instant since = Instant.parse("2026-11-01T00:00:00Z");

        assertEquals(List.of(102L, 101L, 106L), orderIds(since, 50));
        assertEquals(List.of(102L, 101L), orderIds(since, 2));
        assertEquals(3L, queries.countPending("NORTH-17", since));
    }

    private List<Long> orderIds(Instant since, int limit) {
        return queries.findPending("NORTH-17", since, limit).stream()
                .map(PurchaseOrder::getId)
                .toList();
    }
}
```

With Docker running, use Maven to run the test and see the SQL and parameter binds:

```bash
mvn -Dtest=OrderQueriesTest -Dspring.profiles.active=jpql-trace test
```

The two list calls express the same JPQL and bind the same match criteria. They differ in the result limit. The count is a separate SQL operation. Once those semantics are correct, turn off the trace and use representative data to measure how much work PostgreSQL does. The six-row test protects the behavior, not the performance.

**Key points**
- Test exclusions, a cutoff boundary, a timestamp tie, and the effect of the limit.
- Use the actual database to check that the mapping, parameter types, and rendered SQL work together.
- Write JPQL for the object-model intent; read the SQL and database plan to understand the cost.
