# @ManyToOne and @OneToMany

The support team opens order `WEB-1042` and sees a customer name copied into the order record. When Mina Patel corrects her name, the customer screen changes, but the order screen still shows the old value. For this screen, support wants the current name, not a snapshot taken at checkout.

The database already has a customer record with its own ID. The order can store that ID instead of copying the name. A second order, `WEB-1043`, can store the same customer ID without changing the first order.

In Java, the two screens need to navigate in opposite directions. The order screen needs one customer. The customer screen needs that customer's orders. You want both paths without storing the relationship twice.

You also want each screen to control how much it reads. Saving an order should not load Mina's entire order history, and showing 50 orders should not automatically issue 50 more queries for customer names.

**`@ManyToOne` maps an entity reference shared by many rows, and `@OneToMany` maps a collection of related entities, which can be the reverse view of that same reference.**

## Start With the Foreign Key

A foreign key is a database constraint that requires a value in one table to match a key in another. Here, `purchase_order.customer_id` must match `customer.id`. Put the foreign key on the many side: each order row has room for exactly one customer ID, and any number of order rows can use the same ID.

```mermaid
flowchart LR
    First["Order WEB-1042"] --> Buyer["Customer Mina"]
    Second["Order WEB-1043"] --> Buyer
```

1. `Order WEB-1042` stores the ID of `Customer Mina` in its `customer_id` column. The database checks that the customer exists.
2. `Order WEB-1043` stores the same ID and points to the same `Customer Mina` row.
3. `Customer Mina` is stored once. Both links live in the order rows, so the customer row needs neither another column nor a stored list of order IDs.

Putting `order_id` on `customer` instead would give each customer one slot for an order. Adding a second order would require replacing the value or changing the schema. The foreign key belongs where another occurrence of the relationship can be represented by another row.

Create the tables in `src/main/resources/schema.sql` for the local example:

```sql
create table if not exists customer (
    id uuid primary key,
    display_name varchar(120) not null
);

create table if not exists purchase_order (
    id uuid primary key,
    order_reference varchar(64) not null,
    customer_id uuid not null,
    constraint purchase_order_customer_fk
        foreign key (customer_id) references customer (id)
);

create index if not exists purchase_order_customer_id_id_idx
    on purchase_order (customer_id, id);
```

The foreign key rejects an unknown customer ID. `not null` rejects a missing one. There is no unique constraint on `customer_id`: adding one would prevent Mina from having a second order. A customer with no orders is still valid because the constraint is on the order table.

PostgreSQL does not automatically create an index on the referencing columns of a foreign key. The index above starts with `customer_id`, so PostgreSQL has an efficient access path for finding a customer's orders. Its second column can support ordering those rows by ID. The index takes space and adds work to writes, but it avoids making every customer-history lookup depend on scanning the order table.

**Key points**
- Put `customer_id` on `purchase_order`, not `order_id` on `customer`.
- Use both a foreign key and `not null` when every order must have a customer.
- Index the foreign key for the lookups you actually run; do not make it unique.

## Map the Relationship in Java

An entity is a Java type that Jakarta Persistence maps to stored data. In this mapping, `PurchaseOrder.customer` is the **owning side**: Hibernate uses that field to determine the foreign-key value. `Customer.orders` is the **inverse side**: it describes how to navigate back through the same relationship. The value of `mappedBy` is the Java field name `customer`, not the SQL column name `customer_id`.

```java
package com.example.relationships;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import java.util.Objects;
import java.util.UUID;

@Entity
public class PurchaseOrder {

    @Id
    private UUID id;

    @Column(name = "order_reference", nullable = false, length = 64)
    private String reference;

    @ManyToOne(fetch = FetchType.LAZY, optional = false) // Controls customer_id.
    @JoinColumn(name = "customer_id", nullable = false)
    private Customer customer;

    protected PurchaseOrder() {
    }

    PurchaseOrder(Customer customer, String reference) {
        this.id = UUID.randomUUID();
        this.customer = Objects.requireNonNull(customer, "customer");
        this.reference = Objects.requireNonNull(reference, "reference");
    }

    public UUID id() {
        return id;
    }

    public String reference() {
        return reference;
    }

    public Customer customer() {
        return customer;
    }
}
```

`optional = false` describes the required relationship in the entity model. `nullable = false` describes the join column in the mapping. Neither annotation replaces the database constraint in an existing schema. The SQL is what protects the data when a migration, a script, or another application writes an order.

```java
package com.example.relationships;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

@Entity
public class Customer {

    @Id
    private UUID id;

    @Column(name = "display_name", nullable = false, length = 120)
    private String displayName;

    @OneToMany(mappedBy = "customer") // Names the owning field and defaults to LAZY.
    private List<PurchaseOrder> orders = new ArrayList<>();

    protected Customer() {
    }

    public Customer(String displayName) {
        this.id = UUID.randomUUID();
        this.displayName = Objects.requireNonNull(displayName, "displayName");
    }

    public PurchaseOrder placeOrder(String reference) {
        PurchaseOrder purchase = new PurchaseOrder(this, reference);
        orders.add(purchase);
        return purchase;
    }

    public UUID id() {
        return id;
    }

    public String displayName() {
        return displayName;
    }

    public List<PurchaseOrder> orders() {
        return List.copyOf(orders); // Reading the snapshot can load the entire collection.
    }
}
```

`placeOrder` sets both Java directions. The constructor sets the owning reference, and the helper adds the same order to the inverse list. This keeps the objects consistent for code that sees both of them. Returning a snapshot prevents callers from treating the list as an independent way to change the foreign key.

A transaction groups database operations so they succeed or fail together. The JPA `EntityManager` provides access to the **persistence context**, the set of entity instances Hibernate tracks for that work. Calling `persist` makes a new instance **managed**, meaning Hibernate tracks it and will insert it. This mapping does not ask Hibernate to carry `persist` from the customer to its orders, so the command persists both explicitly.

```mermaid
flowchart LR
    Command["OrderCommands"] --> Place["Customer.placeOrder"]
    Place --> Owner["PurchaseOrder.customer"]
    Place --> Reverse["Customer.orders"]
    Command --> Save["EntityManager.persist"]
```

1. `OrderCommands` calls `Customer.placeOrder` to create an order for a new customer.
2. `Customer.placeOrder` sets `PurchaseOrder.customer` through the order constructor. This is the reference Hibernate uses when writing `customer_id`.
3. `Customer.placeOrder` also adds the order to `Customer.orders` so the new customer's in-memory list is accurate.
4. `OrderCommands` calls `EntityManager.persist` for both instances. Constructing an object and adding it to a list do not by themselves schedule an insert.

```java
package com.example.relationships;

import jakarta.persistence.EntityManager;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderCommands {

    private final EntityManager entityManager;

    public OrderCommands(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public Placement openAccountAndPlaceOrder(String name, String reference) {
        Customer customer = new Customer(name);
        PurchaseOrder purchase = customer.placeOrder(reference);
        entityManager.persist(customer);
        entityManager.persist(purchase);
        return new Placement(customer.id(), purchase.id());
    }

    @Transactional
    public UUID placeOrderFor(UUID customerId, String reference) {
        Customer customer = entityManager.getReference(Customer.class, customerId);
        PurchaseOrder purchase = new PurchaseOrder(customer, reference);
        entityManager.persist(purchase); // Writes the owning side without reading the history.
        return purchase.id();
    }

    public record Placement(UUID customerId, UUID orderId) {
    }
}
```

`placeOrderFor` is a different write path. It needs an existing customer ID, not the customer's name or order history. `getReference` lets Hibernate represent that customer without normally selecting its row just to bind the ID. It is not an existence check. If you need to report an unknown customer before attempting the insert, use `find` and handle a missing result; keep the foreign key regardless.

This second command deliberately does not update the inverse list. Use that approach when you do not read or rely on the list in the same transaction. If the caller already holds an initialized `Customer.orders`, writing the owning side does not refresh that Java list. Use the helper when you need both sides to stay consistent in memory.

**Key points**
- `@JoinColumn` names a database column; `mappedBy` names a Java field.
- Set `PurchaseOrder.customer` to control the foreign key.
- Use a helper to keep both directions consistent when both are in use.
- An order-only command does not need to load the entire customer history.

## Under the Hood

### What Hibernate Builds at Startup

Spring Boot builds a JPA `EntityManagerFactory`, implemented by Hibernate's `SessionFactory`. Hibernate reads the entity annotations and builds reusable metadata. Its `EntityPersister` implementations describe entities, and its `CollectionPersister` implementations describe collections such as `Customer.orders`. This metadata is shared by sessions; the entity instances loaded for a request are not.

Because `@Id` is on a field in both classes, Hibernate uses field access. It reads and writes the mapped fields without calling `placeOrder` or `orders()`. At startup it resolves `mappedBy = "customer"` to the mapped field on `PurchaseOrder`. Changing the value to `"customer_id"` fails mapping setup because Hibernate is looking for a Java attribute, not a column.

With `ddl-auto: validate`, Boot asks Hibernate to run its schema validator, which checks the mapping against the existing schema. Validation does not run the lesson's DDL or stand in for checking every constraint and index. The local SQL initializer creates the schema first; the validation step checks that Hibernate can use the expected tables and columns.

### From `persist` to an Insert

A Spring transaction proxy is a wrapper that intercepts a call before it reaches the service. For an external call to `openAccountAndPlaceOrder`, Spring's `TransactionInterceptor` delegates transaction management to `JpaTransactionManager`. A Hibernate `Session` is the provider's implementation of the JPA work context; the transaction manager binds the corresponding `EntityManager` to the calling thread. The injected shared `EntityManager` delegates to that transaction's instance.

A **flush** synchronizes pending changes in the persistence context with the database. It is not the same as a commit: SQL can execute during a flush and still be rolled back. The example assigns UUIDs in Java, so it does not need an immediate insert to obtain an ID.

```mermaid
sequenceDiagram
    participant App as App
    participant Tx as Spring
    participant Cmd as OrderCommands
    participant ORM as Hibernate
    participant DB as PostgreSQL
    App->>Tx: openAccountAndPlaceOrder
    Tx->>ORM: Begin transaction
    Tx->>Cmd: Invoke command
    Cmd->>ORM: Persist customer
    Cmd->>ORM: Persist order
    Cmd-->>Tx: Return placement
    Tx->>ORM: Commit
    ORM->>DB: Insert customer
    ORM->>DB: Insert order
    ORM->>DB: Commit database transaction
    DB-->>ORM: Commit accepted
    ORM-->>Tx: Commit complete
    Tx-->>App: Return placement
```

1. `App` calls `openAccountAndPlaceOrder` through `Spring`, so the transaction starts before the service method runs.
2. `Spring` starts the transaction in `Hibernate`, then invokes `OrderCommands` on the same thread.
3. `OrderCommands` asks `Hibernate` to persist the customer, then the order. Hibernate tracks each managed instance in its persistence context, using an `EntityKey` to identify it, and queues insert work in its `ActionQueue`.
4. `OrderCommands` returns the placement to `Spring`, not yet to `App`. Constructing the return value does not mean the data has committed.
5. `Spring` asks `Hibernate` to commit. Hibernate flushes the queued changes before the database commit.
6. `Hibernate` sends the customer insert to `PostgreSQL` through JDBC. The referenced row now exists in the transaction.
7. `Hibernate` sends the order insert with the customer ID taken from `PurchaseOrder.customer`. `PostgreSQL` checks the foreign key on that insert.
8. `Hibernate` asks `PostgreSQL` to commit. `PostgreSQL` acknowledges the commit, and `Hibernate` reports completion to `Spring`.
9. `Spring` returns the placement to `App`. If the insert or commit fails, the caller gets an exception rather than a successful placement.

This example has no intervening query or explicit flush. In other transactions, a query can trigger an earlier flush. The important distinction is that the owner supplies the foreign-key value and that PostgreSQL enforces the constraint when the SQL runs, not when a Java field changes.

### From a Java Getter to a Select

A **lazy** association defers loading related data until it is needed. An entity proxy is an object that can represent an entity by ID before loading its remaining state. In the ordinary proxy-based setup shown here, Hibernate can use the `customer_id` in the order row to make a `Customer` proxy without selecting the customer row. Hibernate proxies implement `HibernateProxy` and use a `LazyInitializer` to resolve the entity when needed.

```mermaid
sequenceDiagram
    participant Read as OrderReads
    participant ORM as Hibernate
    participant DB as PostgreSQL
    Read->>ORM: Find purchase order
    ORM->>DB: Select order by ID
    DB-->>ORM: Order row with customer ID
    ORM-->>Read: Order with customer proxy
    Read->>ORM: Read customer display name
    ORM->>DB: Select customer by ID
    DB-->>ORM: Customer row
    ORM-->>Read: Return display name
```

1. `OrderReads` asks `Hibernate` to find the order inside a transaction. This trace starts with neither entity loaded in the persistence context.
2. `Hibernate` selects the order by ID. `PostgreSQL` returns the order row, including `customer_id`.
3. `Hibernate` returns the managed order to `OrderReads`. It can populate the customer reference with a proxy because the order row already supplies the ID.
4. `OrderReads` calls `displayName()` on the customer reference. The proxy asks `Hibernate` to resolve the customer because the ID alone cannot answer that call.
5. `Hibernate` selects the customer by ID, `PostgreSQL` returns the row, and `Hibernate` supplies the display name to `OrderReads`. If the customer is already loaded in the same context, Hibernate can reuse it instead.

The reverse path uses a collection wrapper rather than one entity proxy. With the unordered list mapping shown here, Hibernate uses a `PersistentBag`. When `Customer.orders()` copies the contents, the wrapper initializes the collection if necessary. Hibernate loads order rows with `customer_id` equal to the customer's ID and populates the collection. A list with 100,000 orders is still a list with 100,000 orders; lazy loading delays that work, but it does not bound it.

These reads run on the calling thread. Hibernate does not start a worker for each association. Every additional database round trip can extend the time the transaction holds a connection, and traversing the same session from parallel tasks is not a safe way to reduce that time.

### See It Yourself

In a local Boot project, put the DDL in `src/main/resources/schema.sql` and use this `src/main/resources/application.yml`. The `open-in-view` setting prevents a web request from keeping the persistence context open beyond the service transaction.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/relationships
    username: relationships
    password: ${DATABASE_PASSWORD}
  sql:
    init:
      mode: always
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
logging:
  level:
    org.hibernate.SQL: DEBUG
```

Run the demo at the end of the lesson. Look for the customer insert before the first order insert, then a second order insert without a customer-history select. In the name lookup, put a breakpoint between `requireOrder(orderId)` and `displayName()`: with a fresh persistence context, the order select has happened but the customer select has not. When the demo reads `Customer.orders()`, look for a select filtered by `customer_id`. Use SQL debug logging locally; a busy service can generate a large volume of it.

**Key points**
- Hibernate builds mapping metadata at startup and tracks individual instances at run time.
- `persist` makes an instance managed; a flush sends SQL; a commit makes the transaction durable.
- An order row contains enough information to represent an unloaded customer by ID.
- Reading a lazy collection can load every matching row on the calling thread.

## Keep Fetching Predictable in Production

A fetch strategy describes when related data must or may be loaded. Jakarta Persistence defaults `@ManyToOne` to `EAGER` and `@OneToMany` to `LAZY`. `EAGER` requires the provider to fetch the association; `LAZY` permits the provider to defer it. Neither setting specifies a SQL join. Hibernate can satisfy eager loading with a join in one code path and secondary selects in another.

That is the trap in leaving `@ManyToOne` at its default. A query that only needs order references can still pay to load customers it never reads. Explicit `LAZY` avoids asking for that work on every path, but it does not fix a loop that later asks each order for its customer's name.

```mermaid
flowchart TD
    Page["Support order list"] --> Entities["Load orders as entities"]
    Entities --> Names["Read each customer name"]
    Names --> Extra["Additional customer selects"]
    Page --> Project["Project the summary in SQL"]
    Project --> Result["One bounded result"]
```

1. `Support order list` can start by choosing `Load orders as entities`, which selects up to 50 orders.
2. `Load orders as entities` leads to `Read each customer name`, which asks each order's customer reference for state that may not be loaded.
3. `Read each customer name` leads to `Additional customer selects` for customers Hibernate has not already loaded.
4. `Support order list` can instead choose `Project the summary in SQL`, asking the database for only the required fields from both tables.
5. `Project the summary in SQL` produces `One bounded result` because each order joins to one customer, and the query limits the number of orders returned.

A **projection** selects the values a caller needs rather than loading whole entities. A data transfer object, or DTO, carries those values without a live relationship to the session. Both examples below return this DTO; what differs is where the data is assembled.

```java
package com.example.relationships;

import java.util.UUID;

public record OrderSummary(UUID id, String reference, String customerName) {
}
```

The wrong path bounds the number of orders but still resolves customer names one at a time. This is the **N+1 query problem**: one query loads the initial rows, then accessing related data can trigger up to one extra query per row. With 50 distinct customers, no relevant cached data, and no batch fetching, that can mean one order select and 50 customer selects. If all 50 orders belong to Mina, Hibernate can reuse her loaded instance within the same persistence context.

```java
package com.example.relationships;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderReadMistakes {

    private final EntityManager entityManager;

    public OrderReadMistakes(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<OrderSummary> firstOrderSummaries() {
        return entityManager.createQuery("""
                select purchase from PurchaseOrder purchase
                order by purchase.id
                """, PurchaseOrder.class)
                .setMaxResults(50)
                .getResultList()
                .stream()
                .map(purchase -> new OrderSummary(
                        purchase.id(),
                        purchase.reference(),
                        purchase.customer().displayName())) // Can issue a customer select.
                .toList();
    }
}
```

The right path uses JPQL, the query language that refers to entities and their fields. The constructor expression builds `OrderSummary` from the selected values. Hibernate translates the join on `purchase.customer` to a join on the foreign key. Sorting by UUID gives a deterministic order for this exercise; it does not mean newest first.

```java
package com.example.relationships;

import jakarta.persistence.EntityManager;
import java.util.List;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderReads {

    private final EntityManager entityManager;

    public OrderReads(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<OrderSummary> firstOrderSummaries() {
        return entityManager.createQuery("""
                select new com.example.relationships.OrderSummary(
                    purchase.id, purchase.reference, buyer.displayName)
                from PurchaseOrder purchase
                join purchase.customer buyer
                order by purchase.id
                """, OrderSummary.class)
                .setMaxResults(50) // Limits order rows without joining a collection.
                .getResultList();
    }

    @Transactional(readOnly = true)
    public String customerNameFor(UUID orderId) {
        PurchaseOrder purchase = requireOrder(orderId);
        return purchase.customer().displayName();
    }

    @Transactional(readOnly = true)
    public List<String> orderReferencesForSmallAccount(UUID customerId) {
        Customer customer = entityManager.find(Customer.class, customerId);
        if (customer == null) {
            throw new IllegalArgumentException("Unknown customer: " + customerId);
        }
        return customer.orders().stream().map(PurchaseOrder::reference).toList();
    }

    @Transactional(readOnly = true)
    public PurchaseOrder detachedOrderForDemo(UUID orderId) {
        return requireOrder(orderId);
    }

    private PurchaseOrder requireOrder(UUID orderId) {
        PurchaseOrder purchase = entityManager.find(PurchaseOrder.class, orderId);
        if (purchase == null) {
            throw new IllegalArgumentException("Unknown order: " + orderId);
        }
        return purchase;
    }
}
```

A **fetch join** loads an association into the returned entities as part of a query. It is useful when you need the entities and will use the association, rather than just displaying a few fields. But joining a collection repeats the parent SQL row for every child. A customer with 10,000 orders can therefore produce 10,000 SQL rows even though the Java result has one customer.

Do not page customers by applying `setMaxResults(50)` to this collection fetch join:

```text
select buyer
from Customer buyer
left join fetch buyer.orders
order by buyer.id
```

Hibernate may read joined rows and apply the limit in memory. In Hibernate ORM 7.4, a paged collection fetch join can even return all results if the same JPQL ran unpaged first. Page customer IDs in the first query, then load associations for those IDs in a separate query:

```text
select buyer.id
from Customer buyer
order by buyer.id

select buyer
from Customer buyer
left join fetch buyer.orders
where buyer.id in :ids
```

Apply the limit only to the first query, skip the second query for an empty ID page, and restore the ID page's order after loading. This bounds the number of parents, not the number of child rows. For a customer history screen, page the `PurchaseOrder` rows directly by `customer_id` instead of fetching `Customer.orders` and slicing it in Java.

**Key points**
- `@ManyToOne` defaults to `EAGER`; `@OneToMany` defaults to `LAZY`.
- `EAGER` does not promise a join, and `LAZY` does not prevent N+1 queries.
- Project a bounded set of fields for a list screen instead of walking entities.
- Page IDs before fetching collections, or page the child rows directly.

## What This Relationship Mapping Is NOT

### Not an In-Memory Synchronization Rule

`mappedBy` tells Hibernate where the foreign-key value comes from. It does not teach a Java list to update a field on another object. If you add an order only to a mutable inverse list, that edit does not set `PurchaseOrder.customer`. Conversely, writing an order with `placeOrderFor` does not add it to a list that was already loaded. Use the helper when both directions matter to the current operation.

### Not an Insert or Delete Policy

A cascade is propagation of an entity operation from one entity to another. Neither association in this example declares one. Persisting Mina does not give you a guarantee that her new order is inserted, so the command explicitly persists both. Removing an order from the inverse list does not delete the order row. With the foreign key shown here, deleting a customer that still has orders is rejected. That is a separate database rule, not a side effect of the `@OneToMany` annotation.

### Not an API Response Shape

A **detached** entity is no longer tracked by an open persistence context. Returning one from a service does not turn unloaded associations into plain data. In this example, a fresh order read can return a proxy that cannot load its customer after the transaction has closed.

```mermaid
flowchart TD
    Managed["Managed order"] --> InTx["Read name in transaction"]
    InTx --> Name["Plain display name"]
    Managed --> Return["Return entity with unloaded proxy"]
    Return --> Later["Read name after transaction"]
    Later --> Failure["LazyInitializationException"]
```

1. `Managed order` can take the `Read name in transaction` path. Hibernate can load the customer because the session is still open.
2. `Read name in transaction` produces a `Plain display name`. The caller can use that string without a session.
3. Alternatively, `Managed order` can take the `Return entity with unloaded proxy` path. When the transaction ends, the order and proxy are no longer attached to that session.
4. `Read name after transaction` asks the detached proxy to supply state it does not have.
5. `LazyInitializationException` is Hibernate's failure for that access. If the name was loaded earlier, the same mistake can appear to work, which is why a passing test with preloaded data is not enough.

```java
package com.example.relationships;

import java.util.UUID;

public final class DetachedOrderExample {

    private DetachedOrderExample() {
    }

    public static String wrongNameRead(OrderReads reads, UUID orderId) {
        PurchaseOrder purchase = reads.detachedOrderForDemo(orderId);
        return purchase.customer().displayName(); // Fails if the proxy is detached and unloaded.
    }

    public static String rightNameRead(OrderReads reads, UUID orderId) {
        return reads.customerNameFor(orderId); // Resolves the name inside the transaction.
    }
}
```

Run the comparison from a caller with no surrounding transaction, using the Spring-managed `OrderReads` service and the configuration shown earlier. For an API, return the name or a DTO with the values you intend to expose. That also keeps a serializer from discovering an unbounded collection by following getters.

**Key points**
- A write to one Java direction does not automatically update the other.
- Cascades and database delete rules are separate from relationship mapping.
- Resolve required data inside the transaction and return values, not unloaded proxies.

## Putting It All Together

Use a Boot project with `spring-boot-starter-data-jpa`, the PostgreSQL JDBC driver (`org.postgresql:postgresql`), and the Spring Boot Maven plugin. Put the classes under your application's scan root. The profile below enables a local startup demo without turning every application start into a write operation.

```mermaid
flowchart LR
    Demo["RelationshipDemo"] --> Write["OrderCommands"]
    Write --> Rows["PostgreSQL rows"]
    Rows --> Read["OrderReads"]
    Read --> Output["Names and summaries"]
```

1. `RelationshipDemo` calls `OrderCommands` to create Mina and `WEB-1042`, then adds `WEB-1043` using the existing customer ID.
2. `OrderCommands` commits the `PostgreSQL rows`: one customer row and two order rows referencing it.
3. `OrderReads` reads those `PostgreSQL rows` after the writes have committed. Each call starts its own transaction in this demo.
4. `OrderReads` returns `Names and summaries` as plain data. Printing that data does not trigger another database query.

```java
package com.example.relationships;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

@Component
@Profile("relationship-demo")
public class RelationshipDemo implements ApplicationRunner {

    private final OrderCommands commands;
    private final OrderReads reads;

    public RelationshipDemo(OrderCommands commands, OrderReads reads) {
        this.commands = commands;
        this.reads = reads;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        var placement = commands.openAccountAndPlaceOrder("Mina Patel", "WEB-1042");
        commands.placeOrderFor(placement.customerId(), "WEB-1043");
        System.out.println(reads.customerNameFor(placement.orderId()));
        System.out.println(reads.orderReferencesForSmallAccount(placement.customerId()));
        System.out.println(reads.firstOrderSummaries());
    }
}
```

Create the local PostgreSQL database and role from `application.yml` and set `DATABASE_PASSWORD` in your environment. Start with an empty database if you want to verify exactly two orders; each demo run inserts new rows.

```bash
SPRING_PROFILES_ACTIVE=relationship-demo mvn spring-boot:run
```

To check the stored relationship independently of the Java objects, run this query in PostgreSQL:

```sql
select purchase.order_reference, buyer.display_name
from purchase_order purchase
join customer buyer on buyer.id = purchase.customer_id
where purchase.order_reference in ('WEB-1042', 'WEB-1043')
order by purchase.order_reference;
```

On a fresh database, both order references should resolve to `Mina Patel`. The demo's collection output may show the two references in either order because the collection mapping specifies no sort. The summary query has its own explicit order and does not initialize any customer collection.

For a production design, start by placing the foreign key correctly. Map the reverse collection only if a use case needs to navigate it. Then review the write and read paths separately: a write needs the owning reference and a valid foreign key; a read needs an explicit answer to how many rows and queries it can afford.

**Key points**
- Verify the relationship in PostgreSQL as well as in Java.
- Use the inverse collection for deliberate navigation, not as the default way to list an unbounded history.
- Review foreign-key integrity, transaction boundaries, and query count separately.
