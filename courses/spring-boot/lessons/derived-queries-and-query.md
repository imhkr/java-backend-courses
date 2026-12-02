# Derived Queries and @Query

At 09:00, the warehouse team opens its dispatch queue. It needs the oldest ready orders first, and the screen should show at most 50. The first implementation loads every ready order, sorts the list in Java, and keeps the first 50. It works with sample data.

After a weekend backlog, the database sends thousands of rows for the same screen. Hibernate turns those rows into Java objects, most of which the application throws away. The fix is to put the filter, order, and limit in the repository method so PostgreSQL can do that work before sending anything back.

The next request is different: show the total value of ready orders for each warehouse. A long method name can express more filters, but it cannot express the grouped result the team needs. This time, the developer writes the query and gives the method a name that describes the report.

Finally, operations needs to delete orders already marked `EXPIRED` that were created before a cutoff. That looks like another repository method, but it changes rows instead of reading them. Now the team must decide whether to delete entities one by one or issue one bulk statement, and what should happen to entities already loaded in memory.

**A derived query is built by Spring Data JPA from a repository method name, while `@Query` supplies the query text explicitly.**

## Start With the Method Contract

A repository method is a contract: it says which records qualify, how many results the caller receives, and what shape those results have. Decide those things before choosing the method name. For the dispatch queue, the contract is “up to 50 ready orders from one warehouse, at or after a cutoff, oldest first.” For the report, it is “one total per warehouse that has qualifying orders.” Those contracts need different query shapes, even though both read the same table.

```mermaid
flowchart TD
    Need["Repository method contract"] --> Choice{"What must the database do?"}
    Choice -->|Filter and order mapped data| Derived["Derived method"]
    Choice -->|Group and aggregate orders| Jpql["JPQL with @Query"]
    Choice -->|Use a PostgreSQL feature| Sql["Native SQL with @Query"]
```
1. **Repository method contract** starts with the caller’s needs, so a convenient method name does not accidentally define the feature.
2. **What must the database do?** separates straightforward filtering and ordering from this grouped aggregate or a database-specific operation. A derived method can also return a projection; the aggregation, not the projection alone, is why the report uses `@Query`.
3. **Derived method** handles straightforward filters and ordering over mapped Java properties.
4. **JPQL with @Query** makes grouping or a custom selection explicit while referring to mapped entities and their properties.
5. **Native SQL with @Query** lets you use PostgreSQL syntax directly and take responsibility for the physical table and column names.

Jakarta Persistence, usually called JPA, defines how Java objects map to relational data. An *entity* is a Java type with that mapping. Hibernate implements JPA in this application, and Spring Data JPA supplies implementations of the repository interfaces you write. In a Spring Boot project, add `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. JDBC is the Java API Hibernate uses to send SQL to the database. Put the following public types in separate files under `com.example.dispatch`, beneath your Boot application’s package. The examples assume the database schema matches the entity mapping.

```java
package com.example.dispatch;

public enum OrderStatus {
    READY,
    SHIPPED,
    EXPIRED
}
```

```java
package com.example.dispatch;

import java.math.BigDecimal;
import java.time.Instant;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "dispatch_orders")
public class DispatchOrder {

    @Id
    private Long id;

    @Column(name = "warehouse_code", nullable = false, length = 32)
    private String warehouseCode;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private OrderStatus status;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt;

    @Column(nullable = false, precision = 12, scale = 2)
    private BigDecimal amount;

    protected DispatchOrder() {
    }

    public DispatchOrder(Long id, String warehouseCode, OrderStatus status,
                         Instant createdAt, BigDecimal amount) {
        this.id = id;
        this.warehouseCode = warehouseCode;
        this.status = status;
        this.createdAt = createdAt;
        this.amount = amount;
    }

    public Long getId() {
        return id;
    }
}
```

The entity is named `DispatchOrder`; the table is named `dispatch_orders`. Because `@Id` goes on a field, JPA uses field access for this mapping. The persistent Java property is `createdAt` even though the database column is `created_at`. That distinction matters: derived methods and JPQL use `createdAt`; native SQL uses `created_at`. The examples assign IDs explicitly to keep ID generation out of the query discussion.

### Read a derived query aloud

`findTop50ByWarehouseCodeAndStatusAndCreatedAtGreaterThanEqualOrderByCreatedAtAscIdAsc` splits at `By`. The part before `By` says to read at most 50 results. The part after `By`, up to `OrderBy`, contains three conditions joined by `And`. `WarehouseCode` and `Status` use equality; `CreatedAtGreaterThanEqual` includes an order timestamp exactly equal to the cutoff. The trailing `OrderByCreatedAtAscIdAsc` sorts by creation time and then by ID.

The second sort field is not decoration. Two orders can have the same timestamp. If only the timestamp is in the order clause, either order can appear first, and the boundary at row 50 can move between executions over unchanged data. The ID makes the order deterministic for a given set of rows. It does not stop a new order from changing that set.

`LessThan` excludes the boundary, `IsNull` tests for a missing value without a method parameter, and `In` takes a collection of candidates. `Or` joins alternatives, but it does not let you put parentheses wherever you want. For example, `findByWarehouseCodeAndStatusOrStatus` means `(warehouseCode matches AND status matches the first value) OR status matches the second value`. That second branch can return orders from every warehouse. If you mean “this warehouse and either of these statuses,” use `findByWarehouseCodeAndStatusIn` or write the grouping explicitly.

**Key points**
- Decide the filter, result shape, order, and row limit before naming the method.
- Derived method names refer to mapped Java properties, not SQL column names.
- Use a unique tie-breaker when the result is ordered and limited.

## Write the Reads and the Writes

The report uses JPQL, the Jakarta Persistence Query Language. JPQL queries mapped entities and their properties rather than physical tables and columns. A *projection* is a result that contains only the selected values instead of a whole entity. Here, a JPQL constructor expression builds a projection with a warehouse code and a total amount. Assume all orders in this example use the same currency; summing amounts in different currencies would give a meaningless number.

```java
package com.example.dispatch;

import java.math.BigDecimal;

public record WarehouseTotal(String warehouseCode, BigDecimal totalAmount) {
}
```

```java
package com.example.dispatch;

import java.time.Instant;
import java.util.List;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface DispatchOrderRepository extends JpaRepository<DispatchOrder, Long> {

    List<DispatchOrder>
    findTop50ByWarehouseCodeAndStatusAndCreatedAtGreaterThanEqualOrderByCreatedAtAscIdAsc(
            String warehouseCode, OrderStatus status, Instant cutoff);

    @Query("""
            select new com.example.dispatch.WarehouseTotal(
                orders.warehouseCode, sum(orders.amount))
            from DispatchOrder orders
            where orders.status = :status
            group by orders.warehouseCode
            order by orders.warehouseCode
            """)
    List<WarehouseTotal> totalByWarehouse(@Param("status") OrderStatus status);

    @Query(value = """
            select distinct on (warehouse_code) *
            from dispatch_orders
            where status = 'READY'
            order by warehouse_code, created_at desc, id desc
            """, nativeQuery = true)
    List<DispatchOrder> latestReadyOrderPerWarehouse();

    long deleteByStatusAndCreatedAtLessThan(OrderStatus status, Instant cutoff);

    long removeByStatusAndCreatedAtLessThan(OrderStatus status, Instant cutoff);

    @Modifying(flushAutomatically = true, clearAutomatically = true)
    @Query("""
            delete from DispatchOrder orders
            where orders.status = :status and orders.createdAt < :cutoff
            """)
    int purgeInBulk(@Param("status") OrderStatus status, @Param("cutoff") Instant cutoff);
}
```

In `totalByWarehouse`, `:status` is a named parameter. `@Param("status")` tells Spring Data which Java argument supplies its value. The argument is bound separately from the query text. `sum` over this `BigDecimal` property produces a `BigDecimal`, matching the record constructor. A warehouse with no matching orders produces no group and therefore no row, not a row with a zero total.

`latestReadyOrderPerWarehouse` shows why you might choose native SQL. PostgreSQL’s `distinct on (warehouse_code)` keeps the first row per warehouse according to the `order by` clause. Descending timestamps pick the latest ready order, and descending IDs break ties. The result contains the columns Hibernate needs to map a `DispatchOrder`. The trade-off is that changing a physical column name, the stored status representation, or the database dialect can break this method even if the Java entity API stays the same.

### Pick delete semantics before picking a method name

Both `deleteBy` and `removeBy` exist. The two derived methods shown here are synonyms: Spring Data selects the matching entities and asks JPA to remove each one. Keep just one of the synonyms in a real interface. Per-entity removal matters when an entity callback, such as a method annotated `@PreRemove`, must run or when deletion relies on JPA remove cascades to related entities.

`purgeInBulk` takes a different path. `@Modifying` tells Spring Data to execute this declared `@Query` as a data-changing statement and return its affected-entity count, not to read a result list. A bulk JPQL delete does not run per-entity callbacks or JPA remove cascades. Database rules still apply: foreign-key restrictions can reject the statement, and a database `ON DELETE CASCADE` can delete related rows independently of JPA.

```mermaid
flowchart TD
    Delete["Expired orders to delete"] --> Need{"Need per-entity removal?"}
    Need -->|Yes| Select["Select matching entities"]
    Select --> Remove["Remove each entity"]
    Need -->|No| Bulk["Run bulk DELETE"]
    Remove --> Commit["Commit transaction"]
    Bulk --> Commit
```
1. **Expired orders to delete** defines the affected set: in this example, orders marked `EXPIRED` with timestamps strictly before the cutoff.
2. **Need per-entity removal?** asks whether application behavior, such as callbacks or JPA remove cascades, must run for each order.
3. **Select matching entities** is the derived-delete route. Spring Data loads the selected orders so JPA can remove them as entities.
4. **Remove each entity** schedules removal through JPA. Hibernate can send the resulting SQL during a flush, which synchronizes pending changes with the database.
5. **Run bulk DELETE** sends a set-based statement without loading each matched order.
6. **Commit transaction** makes the changes durable. A count returned by either method is not evidence that the surrounding transaction has committed.

A transaction groups database work into a unit that commits or rolls back. Declared repository query methods do not get transaction settings merely because the interface extends `JpaRepository`. In particular, `@Modifying` changes the execution mode, not the transaction boundary. Put that boundary on the service operation that owns the work. Calling a Spring-managed service from another bean through its proxy makes these annotations effective.

```java
package com.example.dispatch;

import java.time.Instant;
import java.util.List;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class DispatchQueries {

    private final DispatchOrderRepository orders;

    public DispatchQueries(DispatchOrderRepository orders) {
        this.orders = orders;
    }

    @Transactional(readOnly = true)
    public List<DispatchOrder> readyQueue(String warehouseCode, Instant cutoff) {
        return orders
                .findTop50ByWarehouseCodeAndStatusAndCreatedAtGreaterThanEqualOrderByCreatedAtAscIdAsc(
                        warehouseCode, OrderStatus.READY, cutoff);
    }

    @Transactional(readOnly = true)
    public List<WarehouseTotal> readyTotals() {
        return orders.totalByWarehouse(OrderStatus.READY);
    }

    @Transactional
    public long purgeWithEntityRemoval(Instant cutoff) {
        return orders.deleteByStatusAndCreatedAtLessThan(OrderStatus.EXPIRED, cutoff);
    }

    @Transactional
    public int purgeWithoutEntityRemoval(Instant cutoff) {
        return orders.purgeInBulk(OrderStatus.EXPIRED, cutoff);
    }
}
```

**Key points**
- Use JPQL for mapped entities and projections; choose native SQL when a database feature earns the portability cost.
- `deleteBy` and `removeBy` both support per-entity deletion.
- A bulk `@Query` needs `@Modifying` and an active write transaction.

## Under the Hood

Start with the line `orders.findTop50ByWarehouseCodeAndStatusAndCreatedAtGreaterThanEqualOrderByCreatedAtAscIdAsc(...)`. `orders` is a Spring Data repository proxy, an object implementing your interface that directs calls to the right implementation. In a regular JVM run without AOT processing, there is no generated Java source file containing the body of that method. AOT processing can generate repository source, but this lesson follows the regular runtime path. The route is selected when the repository is initialized and followed when a caller invokes it.

### Repository initialization

In a typical Boot application using Hibernate, JPA configuration creates an `EntityManagerFactory`, which holds entity-mapping metadata and creates entity managers. An `EntityManager` is the JPA interface for querying entities and tracking changes to them. Boot’s repository configuration registers a `JpaRepositoryFactoryBean` for each detected JPA repository interface. It uses `JpaRepositoryFactory` to create the proxy. Base operations such as `save` have an implementation in `SimpleJpaRepository`; the derived method in this lesson does not go there.

`QueryExecutorMethodInterceptor` resolves query methods through a `QueryLookupStrategy` and keeps a mapping from Java `Method` objects to `RepositoryQuery` objects. Resolution normally happens at startup with eager repository initialization. Under the default `CREATE_IF_NOT_FOUND` strategy, Spring Data looks for a declared query first and derives one only if it finds none. An explicit `@Query` takes precedence over a matching named query, which is a query registered under a name. An invalid declared query is not a request to fall back to derivation.

For the queue method, Spring Data JPA creates a `PartTreeJpaQuery`. Its `PartTree` represents the method name as a subject and a predicate. The subject carries the `Top50` limit. The predicate groups conditions into alternatives joined by `Or`, with conditions inside each alternative joined by `And`; it also carries the static sort. Property paths are resolved against `DispatchOrder`. A typo like `CreatedOn` therefore ordinarily stops an eagerly initialized repository from starting instead of waiting for the first request. This is a check against the Java model, not a test that the live database has a usable index or even the expected column.

For the explicit JPQL methods, Spring Data uses `SimpleJpaQuery` and asks the provider to validate the JPQL when creating the repository query. Native methods use `NativeJpaQuery`; do not expect the same validation of PostgreSQL syntax or physical column names at startup. None of these steps executes the queue read or fetches its first 50 orders.

### One queue read at run time

A *persistence context* is the entity manager’s set of tracked entity instances, keyed by entity type and identifier. With Spring’s `JpaTransactionManager`, the service transaction gives the repository access to a transaction-bound entity manager on the calling thread. The call is synchronous: for a servlet request, the request thread waits while Hibernate obtains a connection as needed and JDBC waits for PostgreSQL. No part of the repository method name moves that work to another Java thread.

```mermaid
sequenceDiagram
    participant S as Service
    participant P as Proxy
    participant Q as Derived query
    participant H as Hibernate
    participant D as PostgreSQL
    S->>P: Call queue method
    P->>Q: Execute resolved query with arguments
    Q->>H: Create query from generated JPQL, bind values, set max results to 50
    Q->>H: Request result list
    H->>D: Execute SQL over JDBC
    D-->>H: Return matching rows
    H-->>Q: Return managed orders
    Q-->>P: Return list
    P-->>S: Deliver queue result
```
1. **Service** calls the queue method on **Proxy** inside the read transaction started at the service boundary. It passes the warehouse, status, and cutoff.
2. **Proxy** uses `QueryExecutorMethodInterceptor` to find the repository query for that method and dispatches the arguments to **Derived query**, the `PartTreeJpaQuery`.
3. **Derived query** uses JPQL generated from the parsed `PartTree`, reusing the prepared query text when applicable. Spring Data creates an executable query through the entity manager, binds the arguments, and applies the 50-row maximum with `setMaxResults(50)`.
4. **Derived query** requests the result list from **Hibernate** with `getResultList()`. That call asks for the rows, not just a query description.
5. **Hibernate** translates the query to PostgreSQL SQL and executes it over JDBC with bound values. **PostgreSQL** chooses an execution plan and applies the filters, ordering, and row limit.
6. **PostgreSQL** sends matching rows to **Hibernate**. It can still inspect more than 50 rows to find the requested 50, depending on its plan.
7. **Hibernate** maps the rows to `DispatchOrder` instances. If an order is already tracked by identifier in the persistence context, Hibernate uses the managed instance rather than adding a second object for that same identity.
8. **Derived query** returns the list to **Proxy**. No Java sort or truncation is needed for this query.
9. **Proxy** delivers the queue result to **Service**. The surrounding transaction interceptor finishes the transaction when the service operation exits.

For the JPQL report, the proxy dispatch works the same way, but it dispatches to a `SimpleJpaQuery` resolved at repository initialization. That query uses the declared JPQL rather than JPQL generated from a `PartTree`. The database computes the totals and Hibernate constructs one `WarehouseTotal` per result row. These records are not entities and do not enter the persistence context. For native SQL, the database interprets the SQL text directly; Hibernate still handles execution and maps the returned rows.

For the derived delete, Spring Data reads a result list and calls `EntityManager.remove` for each matching entity. The bulk method instead calls `Query.executeUpdate()`. JPA does not reconcile managed objects with rows changed by bulk statements. The `flushAutomatically` flag explicitly flushes pending changes before the statement; `clearAutomatically` clears the persistence context after successful execution. Clearing detaches **all** managed entities in that context, not just expired orders. A Java reference you already hold still points at the same object, but that object is no longer tracked there.

### See It Yourself

Start with a breakpoint in `PartTreeJpaQuery`’s constructor. With eager repository startup, it is hit while the application context initializes. Then break in `QueryExecutorMethodInterceptor.invoke` and call the dispatch queue. You can inspect the Java method and arguments at invocation time without re-parsing the name in your head.

For a local run, add the following to `application.yml`. `org.hibernate.SQL` logs SQL; `org.hibernate.orm.jdbc.bind` logs JDBC parameter bindings. Turn binding logs off after the experiment: values can contain sensitive data and the log volume grows with traffic.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Seed two ready orders in the same warehouse with the same creation timestamp, and call `readyQueue` with that exact timestamp as the cutoff. Inspect the bound cutoff, the inclusive comparison, and the two sort columns. In a disposable database, compare the delete methods on freshly seeded copies of the same data: the derived delete first selects entities; the bulk delete does not need that selection.

**Key points**
- Spring Data resolves query methods at repository initialization and dispatches them through the proxy at invocation.
- Hibernate translates and executes queries; PostgreSQL chooses how to find the rows.
- Bulk statements bypass per-entity removal and do not update the persistence context to match.

## Keep the Cost Predictable

A query can be valid, return the right answer, and still fail as a production feature. For a queue endpoint, one failure starts with an unbounded result. The database and network do extra work, Hibernate tracks more objects, and the request holds a database connection longer. Under concurrent traffic, other requests can spend their deadline waiting for a connection before their own query starts.

```mermaid
flowchart TD
    Call["Queue read"] --> Bound{"Limit in database?"}
    Bound -->|No| Large["Large result transfer"]
    Large --> Heap["More managed objects"]
    Heap --> Pressure["Longer connection occupancy"]
    Bound -->|Yes| Small["At most 50 returned rows"]
    Small --> Plan["Check scan and sort cost"]
```
1. **Queue read** starts the comparison for one warehouse’s dispatch screen.
2. **Limit in database?** distinguishes a limit included in query execution from a limit applied after JDBC returns the full result.
3. **Large result transfer** occurs on the unbounded route when a warehouse has many matching orders.
4. **More managed objects** are created or tracked as Hibernate processes those rows, even if the caller will later discard most of them.
5. **Longer connection occupancy** can follow when the transaction spends more time transferring and processing the result, reducing capacity for other requests.
6. **At most 50 returned rows** puts a bound on the transfer and on the number of queue entities returned by this query.
7. **Check scan and sort cost** remains necessary because the database can do substantial work to find those rows.

### Put the limit where the work happens

This version gets the order right but tells the database nothing about the display limit. The Java stream operates on a list that has already been materialized.

```java
package com.example.dispatch;

import java.time.Instant;
import java.util.List;

import org.springframework.data.repository.Repository;

public interface UnboundedDispatchQueue extends Repository<DispatchOrder, Long> {

    List<DispatchOrder>
    findByWarehouseCodeAndStatusAndCreatedAtGreaterThanEqualOrderByCreatedAtAscIdAsc(
            String warehouseCode, OrderStatus status, Instant cutoff);

    default List<DispatchOrder> firstScreen(String warehouseCode, Instant cutoff) {
        return findByWarehouseCodeAndStatusAndCreatedAtGreaterThanEqualOrderByCreatedAtAscIdAsc(
                warehouseCode, OrderStatus.READY, cutoff).stream()
                .limit(50) // Too late: the repository already returned every match.
                .toList();
    }

    default Instant allHistoryCutoff() {
        return Instant.EPOCH;
    }
}
```

In `DispatchQueries.readyQueue`, `Top50` applies the limit at query execution instead. For this particular filter and sort, a candidate PostgreSQL index starts with `warehouse_code` and `status`, the equality conditions. It then uses `created_at` for the range and ordering, and `id` for ties. An index is an additional structure that helps the database find rows without scanning the whole table. It costs storage and adds work when rows are inserted, deleted, or updated in ways that affect indexed values. Add it because a measured plan justifies it, not because every field in a method name needs indexing.

Run the following on a representative test database. The explicit SQL is the shape of the queue read, not a claim about Hibernate’s exact aliases or parameter syntax. `EXPLAIN ANALYZE` executes the read and shows what the database actually did. Look for the number of rows visited, whether a sort was needed, and whether an index could supply rows in the requested order. Compare before and after creating the candidate index, using warehouse sizes and cutoff values that reflect real traffic.

```sql
CREATE INDEX dispatch_queue_idx
    ON dispatch_orders (warehouse_code, status, created_at, id);

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, warehouse_code, status, created_at, amount
FROM dispatch_orders
WHERE warehouse_code = 'BLR-01'
  AND status = 'READY'
  AND created_at >= TIMESTAMPTZ '2026-11-30 00:00:00+00'
ORDER BY created_at, id
FETCH FIRST 50 ROWS ONLY;
```

### Treat bulk deletes as write workloads

On the wrong path, a cleanup job calls the derived delete for a large backlog when it needs no callbacks. It selects and tracks all matching entities and schedules a removal for each. Even when JDBC batching groups statements for transmission, it does not turn per-entity removal into a single set-based SQL delete. The right path for a bounded cleanup with no entity lifecycle requirements is the explicit `purgeInBulk` query shown earlier.

Bulk does not mean cheap. A very large delete can hold locks until commit, generate a burst of write-ahead log records that PostgreSQL uses for recovery and replication, and leave obsolete row versions that vacuum must reclaim. If the backlog can grow without bound, process bounded groups of IDs in separate transactions and measure lock waits and replication delay. A `DELETE` written in one line has no natural upper bound unless its criteria give it one.

There is a second failure mode: reading an entity and then bulk-deleting its row in the same transaction. Without clearing or otherwise managing the persistence context, code can still see the previously loaded object as managed. Prefer a short cleanup operation that does not also do unrelated entity work. If you use automatic flush and clear, remember the scope: the flush can send other pending changes, and the clear detaches other tracked entities too.

**Key points**
- Push limits into the database query and verify the plan with realistic data.
- An index can support both filtering and ordering, but writes pay to maintain it.
- Bulk deletion avoids loading entities, not database locks or transaction costs.

## What Derived Queries and @Query Are NOT

```mermaid
flowchart TD
    Review["Review a repository method"] --> Name["Check boolean meaning"]
    Name --> Input["Check bound values"]
    Input --> Tx["Check transaction owner"]
```
1. **Review a repository method** means inspecting its behavior, not just seeing that it compiles.
2. **Check boolean meaning** confirms which conditions must hold together and whether an alternative bypasses a required filter.
3. **Check bound values** confirms that caller data is passed as parameters rather than spliced into query text.
4. **Check transaction owner** identifies the write boundary and checks whether the operation requires entity-level behavior.

### Not a general-purpose boolean language

A derived name works well while its intended grouping stays obvious. The wrong method below can leak results across warehouses because the final `OrStatus` does not require a warehouse match. The corrected method takes the permitted statuses as a collection. You could also express the same condition as JPQL with explicit parentheses if the full predicate needs more structure.

```java
package com.example.dispatch;

import java.util.Collection;
import java.util.List;

import org.springframework.data.repository.Repository;

public interface DispatchFilterExamples extends Repository<DispatchOrder, Long> {

    // Wrong: the second status can match any warehouse.
    List<DispatchOrder> findByWarehouseCodeAndStatusOrStatus(
            String warehouseCode, OrderStatus firstStatus, OrderStatus secondStatus);

    // Right: the warehouse must match for every allowed status.
    List<DispatchOrder> findByWarehouseCodeAndStatusIn(
            String warehouseCode, Collection<OrderStatus> statuses);
}
```

### Not a safe place to splice query text

Bind data values. The `totalByWarehouse` method does this with `:status` and `@Param`. Do not construct query text from a request value, and do not expect a bound value to stand for a column name, keyword, or sort direction. Those are parts of the query’s structure. If the product offers multiple orderings, map a small application-defined set of choices to fixed queries or sorts. A warehouse code is data; “newest first” is a choice about the query.

### Not a transaction policy

`@Query` names the statement, and `@Modifying` tells Spring Data how to execute a declared write. Neither decides which business actions commit together. Calling `purgeInBulk` without an active transaction is the wrong form: JPA requires a transaction for `executeUpdate()`. The service’s unqualified `@Transactional` is the right boundary for the standalone cleanup shown here. Do not start the write from an existing read-only transaction and assume the inner annotation upgrades it. A read-only setting is a hint at the Spring level, but PostgreSQL rejects writes on a read-only connection.

**Key points**
- Check the grouping of every mixed `And` and `Or` predicate.
- Bind data and choose query structure from known application choices.
- Keep the transaction boundary separate from the query declaration.

## Putting It All Together

The dispatch queue is a bounded entity read, so use the derived method. The warehouse totals return a different shape, so use the JPQL projection. The latest-ready-order report uses a PostgreSQL feature, so use native SQL if that feature is worth the database dependency. The cleanup uses per-entity removal only when application behavior requires it; otherwise, use the bulk method inside a write transaction sized for the workload.

```mermaid
flowchart TD
    Dispatch["Dispatch application"] --> Queue["Bounded ready queue"]
    Dispatch --> Totals["Warehouse totals"]
    Dispatch --> Latest["Latest ready order"]
    Dispatch --> Cleanup["Expired order cleanup"]
    Queue --> Derived["Derived read"]
    Totals --> Jpql["JPQL projection"]
    Latest --> Native["Native PostgreSQL read"]
    Cleanup --> Write["Transactional delete"]
```
1. **Dispatch application** has four operations with different result shapes and write requirements.
2. **Bounded ready queue** takes the **Derived read** path because mapped-property filters, a fixed order, and a limit describe the screen.
3. **Warehouse totals** takes the **JPQL projection** path because the caller needs aggregates, not orders.
4. **Latest ready order** takes the **Native PostgreSQL read** path to select one row per warehouse with `distinct on`.
5. **Expired order cleanup** takes the **Transactional delete** path and chooses per-entity or bulk execution according to the required removal behavior.

Verify the contracts with data that can disprove them. Seed 51 matching orders for `BLR-01`, including two with identical timestamps at the cutoff and two tied across the 50-row boundary. Add a matching order for `DEL-02`, a shipped order, and a ready order just before the cutoff. Check both the returned IDs and their order. An assertion on list size alone can pass even when the query includes the wrong warehouse or drops a record exactly at the cutoff.

For the report, verify that a warehouse with no ready orders is absent and that totals exclude shipped orders. Run the native query against PostgreSQL so the test exercises the actual dialect. For a delete, verify the database state after the transaction, not just the returned count, and include an order exactly at the cutoff to prove that `LessThan` leaves it intact. If deletion’s purpose includes an entity callback, verify that behavior explicitly before anyone replaces the derived method with the bulk variant.

A useful repository review ends with two questions: “Can a reader tell what this returns?” and “Can production afford the work this asks the database to do?” The method declaration should answer the first. A representative execution plan and a clear transaction boundary are what let you answer the second.

**Key points**
- Choose derived names for clear entity filters and explicit queries for more expressive result shapes.
- Test boundary values, tie-breakers, and warehouse isolation with data that exposes mistakes.
- Verify SQL and transaction effects, not just the repository method’s return value.
