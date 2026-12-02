# Repositories in Depth

The order desk has a screen for open purchase orders. Its first version reads every order, filters the list in Java, and sorts it before showing the first 20 rows. It works on a developer’s database. On Monday morning, the same screen loads years of history just to show one page.

The team moves the filter and sort into the database. Then a second problem appears: the interface used by the order desk also exposes `deleteAll()`. Nobody asked for that operation. It came with the convenience interface the team extended.

The replacement exposes only what the desk needs: find an order, list a buyer’s orders, save an order, and release expired holds. Releasing a hold changes an order from `HELD` to `OPEN`, making it available to another buyer. The screen and the cleanup job use the same interface, but their calls take different paths to the database.

The questions worth asking at review are now concrete: Which method runs which query? Who owns the transaction? What happens if cleanup updates a row that another caller already loaded? You can answer all three without reading generated source or guessing from the method name.

**A Spring Data JPA repository is a Java interface that defines the persistence operations callers may request, with a runtime implementation that routes each method to base behavior, a query, or custom code.**

## Design the Interface Around the Job

Start with the operations callers should be able to ask for, not with the largest interface you can inherit. Spring Data’s `Repository<T, ID>` is a marker interface: it identifies the entity type and its identifier type without adding any methods. An entity is a Java object mapped to a database row. Here, `PurchaseOrder` is the entity and `Long` is its identifier type.

A *base method* is an operation Spring Data already implements. You can expose a base operation such as `findById` or `save` by declaring a matching signature. You do not need to expose `findAll()` or `deleteAll()` alongside it. This is a constraint on callers of this interface, not a database permission.

A *derived query* comes from a method name. A *declared query* comes from explicit query text, here supplied with `@Query`. A *fragment* is an interface and implementation that contribute custom methods. Pick the form that makes the operation easiest to read and test. A buyer filter fits in a name. A report with a stable business name and several conditions is easier to review as query text. Code that must set query options at runtime belongs in a fragment.

```mermaid
flowchart LR
    A["Order desk"] --> B["PurchaseOrders"]
    C["Hold cleanup"] --> B
    B --> D["Base methods"]
    B --> E["Query methods"]
    B --> F["Custom fragment"]
```
1. **Order desk** calls **PurchaseOrders** to load or save individual orders and to list orders for a buyer.
2. **Hold cleanup** calls **PurchaseOrders** to release expired holds without loading each order into Java.
3. **PurchaseOrders** sends matching operations such as `findById` and `save` to **Base methods**.
4. **PurchaseOrders** sends the list and cleanup operations to **Query methods**. One is derived from its name; the other has explicit query text.
5. **PurchaseOrders** sends the report operation to **Custom fragment**, where ordinary Java code builds and runs the query.

The interface should expose distinctions the caller can act on. Is an order optional? Use `Optional`. Does the screen need to know whether to show a Next button but not the total number of orders? Return a `Slice`, a bounded chunk with an indication that another chunk exists. Does a cleanup run need to record its progress? Return the number of rows affected. None of those details requires exposing the entire CRUD surface. CRUD means create, read, update, and delete.

A repository is also the wrong place for the entire order-release workflow. If releasing a hold must write an audit entry in the same transaction, a service should coordinate both writes. The repository describes storage operations; the service states which operations must succeed or fail together.

**Key points**
- Extend `Repository<T, ID>` when you want callers to see only selected operations.
- Use a derived name for a short predicate, query text for explicit rules, and a fragment for custom execution.
- Choose return types that answer a caller’s question, not just ones that can hold the result.

## Build the Repository

The example uses `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. Put the application class in `com.example.orders` or a parent package so Boot’s default scanning can find the entity and repository. Put each public Java type in its own file. The database schema must contain a matching `purchase_orders` table; the code does not expect Hibernate to create a production schema.

Start with three fields that the queries can name directly. `heldUntil` is the instant at which a hold expires. An `OPEN` order has no expiry; a `HELD` order has one. The constructor keeps that distinction explicit at creation time. `@Version` gives normal entity updates a revision number that Hibernate can check before overwriting a row another transaction has changed.

```java
package com.example.orders;

public enum OrderStatus {
    OPEN,
    HELD
}
```

```java
package com.example.orders;

import java.time.Instant;
import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {

    @Id
    @GeneratedValue
    private Long id;

    @Column(name = "buyer_id", nullable = false)
    private long buyerId;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private OrderStatus status;

    @Column(name = "held_until")
    private Instant heldUntil;

    @Version
    @Column(nullable = false)
    private long version;

    protected PurchaseOrder() {
    }

    public PurchaseOrder(long buyerId, Instant heldUntil) {
        this.buyerId = buyerId;
        this.heldUntil = Objects.requireNonNull(heldUntil);
        this.status = OrderStatus.HELD;
    }

    public Long getId() {
        return id;
    }

    public OrderStatus getStatus() {
        return status;
    }

    public void releaseHold() {
        status = OrderStatus.OPEN;
        heldUntil = null;
    }
}
```

The repository uses three execution paths. `findById` and `save` match base operations. `findByBuyerIdOrderByIdDesc` is derived: `BuyerId` names the filter property, and `OrderByIdDesc` supplies a fixed, unique ordering. Its `Pageable` parameter carries paging settings rather than a predicate value; callers should pass an unsorted `PageRequest` so the method name remains the source of ordering.

`releaseExpiredHolds` uses JPQL, the Jakarta Persistence Query Language. JPQL refers to entity names and Java properties, not SQL table and column names. `@Modifying` marks the declared query as a write, so Spring Data executes it for an affected-row count instead of trying to read results. It does not start a transaction. The service will do that.

```java
package com.example.orders;

import java.time.Instant;
import java.util.Optional;

import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Slice;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.Repository;
import org.springframework.data.repository.query.Param;

public interface PurchaseOrders
        extends Repository<PurchaseOrder, Long>, HoldReports {

    Optional<PurchaseOrder> findById(Long id);

    <S extends PurchaseOrder> S save(S order);

    Slice<PurchaseOrder> findByBuyerIdOrderByIdDesc(
            long buyerId, Pageable pageable);

    @Modifying(flushAutomatically = true, clearAutomatically = true)
    @Query("""
            update PurchaseOrder orders
               set orders.status = :open,
                   orders.heldUntil = null,
                   orders.version = orders.version + 1
             where orders.status = :held
               and orders.heldUntil <= :cutoff
            """)
    int releaseExpiredHolds(
            @Param("held") OrderStatus held,
            @Param("open") OrderStatus open,
            @Param("cutoff") Instant cutoff);
}
```

The report is a fragment because its caller supplies a maximum number of rows. A derived query could handle this simple filter, but the fragment is useful for seeing where custom execution starts: you own parameter binding, the result limit, and the return value. In a real application, prefer the derived method if it already expresses the whole job. Do not add an implementation class just for the sake of having one.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;

public interface HoldReports {

    List<Long> findExpiredHoldIds(Instant cutoff, int limit);
}
```

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;

import jakarta.persistence.EntityManager;

public class HoldReportsImpl implements HoldReports {

    private final EntityManager entityManager;

    public HoldReportsImpl(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Override
    public List<Long> findExpiredHoldIds(Instant cutoff, int limit) {
        if (limit < 1) {
            throw new IllegalArgumentException("limit must be positive");
        }

        return entityManager.createQuery("""
                        select orders.id
                          from PurchaseOrder orders
                         where orders.status = :held
                           and orders.heldUntil <= :cutoff
                         order by orders.heldUntil, orders.id
                        """, Long.class)
                .setParameter("held", OrderStatus.HELD)
                .setParameter("cutoff", cutoff)
                .setMaxResults(limit)
                .getResultList();
    }
}
```

The default `Impl` suffix attaches `HoldReportsImpl` to the *fragment interface* `HoldReports`. Keep the implementation in the repository’s package for discovery. The fragment returns identifiers, not entity instances. Its output is a report of what matched at the time of the query, not a claim that those rows are still eligible for an update.

```mermaid
flowchart LR
    A["PurchaseOrders"] --> B["Repository marker"]
    A --> C["HoldReports"]
    C --> D["HoldReportsImpl"]
    D --> E["EntityManager"]
```
1. **PurchaseOrders** extends **Repository marker** to identify `PurchaseOrder` and `Long` without inheriting every CRUD operation.
2. **PurchaseOrders** extends **HoldReports** to add `findExpiredHoldIds` to the same public interface.
3. Spring Data associates **HoldReports** with **HoldReportsImpl** by the implementation naming convention.
4. **HoldReportsImpl** uses **EntityManager**, the JPA interface for working with entities and running queries, to bind values and impose a database result limit.

**Key points**
- A matching base-method signature lets you reuse implementation without inheriting an entire API.
- `Pageable` supplies paging instructions; it is not bound as a query parameter.
- `@Modifying` chooses write execution; it does not supply a transaction.
- Name a default fragment implementation after the fragment interface, not the repository interface.

## Under the Hood

### Startup: Build the Dispatch Paths

Assume Boot’s default eager repository initialization. A *proxy* is an object that implements your interface and intercepts calls to it. Spring injects a proxy into the service, not a generated `PurchaseOrdersImpl` class containing one method body per interface method.

Repository scanning registers a factory bean for `PurchaseOrders`. `JpaRepositoryFactoryBean` creates a `JpaRepositoryFactory`, which uses the entity metadata and an `EntityManager` reference to build a `SimpleJpaRepository` target. The entity metadata tells the base implementation which Java type it manages and how to reason about its identifier. The factory also assembles the repository fragments. The result is an ordered composition of implementations, not a Java inheritance chain between your fragment and `SimpleJpaRepository`.

`RepositoryFactorySupport` assembles the proxy using Spring AOP’s `ProxyFactory`. AOP, or aspect-oriented programming, lets interceptors add behavior around a method call. Repository interceptors distinguish query methods from implementation methods. `QueryExecutorMethodInterceptor` holds a mapping from query methods to `RepositoryQuery` objects. `ImplementationMethodExecutionInterceptor` invokes the composed implementation for methods that take the implementation path. Custom fragments take precedence over the base implementation if they contribute the same signature. Treat such an override as a deliberate change to the contract, not as a naming convenience.

For this interface, query lookup builds a `PartTreeJpaQuery` for `findByBuyerIdOrderByIdDesc`. Its `PartTree` represents the parsed filter and ordering, including the resolved Java property paths. A misspelling such as `findByBuyrId` can therefore fail repository creation before the first request. The annotated JPQL method takes the declared-query path instead. `SimpleJpaQuery` asks the JPA provider to parse the JPQL during validation. That catches many bad entity and property references, but it does not prove that the physical table exists or that an index will be used.

What startup builds is reusable method metadata, not a result set. No buyer ID has been supplied, no page window has been chosen, and no rows have been read for these calls.

### Runtime: Follow One Read

A *transaction* groups database work so it commits or rolls back as a unit. A *persistence context* is JPA’s working set of managed entity instances for a particular `EntityManager`. A managed instance is tracked for changes. In this application, the service enters a transaction before calling the repository. Spring binds the transaction’s `EntityManager` to the calling thread; the shared `EntityManager` reference delegates to that transaction’s actual instance. The repository proxy is shared across requests. The persistence context is not.

```mermaid
sequenceDiagram
    participant S as Service
    participant P as Repo proxy
    participant Q as JPA query
    participant H as Hibernate
    participant D as PostgreSQL
    S->>P: List buyer orders
    P->>Q: Execute mapped query
    Q->>H: Bind buyer and page window
    H->>D: Execute bounded SQL
    D-->>H: Return matching rows
    H-->>Q: Return managed orders
    Q-->>P: Build slice
    P-->>S: Return slice
```
1. **Service** calls **Repo proxy** with the buyer ID and page window from inside the service transaction.
2. **Repo proxy** looks up the method and calls **JPA query**, the `PartTreeJpaQuery` prepared for the derived method.
3. **JPA query** uses the parsed filter to prepare the JPA query, binds the buyer ID, and supplies the offset and result limit to **Hibernate**. With a requested size of 20, slice execution asks for up to 21 results.
4. **Hibernate** turns the query into SQL and submits it to **PostgreSQL** through JDBC, Java’s database access API. The call is synchronous: the application thread waits for the database work.
5. **PostgreSQL** applies the buyer filter, descending ID order, and offset and limit, then returns the matching rows to **Hibernate**.
6. **Hibernate** resolves the rows to managed `PurchaseOrder` instances in the transaction’s persistence context and returns the list to **JPA query**.
7. **JPA query** builds a slice for **Repo proxy**. If the extra result exists, it sets `hasNext()` and excludes that result from the slice content. This path does not issue a total-count query.
8. **Repo proxy** returns the slice to **Service**, which can map the entities to values before leaving the transaction.

The same proxy takes a different route for `findById`. `SimpleJpaRepository.findById` delegates to `EntityManager.find`. If the entity is already managed in that persistence context, the call can return it without another database read. A derived query for the same ID follows the query path instead. Identity reuse in the persistence context is not a promise that an arbitrary query skips SQL.

`save` also takes the base route. `SimpleJpaRepository.save` uses entity metadata to decide whether the entity is new. With this mapping, the primitive `long` version is not used to detect newness; the generated `Long` identifier starts as `null`. For a new entity, `save` calls `persist` and returns the same instance. Otherwise it calls `merge` and returns the managed result. If the argument was detached, meaning it is no longer tracked by a persistence context, that argument does not become managed just because you passed it to `merge`.

Finally, `save` does not promise that an `INSERT` or `UPDATE` has already reached PostgreSQL when the repository method returns. Hibernate synchronizes pending changes during a *flush*, normally no later than transaction commit if there is work to write. Some work, such as obtaining a generated identifier, can require an earlier database call. A constraint violation can therefore surface at the service transaction boundary even when the repository call itself returned.

### See It Yourself

Run these settings locally with one buyer who has more than 20 orders. Request a slice of 20. Look for the bounded select and the absence of a separate count query. Then, in a single transaction, load an existing order by ID twice without clearing the persistence context; compare the SQL with two calls to the derived list method. For the dispatch path, put breakpoints in `QueryExecutorMethodInterceptor.invoke` and `SimpleJpaRepository.findById`. The list call goes through the query interceptor without entering `findById`; the ID lookup reaches the base implementation. Avoid bind logging in shared environments where parameter values may be sensitive.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

**Key points**
- Startup builds the proxy, fragment composition, and query metadata; runtime supplies parameters and obtains results.
- For this `Slice` query, one extra row answers “is there more?” without a count query.
- The calling thread runs the repository call; the transaction owns its persistence context.
- Use the value returned by `save`, and distinguish method return from SQL flush and commit.

## Set the Transaction Boundary and Bound the Work

A named service method is a good place to state what must happen in one transaction. Inherited CRUD operations have transaction settings from the base implementation; declared query methods do not get transaction configuration by default. In this example, a caller entering the service through its Spring proxy gets one explicit boundary for each use case. The read-only flag communicates intent and can affect how the provider or database handles the transaction. It is not a substitute for permissions, and PostgreSQL can reject writes in a read-only transaction.

```java
package com.example.orders;

import java.time.Instant;
import java.util.List;

import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Slice;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderDesk {

    private final PurchaseOrders orders;

    public OrderDesk(PurchaseOrders orders) {
        this.orders = orders;
    }

    @Transactional(readOnly = true)
    public Slice<OrderRow> listForBuyer(long buyerId, int page) {
        return orders.findByBuyerIdOrderByIdDesc(
                        buyerId, PageRequest.of(page, 20))
                .map(order -> new OrderRow(order.getId(), order.getStatus()));
    }

    @Transactional
    public int releaseExpiredHolds(Instant cutoff) {
        return orders.releaseExpiredHolds(
                OrderStatus.HELD, OrderStatus.OPEN, cutoff);
    }

    @Transactional(readOnly = true)
    public List<Long> previewExpiredHolds(Instant cutoff) {
        return orders.findExpiredHoldIds(cutoff, 100);
    }

    public record OrderRow(long id, OrderStatus status) {
    }
}
```

### Bulk Writes Bypass Managed Instances

The cleanup query is a *bulk update*: the database changes all qualifying rows in one statement. It does not call `releaseHold()` for each order or update the state of any Java objects already loaded. It also does not perform a per-entity optimistic version check. Incrementing the version explicitly helps later version-checked entity writes detect that cleanup changed the row; it does not turn cleanup itself into a set of version-checked entity updates.

Here is the wrong way to read back the result. Even with the chosen flush-and-clear settings, clearing the persistence context does not rewrite an old Java object. This method can return `HELD` after the database row has become `OPEN`.

```java
package com.example.orders;

import java.time.Instant;

import org.springframework.transaction.annotation.Transactional;

public class StaleHoldReader {

    private final PurchaseOrders orders;

    public StaleHoldReader(PurchaseOrders orders) {
        this.orders = orders;
    }

    @Transactional
    public OrderStatus releaseAndRead(long orderId, Instant cutoff) {
        PurchaseOrder before = orders.findById(orderId).orElseThrow();
        orders.releaseExpiredHolds(OrderStatus.HELD, OrderStatus.OPEN, cutoff);
        return before.getStatus(); // Clearing does not change this object.
    }
}
```

The corrected method queries again after the update. These two examples rely on being registered as Spring beans and called through their transaction proxies, just like `OrderDesk`. In the cleanup job itself, prefer returning the affected-row count: a second read is useful only if a caller actually needs the current status.

```java
package com.example.orders;

import java.time.Instant;

import org.springframework.transaction.annotation.Transactional;

public class ReloadingHoldReader {

    private final PurchaseOrders orders;

    public ReloadingHoldReader(PurchaseOrders orders) {
        this.orders = orders;
    }

    @Transactional
    public OrderStatus releaseAndRead(long orderId, Instant cutoff) {
        orders.releaseExpiredHolds(OrderStatus.HELD, OrderStatus.OPEN, cutoff);
        // Reload after the persistence context has been cleared.
        return orders.findById(orderId).orElseThrow().getStatus();
    }
}
```

```mermaid
flowchart LR
    A["Service transaction"] --> B["Flush pending changes"]
    B --> C["Bulk update"]
    C --> D["Clear managed instances"]
    D --> E["Fresh lookup"]
    D --> F["Old Java reference"]
```
1. **Service transaction** calls the modifying repository method. With `flushAutomatically = true`, it first asks the provider to **Flush pending changes** so the bulk statement sees them.
2. **Flush pending changes** sends pending persistence-context changes to the database without committing the transaction. Next, **Bulk update** applies the status, expiry, and version changes to rows that still meet the predicate.
3. After successful execution, **Bulk update** is followed by **Clear managed instances** because `clearAutomatically = true`. The clear detaches every managed instance in that context, not only orders.
4. After **Clear managed instances**, **Fresh lookup** loads an order into the now-cleared context and can see this transaction’s update.
5. After **Clear managed instances**, **Old Java reference** still has the field values it had before the update. Changes to that detached object are no longer tracked.

Automatic flushing can write unrelated pending changes earlier than you expect. Automatic clearing can detach entities a caller meant to keep editing. Keep this operation out of a transaction that also edits a graph of managed objects. If every release must run an entity callback or write an audit row, choose a path that performs that work explicitly. Do not trade away a business requirement for one statement.

### A Limit Is Not a Work Budget

A `Slice` bounds the rows returned to Java, not the rows PostgreSQL must inspect. A deep offset can still force the database to walk past many matching rows. For the buyer list, an index that starts with `buyer_id` and then `id` is a sensible candidate: the query filters on the first column and orders on the second. Compare the execution plan against production-like data before adding the index. Indexes also cost storage and work on writes.

Two requests for consecutive offset slices are not a snapshot. For example, inserting a row before the first slice’s last ID can move a previously seen row into the second slice. If the user mostly clicks Next, consider a cursor: pass the last ID seen and request rows with smaller IDs. That removes offset skipping and prevents new higher IDs from shifting the next boundary. It still does not freeze the dataset across requests.

The preview’s limit of 100 does not cap the cleanup update. After a scheduler outage, a single cleanup run can encounter a large backlog, hold row locks until commit, and delay other writers. If that is unacceptable, process bounded batches in separate transactions. Have each update recheck eligibility rather than treating a preview as permission to write. Releasing an already released hold should affect zero rows because it no longer matches the `HELD` predicate.

**Key points**
- Put the transaction boundary around the use case, not around each repository call it happens to make.
- Bulk updates bypass managed instances; flushing sends pending writes, and clearing detaches objects.
- A slice avoids a total count, but deep offsets and broad updates can still do substantial work.
- An expiry preview limits what you read, not what a later update can change.

## What a Repository Is NOT

```mermaid
flowchart TD
    A["Review the repository call"] --> B["Business workflow"]
    A --> C["Database cost"]
    A --> D["Authorization"]
```
1. **Review the repository call** starts with the signature but does not stop there. Ask who coordinates the operation, what the database must do, and who is allowed to ask for it.
2. **Business workflow** belongs in the service when it spans several operations or must decide which changes commit together.
3. **Database cost** depends on the actual SQL, the data, and the execution plan, not on the length of the Java method name.
4. **Authorization** decides whether the caller may act on the order. A small interface and a filter predicate do not make that decision.

### Not a Workflow Engine

`save` does not mean “place an order,” and `releaseExpiredHolds` does not mean “notify everyone whose hold expired.” Those are separate actions with separate failure cases. If the database update succeeds but a network call times out, the repository cannot tell you whether a remote system acted on the request. Name the service operation for the business outcome and keep its database transaction short. In particular, do not hold a database connection and row locks while waiting on an unrelated remote call.

### Not a Query Optimizer

`findFirstByBuyerId` sounds cheap, but it promises no particular first row without an ordering. Adding an order makes the choice deterministic; it does not guarantee PostgreSQL has an efficient access path. Similarly, swapping `Page` for `Slice` removes the need for a total count on this derived-query path, not the cost of finding and sorting the rows. Review the predicates, ordering, and number of rows returned. Then measure the SQL instead of inferring its cost from the signature.

### Not an Authorization Boundary

The repository accepts a `buyerId`; it does not know whether the caller may view that buyer’s orders. A caller who controls that value can still request someone else’s rows if the application never checks it. Derive the buyer scope from the authenticated caller or check access before issuing the query. A narrower interface helps prevent accidental misuse by application code. It does not replace an access check, and it does not revoke SQL privileges from the application’s database user.

**Key points**
- A repository method names a storage operation, not the success of an entire workflow.
- A small result does not prove the database did a small amount of work.
- Keep access decisions explicit even when every query has a buyer filter.

## Putting It All Together

Review a repository by taking one caller through it from top to bottom. For the order screen, the contract says “20 orders at a time, newest ID first, with a Next indicator.” The service checks the buyer scope at the application boundary or receives a scope already checked there, enters a read transaction, and returns values rather than managed entities. The derived query expresses the filter and ordering. You can verify the resulting SQL and decide whether the offset is acceptable.

For cleanup, the contract says “release holds that are still expired as of this cutoff, and tell me how many changed.” The service owns the write transaction. The declared query checks eligibility when it updates each row and increments its version. It returns a count, with no need to load every matching entity. If the call has to maintain per-order audit records, the design changes because the contract changed.

```mermaid
flowchart LR
    A["Caller question"] --> B["Method contract"]
    B --> C["Service transaction"]
    C --> D["Repository dispatch"]
    D --> E["Database effect"]
    E --> F["Proof in a test"]
```
1. **Caller question** identifies what the caller needs to know or change, such as whether the screen has a next slice.
2. **Method contract** expresses that need in a signature and result type. A next indicator calls for `Slice`; an update count calls for `int`.
3. **Service transaction** establishes where work commits and how long the persistence context remains available.
4. **Repository dispatch** selects the base method, resolved query, or custom fragment that carries out the contract.
5. **Database effect** is the SQL and database work that follow: a bounded select for the list or a conditional update for cleanup.
6. **Proof in a test** checks observable behavior on PostgreSQL rather than only verifying that a service called a mocked interface.

Test the cases that expose the contract. With 21 orders for one buyer and a page size of 20, assert that the first slice has 20 rows and reports another slice. Add a second buyer so a missing filter cannot pass by accident. For cleanup, put one hold exactly at the cutoff and another after it. Check the affected-row count, reload both rows, and run cleanup again with the same cutoff. The second call should affect zero rows. To check service transaction ownership, call the service from a test that does not already wrap it in a test-managed transaction; otherwise the test can supply the very boundary you intended to verify.

The goal is not to use every repository feature. It is to make each method predictable from its signature, its transaction boundary, and the SQL it causes. If you can explain those three things in a review, the interface is doing its job.

**Key points**
- Start with the caller’s question and expose the smallest operation that answers it.
- Trace reads and writes through the service transaction to their actual database effects.
- Test limits, eligibility, and repeat execution against the database you run in production.
