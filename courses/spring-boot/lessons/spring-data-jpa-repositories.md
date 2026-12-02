# Spring Data JPA Repositories

Your order service needs to place an order, look it up by ID, and cancel it if it has not shipped. The first implementation opens a database connection in each method, maps result rows by hand, and repeats the same cleanup logic. The business rules are short; the code around them is not.

Jakarta Persistence, or JPA, removes some of that repetition. You map `PurchaseOrder` as an entity—a Java object whose state is mapped to database rows—and use an `EntityManager` to work with it. Hibernate is the JPA provider: it implements those operations and issues SQL. You no longer map every result row, but you still write nearly identical lookup and delete methods for each entity.

With Spring Data JPA, you declare `PurchaseOrderRepository` as an interface. Spring supplies the implementation, and your service calls `findById` instead of writing another lookup method. A transaction—a unit of database work that commits or rolls back as a whole—still belongs around the complete business action, not just around whichever repository call happens to write.

That distinction matters when two requests try to ship and cancel the same order. A repository can load the order and save changes, but it cannot decide which state transitions are legal or what your API should do when the requests collide. You want to remove the repetitive persistence code without hiding those decisions.

**A Spring Data JPA repository is an interface whose Spring-created implementation gives application code typed access to JPA entities through standard persistence operations and any queries the interface declares.**

## Choose the Repository Contract

A contract is the set of methods callers can rely on. Pick the smallest repository interface that gives your application the operations it needs. All three interfaces below use two type arguments: the entity type and the Java type of its identifier. In `JpaRepository<PurchaseOrder, Long>`, the identifier type is `Long`, not the primitive `long`.

```mermaid
flowchart TD
    Crud["CrudRepository"] --> List["ListCrudRepository"]
    List --> Jpa["JpaRepository"]
    Paging["ListPagingAndSortingRepository"] --> Jpa
    Example["QueryByExampleExecutor"] --> Jpa
```

1. `CrudRepository` defines create, read, update, and delete operations, collectively called CRUD. Methods that return multiple entities, such as `findAll`, return an `Iterable`.
2. `ListCrudRepository` extends `CrudRepository` and narrows those multi-entity return types to `List` where applicable. A `List` makes the result easier to use; it does not mean the database guarantees an order.
3. `JpaRepository` inherits the list-based CRUD contract and adds JPA-specific operations such as `flush`, `saveAndFlush`, `getReferenceById`, and methods for bulk deletion.
4. `ListPagingAndSortingRepository` gives `JpaRepository` methods to fetch results in a specified order or request one page of results. Paging and sorting interfaces do not themselves supply CRUD.
5. `QueryByExampleExecutor` gives `JpaRepository` another way to query: supply a sample object and match selected values from it.

For an order service that wants paging and uses JPA deliberately, `JpaRepository` is a reasonable default. If callers only need `save` and `findById`, you can instead extend the marker interface `Repository<PurchaseOrder, Long>` and declare just those signatures. A marker interface identifies the type as a repository without exposing a set of operations. This is useful when you want to make `findAll` or `deleteAll` unavailable through the public contract rather than relying on every caller to remember not to use them.

### What the Inherited Methods Promise

| Method | What it means |
|---|---|
| `save` | Uses JPA `persist` for an entity Spring Data considers new, or `merge` otherwise. Use the returned instance. |
| `findById` | Loads by primary key and returns an `Optional`, which is empty when no entity is found. |
| `existsById` | Answers whether a row with that ID exists at the time of the check. It does not reserve the ID or lock the row for later work. |
| `count` | Returns the total number of entities of this type as a `long`. It is not the number of rows in a page or the number matching a filter you ran earlier. |
| `delete`, `deleteById` | Delete by entity or identifier. In the standard implementation, `deleteById` does nothing if the row is already absent. |
| `deleteAll`, `deleteAllInBatch` | The ordinary operation removes entities individually; the batch variant issues a bulk delete without ordinary per-entity removal behavior. |

Use `findById` when you need the entity. An `existsById` call followed by `findById` can do extra database work and still does not guarantee the second call will find a row. Use `existsById` when the boolean is the answer, and `count` when you actually need a total. A count over a large table is not a free metadata lookup; the database still has to execute the query.

**Key points**
- `ListCrudRepository` changes return types, not query scope or ordering.
- `JpaRepository` combines list-based CRUD, paging, sorting, and JPA-specific operations.
- Pick `findById`, `existsById`, or `count` based on the answer the caller needs.

## Build an Order Repository

Add `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver to a Spring Boot project. Put the Java types in `com.example.orders`, under the package that Boot scans. The snippets use an explicit table and sequence name so you can recognize the resulting SQL. A sequence is a database object that allocates numeric identifiers.

```mermaid
flowchart LR
    Caller["Checkout caller"] --> Service["PurchaseOrderService"]
    Service --> Repo["PurchaseOrderRepository"]
    Repo --> Provider["Hibernate"]
    Provider --> Store["PostgreSQL"]
```

1. `Checkout caller` supplies a customer ID and an amount; it does not construct SQL or decide how the order gets an ID.
2. `PurchaseOrderService` defines the transaction and applies business rules such as whether the order can be cancelled.
3. `PurchaseOrderRepository` exposes typed operations for `PurchaseOrder`, including the inherited `save` and `findById`.
4. `Hibernate` maps entity fields to database columns and turns the requested persistence work into SQL.
5. `PostgreSQL` allocates identifiers, stores rows, and enforces database constraints.

### Map the Entity

An entity starts out *transient*: it is an ordinary Java object that no `EntityManager` tracks. Once it is *managed*, the current `EntityManager` tracks it and can write changes at flush time. A *detached* entity was managed before but is no longer tracked, typically because the transaction-scoped persistence context that loaded it has closed. The persistence context is the set of entity instances an `EntityManager` manages.

```java
package com.example.orders;

import java.math.BigDecimal;
import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.SequenceGenerator;
import jakarta.persistence.Table;
import jakarta.persistence.Version;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {

    public enum Status {
        PLACED, SHIPPED, CANCELLED
    }

    @Id
    @GeneratedValue(strategy = GenerationType.SEQUENCE, generator = "purchase_order_ids")
    @SequenceGenerator(
            name = "purchase_order_ids",
            sequenceName = "purchase_order_seq",
            allocationSize = 1)
    private Long id;

    @Version
    private Long version;

    @Column(name = "customer_id", nullable = false)
    private Long customerId;

    @Column(nullable = false, precision = 12, scale = 2)
    private BigDecimal total;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false, length = 16)
    private Status status;

    protected PurchaseOrder() {
    }

    private PurchaseOrder(Long customerId, BigDecimal total) {
        this.customerId = Objects.requireNonNull(customerId);
        this.total = Objects.requireNonNull(total);
        if (total.signum() <= 0) {
            throw new IllegalArgumentException("An order total must be positive");
        }
        this.status = Status.PLACED;
    }

    public static PurchaseOrder place(Long customerId, BigDecimal total) {
        return new PurchaseOrder(customerId, total);
    }

    public void cancel() {
        if (status == Status.SHIPPED) {
            throw new IllegalStateException("A shipped order cannot be cancelled");
        }
        status = Status.CANCELLED;
    }

    public Long id() {
        return id;
    }

    public Status status() {
        return status;
    }
}
```

The generated ID identifies the row. The `@Version` field supports *optimistic locking*: Hibernate compares the version it read with the version in the database when it updates the row. If two transactions both read version `3` and one successfully changes it to `4`, the other cannot update that row using version `3`. That check protects version-aware writes; it does not decide whether cancellation is allowed. The entity makes that decision.

### Declare the Repository and Its Caller

The interface needs no handwritten implementation or `@Repository` annotation. Boot configures Spring Data JPA repository scanning for the usual application package layout.

```java
package com.example.orders;

import org.springframework.data.jpa.repository.JpaRepository;

public interface PurchaseOrderRepository extends JpaRepository<PurchaseOrder, Long> {
}
```

```java
package com.example.orders;

import java.math.BigDecimal;
import java.util.NoSuchElementException;
import java.util.Optional;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PurchaseOrderService {

    private final PurchaseOrderRepository orders;

    public PurchaseOrderService(PurchaseOrderRepository orders) {
        this.orders = orders;
    }

    @Transactional
    public Long place(Long customerId, BigDecimal total) {
        return orders.save(PurchaseOrder.place(customerId, total)).id();
    }

    @Transactional(readOnly = true)
    public Optional<PurchaseOrder.Status> status(Long orderId) {
        return orders.findById(orderId).map(PurchaseOrder::status);
    }

    @Transactional
    public void cancel(Long orderId) {
        PurchaseOrder order = orders.findById(orderId)
                .orElseThrow(() -> new NoSuchElementException("Order " + orderId));
        order.cancel(); // The managed entity does not need another save call.
    }
}
```

An external call through Spring to `cancel` runs the lookup and the state change in the same transaction. Hibernate detects the change to the already managed object at flush time. This comparison between the entity's current and previously loaded state is called *dirty checking*. If the persistence context closes when the lookup transaction ends, the order becomes detached. Mutating it afterward does not by itself update the database.

Use this `application.yml` with an existing PostgreSQL database whose schema contains the mapped table and sequence. `validate` checks the schema against the mappings; it does not create it. The username and password come from the environment. Disabling `open-in-view` keeps the persistence context from being extended by Boot across an entire web request, so code returns what it needs from inside the service transaction.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: ${ORDERS_DB_USER}
    password: ${ORDERS_DB_PASSWORD}
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
```

**Key points**
- Put application decisions in the service and entity, not in a CRUD interface.
- Make the business action the transaction boundary; a managed entity can change without another `save`.
- Use a version field to detect conflicting updates rather than silently overwriting them.

## Under the Hood

At startup, Spring Data must turn `PurchaseOrderRepository` from a type declaration into an object the service can receive. At run time, the proxy routes the call to the right operation. When a transaction is active, the shared `EntityManager` reference delegates to the transaction-bound `EntityManager`. A query that can run without a transaction can instead use a temporary `EntityManager` when none is bound. These are two different jobs.

### Startup: Build the Repository Proxy

Boot establishes the usual repository scan scope from the application package. Spring Data's repository configuration infrastructure finds `PurchaseOrderRepository` and registers a bean definition—a recipe for creating a Spring bean—with `JpaRepositoryFactoryBean` as the factory bean. A factory bean supplies the object callers receive; the service gets the repository, not the factory.

`JpaRepositoryFactoryBean` creates a `JpaRepositoryFactory`. The factory resolves repository metadata, including that the domain type is `PurchaseOrder` and the ID type is `Long`. For this interface, it obtains `JpaEntityInformation` from the JPA mapping metadata and creates `SimpleJpaRepository`, which supplies the standard CRUD implementation.

The factory assembles a *proxy*: an object implementing the repository interface that can intercept calls before forwarding them. The proxy holds the routing and transaction advice needed to dispatch methods. Inherited CRUD goes to the base implementation; a declared query method, if you add one, uses the repository's query machinery instead. None of this means that Spring scans the database for orders at startup. In this example, schema validation may access the database at startup, but that's a separate operation from creating the repository.

### Run Time: Follow `save` to the Database

```mermaid
sequenceDiagram
    participant C as Caller
    participant A as Service transaction advice
    participant T as JpaTransactionManager
    participant S as Service
    participant R as Repo proxy
    participant I as SimpleJpaRepository
    participant E as Shared EM
    participant H as Hibernate
    participant D as DB
    C->>A: Invoke place with no existing transaction
    A->>T: Start transaction
    T->>H: Begin JPA EntityTransaction
    T->>T: Bind actual EntityManager to thread
    A->>S: Invoke place method body
    S->>R: save order
    R->>I: Dispatch save in existing transaction
    I->>I: Check newness via JpaEntityInformation
    I->>E: persist new order
    E->>H: Delegate to transaction-bound EntityManager
    H->>D: Read next sequence value via JDBC
    D-->>H: Return sequence value
    H->>H: Assign ID, manage order, queue INSERT
    H-->>E: persist completes
    E-->>I: persist completes
    I-->>R: Return managed order
    R-->>S: Return managed order
    S-->>A: Return order ID from method body
    A->>T: Commit transaction
    T->>H: Call EntityTransaction.commit
    H->>H: Flush pending changes
    H->>D: Issue INSERT via JDBC
    H->>D: Commit via JDBC
    D-->>H: Commit succeeds
    H-->>T: Commit completes
    T-->>A: Transaction completes
    A-->>C: Return order ID
```

1. With no existing transaction, the service's transaction advice calls `JpaTransactionManager` to start one before the `Service` method body runs. The manager binds the actual `EntityManager` to the thread. `EM` in the diagram is the shared reference that delegates to that instance, so participating calls use the same persistence context.
2. `Service` calls `Repo`, the repository proxy, with the new order. The repository call participates in the service transaction rather than starting an independent commit.
3. `Repo` routes the call to `SimpleJpaRepository.save`, which checks newness through `JpaEntityInformation`.
4. Because the order is new, `SimpleJpaRepository` calls `persist` on the shared `EM` reference, which delegates to Hibernate's transaction-bound `EntityManager`.
5. `Hibernate` asks `DB`, PostgreSQL, for the next sequence value through JDBC. With an allocation size of `1`, it obtains a sequence value for this order.
6. `DB` returns the sequence value. Hibernate assigns the ID, makes the same order instance managed, and queues the insert.
7. An assigned ID is not proof that the order row exists or that the transaction committed.
8. `Repo` returns the managed order to `Service`. At this point the order has an ID, but `save` has not itself committed the transaction.
9. When the service method body returns normally, its transaction advice asks `JpaTransactionManager` to commit the transaction started for this call. The manager calls `commit()` on the transaction-bound `EntityManager`'s `EntityTransaction`.
10. As part of that commit, `Hibernate` flushes pending changes before committing through JDBC. A *flush* synchronizes entity changes with the database inside the current transaction.
11. `Hibernate` sends the `INSERT` to `DB` through JDBC, Java's database connectivity API. An insert can fail here even though the earlier `save` returned successfully.
12. The database transaction commits only if the work succeeds. The outside caller receives the service result after the transaction advice completes, not as soon as `save` returns.

Spring's `JpaTransactionManager` manages resource-local JPA transactions in this setup. The transaction context is bound to the calling thread. The repository proxy can be shared by requests because it does not carry each request's order state. The shared `EntityManager` reference delegates to the `EntityManager` for the current transaction; the persistence context itself is not shared across request threads. Starting a worker thread inside the service does not carry the original transaction into that thread.

Hibernate tracks managed objects by entity identity, including the entity type and ID, in the persistence context. That identity map explains why two primary-key lookups in the same context can return the same Java instance without a second SQL query. Hibernate also keeps the information it needs to detect changes and queues database actions for flushing. A flush can occur before commit, for example when a query needs pending changes to be visible. It is not a synonym for commit.

### What Changes for an Existing Entity?

For `PurchaseOrder`, Spring Data's default newness check uses the non-primitive `@Version` property first. A `null` version means new. When there is no such version property, the default check uses the identifier. It does not issue an existence query to pick between `persist` and `merge`. An entity with an application-assigned ID and no suitable version property may need to implement Spring Data's `Persistable` and supply its own `isNew` answer.

For an entity considered not new, `SimpleJpaRepository.save` calls `EntityManager.merge`. If the argument is detached, JPA copies its state to a managed instance and returns that instance; the detached argument does not become managed. Resolving the target can require a database read. If a row that should exist has disappeared, a merge can fail rather than insert a replacement. `save` is neither a PostgreSQL upsert nor a promise that an `UPDATE` will always run.

`findById` delegates to `EntityManager.find`. Hibernate can satisfy the call from the current persistence context; otherwise it can load the row. For the simple ID in this lesson, `existsById` uses a count query restricted to the ID instead of loading the entity. `count` asks for the total without that restriction. `deleteById` loads the entity if present and takes the normal removal path, letting Hibernate apply per-entity lifecycle behavior when removing it.

### See It Yourself

Add these logger entries to `application.yml` in a local run. Bind values can contain sensitive information, so do not leave this trace logging on in a shared environment.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Set breakpoints in `SimpleJpaRepository.save` and `SimpleJpaRepository.findById`. Place one order and watch the sequence lookup, then the insert as the transaction finishes. Cancel that order and watch the lookup and version-checked update even though `cancel` never invokes `save`. Compare two ID lookups inside one service transaction with the same lookups in separate transactions. The former can reuse the managed instance; the latter do not share a persistence context.

**Key points**
- Startup builds a proxy and its method routing; calls that participate in a transaction use that transaction's persistence context.
- `save` chooses `persist` or `merge` from entity newness, not from a database existence check.
- A generated ID, a flush, and a successful database commit are three different events.
- Follow repository breakpoints and SQL logs together to see where each operation actually happens.

## Keep Repository Calls Safe Under Load

The hard part of using repositories in production is bounding the work each call does. A method that looks harmless over 20 rows can hold a request thread and database connection while it loads hundreds of thousands. The same rule applies to writes: decide how many rows an operation may touch and whether it needs ordinary entity behavior.

```mermaid
flowchart TD
    Work["Repository operation"] --> Read["Listing rows"]
    Work --> Write["Changing rows"]
    Read --> Page["Bounded page with explicit ordering"]
    Write --> Entity["Managed change"]
    Write --> Bulk["Deliberate bulk delete"]
```

1. `Repository operation` is the call you are designing. First decide whether it reads rows or changes them.
2. `Listing rows` needs a result-size limit so table growth does not translate directly into request memory and latency.
3. A bounded page caps the result size. Specify a deterministic order separately. A page can still be expensive if counting the total or skipping to a deep offset is expensive.
4. `Changing rows` requires you to decide whether the operation must apply business rules, lifecycle callbacks, or version checks per entity.
5. `Managed change` loads and changes entities in a transaction, retaining the entity behavior that those rules depend on.
6. `Deliberate bulk delete` is an option only when you mean to bypass per-entity behavior and have accounted for the state already held in the persistence context.

### Bound Reads Before Adding Traffic

The wrong version loads every order and then uses only a few. The better version asks for the first 50 by descending ID. The unique ID makes the order deterministic for a fixed set of rows. Descending ID is not a guarantee of commit order when transactions overlap.

```java
package com.example.orders;

import java.util.List;

import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;

public class OrderReadExamples {

    private final PurchaseOrderRepository orders;

    public OrderReadExamples(PurchaseOrderRepository orders) {
        this.orders = orders;
    }

    public List<Long> unboundedIds() {
        return orders.findAll().stream() // Limit applies only after rows are loaded.
                .limit(50)
                .map(PurchaseOrder::id)
                .toList();
    }

    public List<Long> firstPageIds() {
        PageRequest firstPage = PageRequest.of(0, 50, Sort.by(Sort.Direction.DESC, "id"));
        return orders.findAll(firstPage).getContent().stream() // Limit applies in SQL.
                .map(PurchaseOrder::id)
                .toList();
    }
}
```

`findAll(Pageable)` returns a `Page`, which exposes a total through `getTotalElements()`. Spring Data can sometimes infer the total from the results; otherwise it runs a count query. Getting only `getContent()` does not prevent Spring Data from running a count query when it needs one. If the caller only needs to know whether more rows are available, consider a query method returning `Slice`, a result window without a total. If requests routinely go deep into the result set, consider fetching the next window using the last seen sort key instead of asking PostgreSQL to skip a large offset.

A limit can also lose its intended effect when fetching associations. A *collection fetch join* loads a to-many association in the same query as its parent; one order can therefore occupy multiple SQL result rows. In Hibernate ORM 7.4, do not assume that a paged collection fetch join enforces the requested limit: it can silently return all rows if the same JPQL ran unpaged first. Page order IDs first and fetch details for just those IDs, restoring the ID page's order in the result, or use batch fetching, which loads associations for several parents in one query. The example avoids that issue by mapping no collection.

### Flush Deliberately and Keep the Managed Instance

If you already have a detached entity, calling `save` and then continuing to change the original object is a subtle bug. Both methods below enter with a detached order, but only the second changes the managed copy after `save`.

```java
package com.example.orders;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class DetachedOrderExamples {

    private final PurchaseOrderRepository orders;

    public DetachedOrderExamples(PurchaseOrderRepository orders) {
        this.orders = orders;
    }

    @Transactional
    public void cancelWrong(PurchaseOrder detachedOrder) {
        orders.save(detachedOrder);
        detachedOrder.cancel(); // This change is made to the detached original.
    }

    @Transactional
    public void cancelUsingManagedCopy(PurchaseOrder detachedOrder) {
        PurchaseOrder managedOrder = orders.save(detachedOrder);
        managedOrder.cancel(); // Hibernate tracks changes to the returned copy.
    }
}
```

The second method demonstrates `merge`, but the main service's load-by-ID approach is a better fit for a cancellation command. The caller supplies an ID and the intent to cancel, not a full state snapshot to merge. The service reads the current order, checks its status, and lets the version check catch a conflicting update. Do not blindly retry a conflict: the newly committed state may make cancellation illegal.

`saveAndFlush` is useful when you intentionally need SQL to run before proceeding in the same transaction, such as when you want to surface a non-deferred database constraint violation at a particular point. It still does not commit. Avoid calling it for every order in an import loop: each forced flush can send work early, reducing opportunities to group SQL statements. Likewise, `saveAll` is a convenience for saving a collection, not a guarantee of one SQL statement or JDBC batching.

### Delete with the Right Semantics

Use `deleteById` when you want ordinary entity deletion and absence is acceptable. If the business action must distinguish a missing order from a removed order, load it and decide in the service. Cancellation is not deletion: it preserves the row and changes its state, so it should not use either delete path.

Use the no-argument `deleteAllInBatch()` only for an explicitly authorized operation that really means to delete all orders. The `deleteAllInBatch(Iterable<T>)` overload targets the supplied entities instead. Bulk deletion goes directly to the database rather than removing each managed entity. It does not run ordinary per-entity callbacks, JPA removal cascades, or automatic per-entity version checks. Database constraints still apply. If a bulk delete runs in a transaction where orders are already managed, those Java objects can remain in the persistence context even though their rows are gone. Prefer an isolated transaction with a clean context; if you must mix the operations, flush pending work first and clear the context afterward, knowing that clearing detaches all managed entities.

**Key points**
- Limit rows in SQL, not after `findAll` has materialized them.
- Prefer load-and-change for business commands; when using `merge`, keep the returned instance.
- `saveAndFlush` sends SQL sooner, not more durably.
- Use bulk deletion only when bypassing per-entity behavior is intentional.

## What Spring Data JPA Repositories Are NOT

```mermaid
flowchart TD
    Question["What promise do you need?"] --> Atomic["Several changes commit together"]
    Question --> Upsert["Insert or update by a unique key"]
    Question --> Report["Return a large report"]
    Atomic --> Service["Service transaction"]
    Upsert --> SQL["Explicit database operation"]
    Report --> Model["Purpose-built read query"]
```

1. `What promise do you need?` starts from the behavior the caller needs, not from the closest-sounding repository method.
2. `Several changes commit together` is an atomicity requirement: either all the database changes succeed or none do. A `Service transaction` defines that boundary around the complete action.
3. `Insert or update by a unique key` is a database conflict-handling requirement. An `Explicit database operation` can express what happens when that key already exists.
4. `Return a large report` is a read-shape and volume requirement. A `Purpose-built read query` selects and aggregates only what the report needs rather than constructing every entity.

### Not Your Business Transaction Boundary

The inherited CRUD methods have transaction settings in `SimpleJpaRepository`: read operations default to `readOnly = true`, while operations that modify data use ordinary write transactions. Those settings are useful for a standalone repository call. They do not make two separately committed calls into one action. If recording a change requires updating the order and saving a history row, wrap both operations in one service transaction. With the default propagation, participating repository calls use the outer transaction's settings.

`readOnly = true` is a hint to the transaction infrastructure and provider, not a substitute for access control or a way to run writes cheaply. PostgreSQL can reject writes when the transaction actually runs on a read-only connection. Put writes in a write transaction instead of relying on what a particular provider or connection happens to permit.

### Not a Database Upsert

An *upsert* is an insert that handles a conflict on a database key by performing a specified update instead. Calling `existsById` before `save` does not implement one. Two requests can both observe absence and then attempt the same insert. The database's unique constraint still decides what can be committed. PostgreSQL's `INSERT ... ON CONFLICT ... DO UPDATE` is an example of explicitly defining that conflict behavior. Use it when that is actually the business rule, not to hide conflicting state transitions.

### Not the Right Shape for Every Read

An entity is useful when you need to work with its state and lifecycle. A report that groups sales by month needs grouped totals, not one managed object per order. Use a *projection*, a result type containing only the requested fields, or use an explicit SQL query when database features make the query clearer. You can keep JPA on the write path without forcing every analytical read through an entity graph.

**Key points**
- Repository transaction defaults do not replace a service-level business boundary.
- Entity newness and database conflict handling solve different problems.
- Use entities for entity work and purpose-built queries for large reports.

## Putting It All Together

Start with the operation the caller needs. A request to place an order creates a new entity and uses `save`. A request to see its status needs one row, so use `findById` and return the status from inside the read transaction. A cancellation works on an existing row and must apply a rule to its current state, so load it and change the managed entity.

```mermaid
flowchart TD
    Request["Order request"] --> Place["Place order"]
    Request --> Check["Check status"]
    Request --> Cancel["Cancel order"]
    Place -->|Valid input| Save["Save new entity"]
    Check --> Lookup["Find by ID"]
    Cancel --> Lookup
    Lookup -->|Absent| Missing["Handle absence"]
    Lookup -->|Found| Present["Read or change current state"]
    Save --> Result["Finish transaction"]
    Present -->|Status found or cancellation accepted| Result
    Missing -->|Status check produces empty result| Result
    Missing -->|Cancellation throws| Failure["Roll back write transaction"]
    Present -->|Shipped order throws| Failure
    Place -->|Invalid input throws| Failure
```

1. `Order request` expresses one business action. Route it to `Place order`, `Check status`, or `Cancel order` according to the caller's intent.
2. `Place order` validates the input and calls `Save new entity`. Spring Data uses `persist` and the sequence supplies the ID.
3. `Check status` uses `Find by ID` inside a read transaction. It needs the status, not a second query to test existence.
4. `Cancel order` also uses `Find by ID`, but inside a write transaction so the lookup and state change use one persistence context.
5. `Handle absence` means returning an empty result for a status check or raising the service's missing-order error for cancellation.
6. `Read or change current state` means either returning the status value or applying `cancel` to the managed order. The cancellation rule rejects an already shipped order.
7. `Finish transaction` completes the read or commits the write. For placement, the insert must succeed. For a changed order, the version check must succeed. Neither write is successful merely because the repository method returned.

When you review the next repository call, ask how many rows it may touch, what transaction it participates in, and how a conflicting write is detected. If you can answer all three, you can usually tell whether the inherited method fits or whether you need a narrower contract, a different query, or an explicit database operation.

**Key points**
- Create with `save`, read with `findById`, and change managed entities inside a service transaction.
- Make absence, ordering, result size, and concurrent updates explicit where they matter.
- Verify the SQL and transaction lifecycle before assuming what a repository call costs.
