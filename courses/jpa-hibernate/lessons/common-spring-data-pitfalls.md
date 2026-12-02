# Common Spring Data Pitfalls

At 9 a.m., the order dashboard starts timing out. Its repository method asks for 25 orders, but the database sends back thousands of rows. The method joins orders to their lines, so an order with eight lines occupies eight result rows. Limiting the Java result to 25 orders does not tell you how much data the database read or sent.

A developer adds an exact total for the dashboard. Now some requests spend more time counting matching orders than reading the page. Meanwhile, the endpoint that closes overdue orders reports success, then returns an order that still looks open.

Both problems come from reading repository signatures as promises about execution. `Page<Order>` describes a return value, not the work required to produce it. An update count describes what the database changed, not what happened to Java objects the application had already loaded.

The team makes three decisions explicit: page the orders before loading their lines, put transaction boundaries around complete operations, and choose whether writes should act on individual Java objects or directly on database rows. They check the SQL and transaction behavior before declaring the fixes done.

**A Spring Data JPA pitfall is a mismatch between what a repository method appears to promise and what its queries, transaction, or already-loaded objects actually do.**

## Start With the Database Work

The dashboard needs a stable page of open orders, with each order’s lines. An *entity* is a Java object mapped to database data. Here, `PurchaseOrder` maps to an order row, and `OrderLine` maps to a line row. An order can have many lines, so it is the *root* of the result the dashboard wants to page.

A *fetch join* is a query instruction to load an association along with the root entity. Java Persistence Query Language, or JPQL, describes that query using entity and property names rather than table and column names. A collection fetch join is useful for a known, bounded set of orders. Pair it with pagination and you ask Hibernate to reconcile two different units: SQL rows and root entities.

```mermaid
flowchart TD
    Request["25-order request"] --> Join["Join before paging"]
    Join --> Rows["Rows repeat each order"]
    Rows --> Trim["Hibernate may trim orders in memory"]
    Request --> Ids["Page order IDs"]
    Ids --> Load["Load lines for selected IDs"]
    Load --> View["Restore page order"]
```
1. The **25-order request** asks for 25 root entities, not 25 joined rows.
2. **Join before paging** loads order and line data in the same query. **Rows repeat each order** because each matching line contributes its own row.
3. **Hibernate may trim orders in memory**. When it takes that path, the database produces and Hibernate reads the joined rows before applying the root page. Hibernate can instead reject the query, and the Hibernate 7.4 unpaged-then-paged case described below can return all matching roots without applying the page.
4. **Page order IDs** applies the limit to a query that yields one row per order, so the database can select the requested roots.
5. **Load lines for selected IDs** uses a fetch join only for those roots. **Restore page order** puts the results back in the first query’s order because an `IN` predicate does not preserve input order.

The example uses `OPEN`, `SHIPPED`, and `CLOSED` as order states. A *version column* holds a counter Hibernate uses to detect conflicting updates to the same entity. It matters later when you compare changing an entity with running an update statement directly.

```java
package com.example.orders;

public enum OrderStatus {
    OPEN, SHIPPED, CLOSED
}
```

```java
package com.example.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {
    @Id
    private Long id;

    @Version
    private long version;

    @Enumerated(EnumType.STRING)
    private OrderStatus status;

    private Instant createdAt;

    @OneToMany(mappedBy = "order")
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {}

    public Long id() {
        return id;
    }

    public OrderStatus status() {
        return status;
    }

    public List<OrderLine> lines() {
        return lines;
    }

    public void close() {
        status = OrderStatus.CLOSED;
    }
}
```

```java
package com.example.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity
@Table(name = "order_lines")
public class OrderLine {
    @Id
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    private PurchaseOrder order;

    private String sku;

    public String sku() {
        return sku;
    }

    protected OrderLine() {}
}
```

`Pageable` carries a page size, offset, and optional sort. An offset is the number of matching results to skip. `Page` carries content and an exact total; Spring Data can sometimes infer that total rather than run a count. A `Slice` carries content and whether another slice exists, but does not need an exact total. Use `Slice` when the screen only needs a Next button. Changing the return type alone does not make a paged collection fetch join safe.

**Key points**
- A limit on root entities is not a limit on joined rows.
- Fetch collections after you have selected a bounded set of root IDs.
- Return `Page` only when the caller needs the total.

## Make Reads and Writes Explicit

The repository below includes the tempting query and the two-query alternative. An explicit count query makes the wrong method’s count correct, but it does nothing to bound the content query. In the correct method, sorting by `createdAt` alone is not enough: orders can share a timestamp. Adding the unique `id` as a tie-breaker makes the ordering deterministic.

```java
package com.example.orders;

import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.time.Instant;
import java.util.Collection;
import java.util.List;

public interface OrderRepository extends JpaRepository<PurchaseOrder, Long> {
    // Wrong: the count is separate, but the content query still pages a fetch join.
    @Query(value = """
            select po from PurchaseOrder po left join fetch po.lines
            where po.status = :status order by po.createdAt desc, po.id desc
            """, countQuery = """
            select count(po) from PurchaseOrder po where po.status = :status
            """)
    Page<PurchaseOrder> findJoinedPage(@Param("status") OrderStatus status,
                                       Pageable pageable);

    // Right: the content query returns one row per order.
    @Query(value = """
            select po.id from PurchaseOrder po
            where po.status = :status order by po.createdAt desc, po.id desc
            """, countQuery = """
            select count(po) from PurchaseOrder po where po.status = :status
            """)
    Page<Long> findPageIds(@Param("status") OrderStatus status, Pageable pageable);

    @Query("""
            select po from PurchaseOrder po left join fetch po.lines
            where po.id in :ids
            """)
    List<PurchaseOrder> findWithLines(@Param("ids") Collection<Long> ids);

    // Wrong if the caller expects already-loaded orders to reflect the update.
    @Modifying
    @Query("""
            update PurchaseOrder po set po.status = :closed
            where po.id = :id and po.status = :open
            """)
    int closeRowWithoutSync(@Param("id") long id,
                            @Param("open") OrderStatus open,
                            @Param("closed") OrderStatus closed);

    // Flush pending changes before the update, then discard managed state.
    @Modifying(flushAutomatically = true, clearAutomatically = true)
    @Query("""
            update PurchaseOrder po set po.status = :closed,
            po.version = po.version + 1
            where po.status = :open and po.createdAt < :cutoff
            """)
    int closeRowsBefore(@Param("cutoff") Instant cutoff,
                        @Param("open") OrderStatus open,
                        @Param("closed") OrderStatus closed);
}
```

A *transaction* groups database work so it can commit or roll back as a unit. Put the boundary around the operation that knows which repository calls belong together. For the dashboard, the service selects IDs, fetches the lines, and builds an `OrderView`. This record is a data transfer object: it carries the fields the caller needs without carrying live entities into response serialization.

```java
package com.example.orders;

import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.stream.Collectors;

@Service
public class OrderQueries {
    private final OrderRepository orders;

    public OrderQueries(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional(readOnly = true)
    public Page<OrderView> openOrders(int pageNumber) {
        Page<Long> ids = orders.findPageIds(OrderStatus.OPEN, PageRequest.of(pageNumber, 25));
        if (ids.isEmpty()) {
            return ids.map(id -> {
                throw new IllegalStateException("An empty page must not invoke its mapper");
            });
        }

        Map<Long, PurchaseOrder> byId = orders.findWithLines(ids.getContent()).stream()
                .collect(Collectors.toMap(PurchaseOrder::id, Function.identity()));

        // Map in ID-page order, not in the database's IN-query result order.
        return ids.map(id -> {
            PurchaseOrder order = byId.get(id);
            if (order == null) {
                throw new IllegalStateException("Order disappeared during paging: " + id);
            }
            return new OrderView(order.id(), order.status(),
                    order.lines().stream().map(OrderLine::sku).toList());
        });
    }

    public record OrderView(Long id, OrderStatus status, List<String> skus) {}
}
```

An empty ID page skips the second query. `Page.map` preserves pagination metadata, including the total on an empty page requested past the end. The missing-ID check makes a concurrency decision visible instead of silently returning a shorter page. Under the usual PostgreSQL `READ COMMITTED` isolation level, separate statements can see different committed data. A deletion can make an ID disappear, and a status change can make the returned status differ from the one used to select the page. A read-only transaction does not change that isolation level.

For writes, a *persistence context* tracks loaded entities and returns the same managed Java object for the same entity identity. A *bulk update* is a JPQL update that targets rows directly, even when only one row matches. It does not update objects already held in the persistence context. This wrong example returns `OPEN` if the order was open and the bulk update changed its row to `CLOSED`. The transaction can commit the row change even though the returned value is stale.

```java
package com.example.orders;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;

@Service
public class OrderCommands {
    private final OrderRepository orders;

    public OrderCommands(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional
    public OrderStatus closeAndReadStale(long id) {
        PurchaseOrder order = orders.findById(id).orElseThrow();
        orders.closeRowWithoutSync(id, OrderStatus.OPEN, OrderStatus.CLOSED);
        return order.status(); // Wrong: this object did not receive the SQL update.
    }

    @Transactional
    public OrderStatus closeOne(long id) {
        PurchaseOrder order = orders.findById(id).orElseThrow();
        if (order.status() == OrderStatus.OPEN) {
            order.close(); // Right: change the managed object for an entity-level operation.
        }
        return order.status();
    }

    @Transactional
    public int closeOverdue(Instant cutoff) {
        // Right: report a row count, not an entity left over from before the update.
        return orders.closeRowsBefore(cutoff, OrderStatus.OPEN, OrderStatus.CLOSED);
    }
}
```

```mermaid
flowchart TD
    Command["Close orders"] --> Choice{"Need entity behavior?"}
    Choice -->|Yes| Managed["Change managed order"]
    Managed --> Flush["Flush versioned update"]
    Choice -->|No| Bulk["Run bulk update"]
    Bulk --> Clear["Clear managed state"]
    Clear --> Count["Return affected row count"]
```
1. **Close orders** starts a write operation. **Need entity behavior?** asks whether the caller needs to change an individual object and retain ordinary entity update semantics.
2. The **Yes** branch uses **Change managed order**; the Java object immediately reflects its new status. **Flush versioned update** sends its changes to the database and checks the version when Hibernate synchronizes the persistence context.
3. The **No** branch uses **Run bulk update** to change matching rows without loading one order per row. **Clear managed state** detaches the objects tracked by the context, so a later lookup does not simply return the old managed object. **Return affected row count** reports what the statement changed without pretending that any old object reference was refreshed.

**Key points**
- Select IDs, fetch the graph, and build the response inside one service operation.
- For an entity change, modify the managed entity; you do not need another `save` call.
- Bulk updates change rows, not Java references the caller already holds.

## Under the Hood

A *proxy* is an object that receives a call before the target method sees it. Spring Data uses a repository proxy to route interface calls. Spring transaction management can wrap a service in another proxy to start, join, commit, or roll back a transaction. These proxies solve different problems: the service proxy establishes the unit of work; the repository proxy decides how to execute the method.

### What gets built at startup

With the usual eager repository initialization, `JpaRepositoryFactoryBean` uses `JpaRepositoryFactory` to build the `OrderRepository` proxy. The factory uses `SimpleJpaRepository` as the base implementation for inherited operations such as `findById`. The declared JPQL methods take a query path instead: Spring Data resolves those methods into `RepositoryQuery` implementations, with `SimpleJpaQuery` handling these string-based JPQL declarations. The method-to-query mapping lives in `QueryExecutorMethodInterceptor`. Query resolution and validation can catch malformed JPQL before the first request, but they do not fetch rows or tell you what a query will cost.

Hibernate builds mappings for entities and their associations as part of the persistence unit. It learns, for example, that `PurchaseOrder.lines` is a collection whose foreign key is mapped on `OrderLine.order`. It does not load any order’s lines at startup. The mapping tells Hibernate how to turn result rows into orders and lines when it actually runs a query.

### What happens on a dashboard request

The service call below is synchronous. It runs on the calling thread, not on a repository worker thread. In a typical Spring MVC application that is the thread handling the request. The transaction’s `EntityManager`, JPA’s interface for working with a persistence context and queries, is associated with that thread for the operation.

```mermaid
sequenceDiagram
    participant MVC as Caller
    participant TX as Tx proxy
    participant SVC as OrderQueries
    participant REP as Repo proxy
    participant DB as PostgreSQL
    MVC->>TX: openOrders
    TX->>TX: Begin or join transaction
    TX->>SVC: Invoke service
    SVC->>REP: findPageIds
    REP->>DB: Execute limited ID SQL
    DB-->>REP: Ordered IDs
    opt Total cannot be inferred
        REP->>DB: Execute count SQL
        DB-->>REP: Total matches
    end
    REP-->>SVC: Page of IDs
    opt Page has IDs
        SVC->>REP: findWithLines
        REP->>DB: Fetch matching orders and lines
        DB-->>REP: Joined rows
        REP-->>SVC: Managed orders with lines
    end
    SVC->>SVC: Map in ID order
    SVC-->>TX: Page of views
    TX->>TX: Finish transaction scope
    TX-->>MVC: Return page
```
1. **Caller** invokes `openOrders` on **Tx proxy**. `TransactionInterceptor` reads the transaction metadata. `JpaTransactionManager` starts a transaction and binds an `EntityManager` to the thread if there is no transaction to join. **Tx proxy** then invokes **OrderQueries**.
2. **OrderQueries** calls `findPageIds` on **Repo proxy**. `QueryExecutorMethodInterceptor` finds the registered query. Spring Data binds the status and applies the offset and maximum result count through the JPA query. Hibernate translates the query and sends limited ID SQL through JDBC to **PostgreSQL**, which returns the ordered IDs.
3. In **Total cannot be inferred**, Spring Data executes the count query through the same repository execution path. **PostgreSQL** returns **Total matches**. For a page where the total follows from the offset and content, `PageableExecutionUtils` can build the page without invoking the count supplier. **Repo proxy** returns the **Page of IDs** either way.
4. In **Page has IDs**, **OrderQueries** calls `findWithLines`. **Repo proxy** executes the fetch through Hibernate, which sends **Fetch matching orders and lines** to **PostgreSQL**. The database returns **Joined rows**. Hibernate resolves entity identities in the persistence context and fills the fetched collections; duplicate root references from this fetch join do not become duplicate roots in the Hibernate result list. **Repo proxy** returns **Managed orders with lines**.
5. **OrderQueries** indexes the fetched objects by ID and uses the ordered page to **Map in ID order**. It returns a **Page of views** to **Tx proxy**; the views contain only values the service has already read.
6. **Tx proxy** finishes its **transaction scope**. If it started the transaction, it commits on success and cleans up its thread-bound resources. If it joined an existing transaction, the outer boundary still owns completion. **Caller** receives the page after the service’s transaction advice finishes.

The wrong path diverges at query execution. `findJoinedPage` sets a limit on a query fetching a collection. Applying that limit to SQL rows could cut off a collection or return fewer distinct orders than requested. If Hibernate proceeds with in-memory pagination, PostgreSQL returns the joined result without a root-page restriction. Hibernate reads those rows, assembles roots and lines, and applies the page in Java. An explicit count query does not change any of those steps.

### What changes on a write

`findById` takes the inherited-method path through `SimpleJpaRepository`, which uses `EntityManager.find`. Within a persistence context, Hibernate indexes managed entities by identity. The instance `closeOne` changes is the instance later reads in that context see. During *flush*, Hibernate synchronizes pending changes with the database. For a normal versioned entity update, the SQL matches the identifier and old version; if another transaction has already changed that version, the update fails rather than silently overwriting it. Flush can happen before commit, including before a query that needs to see pending changes. Flush is not commit: the transaction can still roll back.

For the JPQL bulk path, Spring Data chooses `JpaQueryExecution.ModifyingExecution`. It calls `EntityManager.flush()` first if `flushAutomatically` is set, runs `Query.executeUpdate()`, and calls `EntityManager.clear()` afterward if `clearAutomatically` is set. That order matters: clearing detaches all managed objects, not just orders, and without flushing first you can discard pending changes. Clearing also does not edit objects held by the caller. It only stops the context from managing them. The explicit version increment in `closeRowsBefore` makes a later entity flush based on the old version fail; it does not turn the bulk statement into a per-order version check or invoke per-entity callbacks.

### See It Yourself

Set the following in a development `application.yml`. The pagination setting asks Hibernate to reject in-memory pagination over a collection fetch rather than allow an unexpectedly large read. Treat it as a guardrail, not as proof that every repository method pushes its limit into SQL.

```yaml
spring:
  jpa:
    open-in-view: false
    properties:
      hibernate.query.fail_on_pagination_over_collection_fetch: true
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.springframework.transaction.interceptor: TRACE
```

Call `openOrders` on a database with more than 25 open orders and several lines per order. Find the ID statement with a database limit, the count statement if needed, and the collection fetch constrained by the IDs. Call `findJoinedPage` with a page request on a freshly started application to exercise the guardrail. Also inspect the SQL if the same collection-fetch JPQL can run unpaged first: Hibernate 7.4 can silently return all rows on the later paged call in that case. For the write path, put a breakpoint in `JpaQueryExecution.ModifyingExecution.doExecute` and watch the flush, update, and clear order.

**Key points**
- Startup builds mappings and repository dispatch; request-time calls execute SQL.
- The service transaction determines which calls share a persistence context.
- Flush synchronizes changes; clear detaches objects; neither refreshes old Java references.
- Verify the SQL limit, especially when a query can run both paged and unpaged.

## Check the Cost Under Load

The two-query pattern bounds the number of orders in the response, not the number of lines an order can contain. If a customer can create an order with 30,000 lines, even a single selected order can turn a normal request into a large result. For a summary screen, return only the fields the screen displays. If the screen actually needs every line, give lines their own paginated endpoint. Prefer that to raising the page limit or hiding the same unbounded read in serialization.

```mermaid
flowchart TD
    Request["Slow dashboard request"] --> Sql["Identify slow SQL statement"]
    Sql -->|ID page| Index["Check filter and ordering"]
    Sql -->|Count| Total["Check whether total is needed"]
    Sql -->|Line fetch| Size["Check lines per selected order"]
```
1. Start with the **Slow dashboard request**. **Identify slow SQL statement** means separating the cost of the ID page, the exact count, and the line fetch rather than treating the repository call as one database operation.
2. On the **ID page** branch, **Check filter and ordering** means checking whether PostgreSQL can find matching statuses in the requested order without sorting a large intermediate result.
3. On the **Count** branch, **Check whether total is needed** means asking whether the dashboard displays an exact total. If it only needs to know whether a next page exists, a slice avoids that count.
4. On the **Line fetch** branch, **Check lines per selected order** means measuring the size of the selected collections. A bounded root count can still produce an expensive joined result.

Use PostgreSQL’s execution plan to check what actually happens. `EXPLAIN ANALYZE` executes the statement; use it for these reads on representative data in a safe environment. The following SQL assumes the table and column names in the example with Boot’s default naming conventions. The index is a candidate, not something to add without measuring: it takes storage and adds work when orders are inserted or their status changes.

```sql
CREATE INDEX purchase_orders_status_created_id_idx
    ON purchase_orders (status, created_at DESC, id DESC);

EXPLAIN (ANALYZE, BUFFERS)
SELECT id
FROM purchase_orders
WHERE status = 'OPEN'
ORDER BY created_at DESC, id DESC
LIMIT 25 OFFSET 0;

EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*)
FROM purchase_orders
WHERE status = 'OPEN';
```

Read the two plans separately. An index that gets PostgreSQL to the first 25 IDs quickly does not make an exact count free; PostgreSQL still needs to count qualifying rows visible to that statement. Compare the ID query at offset zero and at the deepest page real users reach. At a large offset the database must still skip earlier matches. If users mostly move forward, consider *keyset pagination*: send the last `(created_at, id)` pair back as a cursor and ask for results strictly after it in the same order. That trades random page jumps for avoiding the growing skip.

Transaction duration is another cost. Reading more rows, counting large sets, or doing unrelated network calls inside the service can keep a database connection occupied longer. If the connection pool fills, otherwise fast requests start waiting for connections. Keep the transaction focused on database work and mapping the response. If an exact view across the ID query, count, and fetch is a product requirement, choose an isolation level that gives a consistent snapshot and account for the cost of keeping that snapshot open.

Bulk writes have a different failure mode. A single large update can hold row locks until commit, delay other writers, and generate substantial database write work. Use a set-based update when that scope is acceptable. If an operational job needs shorter lock holds, process bounded groups in separate transactions and design for partial completion and retry. A flush-and-clear pair does not reduce lock duration; the transaction boundary does.

**Key points**
- Measure the ID query, count, and association fetch independently.
- Inspect row counts as well as query counts; a single query can be the slowest choice.
- Choose page depth, transaction duration, and bulk-write scope based on production access patterns.

## What Spring Data JPA Is NOT

```mermaid
flowchart TD
    Assumptions["Repository assumptions"] --> Save["Save does not commit an enclosing transaction"]
    Assumptions --> Proxy["An annotation is not a proxy call"]
    Assumptions --> Read["Read only is not a write policy"]
```
1. **Repository assumptions** are the guarantees developers sometimes infer from a method or annotation name.
2. **Save does not commit an enclosing transaction** separates entity state transitions from transaction completion. If no transaction exists, the repository can start and commit one around `save`.
3. **An annotation is not a proxy call** separates the metadata on a method from the call path that applies it.
4. **Read only is not a write policy** separates a transaction optimization hint from a rule that controls which operations the application is allowed to perform.

### Not a commit of the enclosing transaction when you call `save`

`SimpleJpaRepository.save` uses Spring Data’s new-entity detection to choose between `EntityManager.persist` and `EntityManager.merge`. `persist` makes the supplied new entity managed. `merge` copies state into a managed instance and returns that instance; it does not attach the original detached object. A *detached* entity is an object that was managed but no longer belongs to the current persistence context.

This matters with manually assigned IDs. A non-null ID alone does not tell Spring Data whether the instance is new. By default, a non-primitive version property can signal a new instance when its value is `null`; if that signal is unavailable, the default detection falls back to the ID. The example uses a primitive version, so an assigned, non-null ID does not make `save` choose `persist`. Do not build new entities by accepting arbitrary request fields and hoping `save` chooses the intended operation. Likewise, do not construct a partial replacement object to edit one field: load the managed order and make the intended change, as `closeOne` does.

Use the return value of `save` when a merge is possible. Calling `saveAndFlush` can make SQL execute and surface some failures earlier, but it still does not commit an enclosing transaction. The caller can subsequently roll the operation back.

### Not a transaction on every annotated call

A call from one method to another on the same object is *self-invocation*. With Spring’s default proxy-based transaction management, that call does not cross the proxy. The target method’s annotation does not open a transaction, change propagation, or apply rollback rules on that path. If a surrounding transaction already exists, the work can still participate in it, which makes the mistake harder to spot.

```java
package com.example.orders;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class SelfInvokingCloser {
    private final OrderRepository orders;

    public SelfInvokingCloser(OrderRepository orders) {
        this.orders = orders;
    }

    public void closeFromJob(long id) {
        closeInTransaction(id); // Wrong: this direct call bypasses transaction advice.
    }

    @Transactional
    public void closeInTransaction(long id) {
        orders.findById(id).orElseThrow().close();
    }
}
```

With no enclosing transaction, the inherited repository `findById` can complete its own read-only transaction before `close()` runs. Changing the object after that read does not create an update. Instead, have the job call the transaction-bearing method on an injected separate bean. The operation then enters through that bean’s proxy.

```java
package com.example.orders;

import org.springframework.stereotype.Component;

@Component
public class OrderCloseJob {
    private final OrderCommands commands;

    public OrderCloseJob(OrderCommands commands) {
        this.commands = commands;
    }

    public void closeFromJob(long id) {
        commands.closeOne(id); // Right: the call enters the transactional service proxy.
    }
}
```

Also check what failure leaves that boundary. By default, Spring rolls back on `RuntimeException` and `Error`, not on a checked exception. If an operation uses a checked exception to signal failure, specify the rollback rule or choose a deliberate application-wide policy. If code catches a failure and returns normally, do not assume the proxy will roll back just because an exception occurred inside the method.

### Not write protection from `readOnly = true`

A read-only transaction says the operation does not intend to write. Spring and Hibernate can use that information to reduce work such as automatic flushing. It is not a substitute for database privileges or for keeping command methods out of a read path. In some configurations a mistake may appear as a missing flush; PostgreSQL also rejects writes in a read-only database transaction, so a mistake can surface as a database error instead.

Declared repository query methods do not receive transaction configuration automatically just because they sit beside inherited methods. `@Modifying` selects update execution; it does not open a transaction. The example keeps the read and write boundaries on separate service entry points. Calling a default-propagation write method inside an existing read-only transaction is not a way to upgrade that transaction to a writable one.

**Key points**
- Use the instance returned by `save` when merge is possible; flush is not commit.
- Transaction advice applies at a proxy boundary, not at every annotated method call.
- Put transaction ownership on the use case; `@Modifying` is not a transaction boundary.

## Putting It All Together

Review a repository method by tracing one read and one write all the way to the database and back. For `openOrders`, the screen asks for orders, the ID query limits orders, and the fetch query loads only the associations needed for the response. For `closeOne`, the service changes the managed entity and lets Hibernate check its version during flush. For `closeOverdue`, the service deliberately trades per-entity behavior for a row update and returns the count.

```mermaid
flowchart TD
    Case["Service use case"] -->|Read| Page["Select ordered root IDs"]
    Page --> Fetch["Fetch and map selected roots"]
    Case -->|Single write| Entity["Change a managed entity"]
    Case -->|Set write| Update["Update rows and clear state"]
    Fetch --> Verify["Verify SQL and outcome"]
    Entity --> Verify
    Update --> Verify
```
1. **Service use case** defines the caller’s result and the transaction boundary before you choose the query.
2. On the **Read** branch, **Select ordered root IDs** limits the roots in PostgreSQL. **Fetch and map selected roots** loads their required lines and returns views in the selected order.
3. On the **Single write** branch, **Change a managed entity** keeps the object’s state and the pending versioned update in the same persistence context.
4. On the **Set write** branch, **Update rows and clear state** applies a direct update, then removes managed instances that could otherwise supply stale data.
5. All branches reach **Verify SQL and outcome**. Check the executed statements as well as the values seen by the caller, because correct values alone can hide an expensive read or a write that never committed.

Use integration tests that call the Spring-managed service against PostgreSQL. Seed more orders than fit on a page, give several orders the same timestamp, and give at least one order multiple lines. Verify the order and size of the response and inspect the ID query for a database limit. A small fixture in which every order fits can make an unbounded query look correct.

For write tests, read the result in a new transaction after the service completes. A test that opens a transaction around the service call can accidentally supply the very boundary the service forgot. Cover a managed update, a bulk update followed by a fresh read, and a failure that should roll back. Those checks distinguish a correct return value from a correct committed result.

**Key points**
- Match the result shape to the work the database must do.
- Cross a service transaction boundary before relying on managed state or rollback rules.
- Verify limits, ordering, and committed results with data that can expose the failure.
