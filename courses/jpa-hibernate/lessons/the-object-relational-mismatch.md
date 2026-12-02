# The Object-Relational Mismatch

A warehouse developer needs to show what is in order `4201`. In Java, the order holds two lines. One line holds a reference to a product called “Desk Lamp.” The developer writes `line.getProduct().getName()` and gets the name. There is no search loop, and the code never mentions a database.

In PostgreSQL, the same order occupies one row in `orders` and two rows in `order_line`. The lamp lives in `product`. An order line stores the lamp’s ID, `81`, not a reference to a Java object. To read the name, the database uses that ID to match rows across tables.

Hibernate can build Java objects from those rows. The first version of the warehouse screen uses that capability to load an order and walk from each line to its product. It works. Then the same code runs for 50 orders at once, and the team discovers that an ordinary getter can issue a database query.

The team keeps the objects for changing an order. For the warehouse screen, it asks the database for just the fields the screen needs. The two paths use the same tables. What changes is which work happens in Java, which work happens in SQL, and when the application pays for it.

**The object-relational mismatch is the difference between how Java represents data as objects with identity, references, and behavior, and how a relational database represents it as rows connected by values.**

## One Order, Two Shapes

Start with identity: what makes this the *same* order? In Java, `first == second` asks whether two references point to the same object instance. In PostgreSQL, a primary key is a column or set of columns that uniquely identifies a row in a table. Two Java objects loaded at different times can both represent order `4201` without being the same instance.

Now look at relationships. A Java reference lets an order line navigate directly to a `Product` object. A foreign-key column stores a key value, not a copy of the target row. Here, the constraint requires the non-null `order_line.product_id` to match a `product.id`. A foreign key can also reference a key in its own table. PostgreSQL can follow the relationship in either direction by joining tables, meaning it pairs rows according to a condition such as `order_line.product_id = product.id`. Java can navigate only in the directions the code provides.

```mermaid
flowchart LR
    Order["Order 4201"] -->|"reference in list"| Line["Line 9001"]
    Line -->|"product reference"| Lamp["Desk Lamp object"]
    LineRow["order_line row 9001"] -->|"order_id = 4201"| OrderRow["orders row 4201"]
    LineRow -->|"product_id = 81"| ProductRow["product row 81"]
```
1. On the Java side, `Order 4201` holds a list containing a reference to `Line 9001`.
2. `Line 9001` can navigate to the `Desk Lamp object` through its product reference.
3. On the PostgreSQL side, `order_line row 9001` stores `order_id = 4201`. That value links it to `orders row 4201`; the order row does not store a list of line IDs.
4. The same `order_line row 9001` stores `product_id = 81`. That value links it to `product row 81`, where the name is stored once even if many lines reference it.

A third difference is shape. Java can return one order containing a list. A SQL join returns a flat result: if order `4201` has two lines, its order ID appears on two result rows. If a query joins another independent collection, such as order notes, each line can pair with each note. Three lines and four notes can produce 12 rows for one order. A short query is not necessarily a small result.

Here is the schema for the example. The IDs are assigned explicitly so that the mapping and the sample data stay easy to follow. `line_position` gives the lines an order, and the unique constraint prevents two lines in the same order from claiming the same position.

```sql
CREATE TABLE orders (
    id bigint PRIMARY KEY
);

CREATE TABLE product (
    id bigint PRIMARY KEY,
    name varchar(120) NOT NULL
);

CREATE TABLE order_line (
    id bigint PRIMARY KEY,
    order_id bigint NOT NULL REFERENCES orders (id),
    product_id bigint NOT NULL REFERENCES product (id),
    line_position integer NOT NULL CHECK (line_position > 0),
    quantity integer NOT NULL CHECK (quantity > 0),
    UNIQUE (order_id, line_position)
);

INSERT INTO orders (id) VALUES (4201);
INSERT INTO product (id, name)
VALUES (81, 'Desk Lamp'), (82, 'USB-C Cable');

INSERT INTO order_line (id, order_id, product_id, line_position, quantity)
VALUES (9001, 4201, 81, 1, 1), (9002, 4201, 82, 2, 2);
```

A Java `List` has an order. A SQL result has no guaranteed order unless the query asks for one. The database constraint ensures that line positions are unique, not that the database returns rows in position order. That last part still belongs in the mapping or query.

The example also chooses two kinds of protection for quantity. A Java method can reject a bad value as soon as a caller tries to set it. PostgreSQL's `CHECK` constraint rejects it even if an import job writes directly to the table. The rule matters in both places because neither side controls all the ways the other can be used.

**Key points**
- Java reference identity and database row identity answer different questions.
- A reference points to an object; a foreign key constrains a stored value.
- A Java collection and a SQL result have different shapes and ordering rules.

## Map the Model, Then Choose the Read

Object-relational mapping, or ORM, is the translation between those shapes. Jakarta Persistence, often called JPA, defines the annotations and interfaces used here. Hibernate is the implementation that interprets the mappings, runs SQL, and turns results into Java objects. An *entity* is a mapped Java type with persistent identity, such as `PurchaseOrder` with ID `4201`.

Use Spring Boot's `spring-boot-starter-data-jpa` with the PostgreSQL JDBC driver. JDBC is the Java interface Hibernate uses to send SQL to a relational database and read the results. Apply the SQL above to a development database, and put each public Java type in its own file. This `application.yml` tells Hibernate to validate the mapped schema instead of creating or changing it. It also keeps the persistence context out of the web response phase; the service methods below define the database work explicitly.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/warehouse
    username: warehouse
    password: ${WAREHOUSE_DB_PASSWORD}
  jpa:
    hibernate:
      ddl-auto: validate
    open-in-view: false
```

`PurchaseOrder` maps to `orders`, even though the Java class has a different name. Its `lines` collection is the inverse side of the relationship: `mappedBy = "order"` points to the Java attribute on `OrderLine` that maps the foreign key. The field represents navigation from order to line; the database link is still stored on the line.

```java
package com.example.warehouse;

import java.util.ArrayList;
import java.util.List;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import jakarta.persistence.OrderBy;
import jakarta.persistence.Table;

@Entity
@Table(name = "orders")
public class PurchaseOrder {
    @Id
    private Long id;

    @OneToMany(mappedBy = "order")
    @OrderBy("position ASC")
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {
    }

    public Long getId() {
        return id;
    }

    public List<OrderLine> getLines() {
        return List.copyOf(lines);
    }
}
```

On `OrderLine`, `@JoinColumn` names the column that holds the foreign key. `FetchType.LAZY` asks Hibernate to defer loading an association until it is needed; it does not promise that access is free. The collection on `PurchaseOrder` is lazy by default. `@OrderBy` names the Java attribute `position`, which Hibernate maps to the SQL column `line_position`. The entity's `changeQuantity` method expresses a rule that a column mapping alone cannot express to a Java caller.

```java
package com.example.warehouse;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity
@Table(name = "order_line")
public class OrderLine {
    @Id
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "order_id", nullable = false)
    private PurchaseOrder order;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "product_id", nullable = false)
    private Product product;

    @Column(name = "line_position", nullable = false)
    private int position;

    @Column(nullable = false)
    private int quantity;

    protected OrderLine() {
    }

    public Product getProduct() {
        return product;
    }

    public int getPosition() {
        return position;
    }

    public int getQuantity() {
        return quantity;
    }

    public void changeQuantity(int newQuantity) {
        if (newQuantity < 1) {
            throw new IllegalArgumentException("Quantity must be positive");
        }
        quantity = newQuantity;
    }
}
```

```java
package com.example.warehouse;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "product")
public class Product {
    @Id
    private Long id;

    @Column(nullable = false, length = 120)
    private String name;

    protected Product() {
    }

    public String getName() {
        return name;
    }
}
```

The screen needs four values, not three types of entity. A *projection* is a query result shaped for a particular read: here, one `PickRow` per line. The record carries only the values the screen needs. It is not an entity, so editing or replacing a record cannot update the database.

```java
package com.example.warehouse;

public record PickRow(long orderId, int position, String productName, int quantity) {
}
```

```mermaid
flowchart TD
    Need["What does the caller need?"] -->|"change a quantity"| Entity["OrderLine entity"]
    Need -->|"show pick rows"| Query["Pick-row query"]
    Entity -->|"apply the rule"| Change["Quantity change"]
    Query -->|"select four fields"| Rows["PickRow records"]
```
1. `What does the caller need?` separates a request to change stored data from a request to display it.
2. For `change a quantity`, load the `OrderLine entity` and ask it to apply the rule. The `Quantity change` belongs to that entity.
3. For `show pick rows`, use the `Pick-row query` to select four fields. The `PickRow records` match the screen; they do not contain associations that can trigger later SQL.

These are two ways to implement the same screen. An `EntityManager` is JPA's entry point for loading entities and running queries. A *transaction* groups database operations into a unit of work. Spring's `@Transactional` puts each public method inside that unit when it is called through the Spring-managed service. `readOnly = true` describes the intent; it is not what determines how many queries are issued.

The first implementation uses JPQL, JPA's query language over entity types and attributes. It selects orders, then navigates through their collections and products. That is the wrong shape for this screen: the method selects one type but eventually needs fields across three tables.

```java
package com.example.warehouse;

import java.util.List;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class NavigatingPickList {
    private final EntityManager entityManager;

    public NavigatingPickList(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<PickRow> read(long firstOrderId, long lastOrderId) {
        return entityManager.createQuery("""
                select purchase from PurchaseOrder purchase
                where purchase.id between :firstId and :lastId
                order by purchase.id
                """, PurchaseOrder.class)
                .setParameter("firstId", firstOrderId)
                .setParameter("lastId", lastOrderId)
                .getResultList()
                .stream()
                .flatMap(purchase -> purchase.getLines().stream() // Can load a collection per order.
                        .map(line -> new PickRow(
                                purchase.getId(),
                                line.getPosition(),
                                line.getProduct().getName(), // Can load a product on access.
                                line.getQuantity())))
                .toList();
    }
}
```

The second implementation uses a JPQL constructor expression. The joins make the related fields available to the query, and `select new` tells Hibernate to construct a result record from those values. It does not select a `PurchaseOrder` entity or initialize its `lines` collection. Both methods return one result per line and no result for an order with no lines.

```java
package com.example.warehouse;

import java.util.List;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProjectedPickList {
    private final EntityManager entityManager;

    public ProjectedPickList(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<PickRow> read(long firstOrderId, long lastOrderId) {
        return entityManager.createQuery("""
                select new com.example.warehouse.PickRow(
                    purchase.id, line.position, product.name, line.quantity)
                from OrderLine line
                join line.order purchase
                join line.product product
                where purchase.id between :firstId and :lastId
                order by purchase.id, line.position
                """, PickRow.class) // Select the result shape, not an entity graph.
                .setParameter("firstId", firstOrderId)
                .setParameter("lastId", lastOrderId)
                .getResultList();
    }
}
```

This SQL expresses the intended result. Hibernate chooses its own aliases and SQL rendering, so use the SQL log to inspect the exact statement.

```sql
SELECT purchase.id, line.line_position, product.name, line.quantity
FROM order_line AS line
JOIN orders AS purchase ON purchase.id = line.order_id
JOIN product ON product.id = line.product_id
WHERE purchase.id BETWEEN 4201 AND 4201
ORDER BY purchase.id, line.line_position;
```

**Key points**
- The mapping says where entity state and relationships live, not what every screen should load.
- A projection defines the values a particular read returns.
- Use entities where callers need identity and behavior; use a projection when they only need values.

## Under the Hood

At startup, Hibernate builds metadata: descriptions of the entity types, their identifiers, the attributes mapped to columns, and the associations mapped to foreign keys. It builds a `SessionFactory`, Hibernate's implementation of the JPA `EntityManagerFactory` contract, around those descriptions. In this example Hibernate also checks the mappings against the database because `ddl-auto` is `validate`. None of that loads order `4201` or prepares a Java object for every product.

At request time, a call through the Spring-managed `NavigatingPickList` enters Spring's `TransactionInterceptor`. The interceptor delegates transaction management to `JpaTransactionManager`, which makes a transaction-scoped `EntityManager` available to the service call on the current thread. The injected reference is shared, but it delegates to the `EntityManager` for that transaction. Hibernate's implementation is a `Session`; it is not an object to share across request threads.

A *persistence context* is the set of entity instances the session manages, plus the information it needs to track them. Hibernate's `StatefulPersistenceContext` uses identifiers such as `EntityKey` to look up entity state. The key distinguishes entities by mapped identity: product `81` is not order `81`. If the same product is encountered again in this context, Hibernate can reuse the existing reference or loaded state instead of treating it as another product. The context is sometimes called the first-level cache, but its job is also to keep one coherent view of an entity within the unit of work.

```mermaid
sequenceDiagram
    participant Caller
    participant Tx as Spring Tx
    participant App as Service
    participant Session as Hibernate
    participant DB as PostgreSQL
    Note over Caller,Session: This call starts a fresh transaction
    Caller->>Tx: Call read through the Spring proxy
    Tx->>Session: Open EntityManager and begin transaction
    Tx->>Tx: Bind EntityManager holder to current thread
    Tx->>App: Enter read
    App->>Session: Execute order JPQL
    Session->>DB: Select matching orders
    DB-->>Session: Order rows
    Session-->>App: Orders with lazy collections
    App->>Session: Read lines
    Session->>DB: Select lines for order
    DB-->>Session: Line rows
    Session-->>App: Lines with product references
    App->>Session: Read product name
    Session->>DB: Select missing product
    DB-->>Session: Product row
    Session-->>App: Product name
    App-->>Tx: Return pick rows
    Tx->>Session: Commit transaction
    Tx->>Tx: Unbind EntityManager holder from current thread
    Tx->>Session: Close EntityManager
    Tx-->>Caller: Return pick rows
```
1. The caller invokes `read` through the Spring proxy. For the fresh transaction shown, `JpaTransactionManager` opens an `EntityManager`, begins the transaction, and binds the entity manager holder to the current thread before the proxy invokes the service method. The injected `EntityManager` reference delegates to that Hibernate session.
2. `Service` passes the order JPQL to `Hibernate`. Hibernate interprets the query against its entity metadata, generates SQL, and executes it through JDBC. `PostgreSQL` sends back order rows. `Hibernate` resolves each order against the persistence context and returns orders with lazy collections.
3. `Service` reads the lines. For an uninitialized collection in this example, `Hibernate` queries `PostgreSQL` for rows with that order's `order_id`. PostgreSQL returns line rows. Hibernate maps them to lines, associates them with the collection, and supplies product references using the returned foreign keys.
4. `Service` reads a product name. The diagram shows the case where the product has not been loaded and its reference needs initialization. `Hibernate` selects the missing product from `PostgreSQL`, reads the product row, and gives the service the name. If the state is already available in the persistence context, that database trip is unnecessary.
5. `Service` returns pick rows to `Spring Tx`. On this successful call, `Spring Tx` commits and closes the transaction-scoped session. The result records contain ordinary values, so using those records after the method returns does not require a session.

The collection and the product defer work in different ways. Hibernate can represent the mapped list with a `PersistentBag`, a collection wrapper that knows whether the contents have been loaded. In the example, `List.copyOf(lines)` must read those contents, so even a getter that returns a defensive copy can trigger SQL. For the lazy product association, Hibernate can supply a subclass proxy: an object that stands in for the product and intercepts a method such as `getName()`. The foreign key already tells Hibernate which product it refers to. The product row provides the name, which the ID alone cannot provide.

The query and the lazy loads are synchronous here. The application thread doing the service call waits for the JDBC result; Hibernate does not dispatch a separate application task for each getter. PostgreSQL executes the SQL on its side of the connection. The delay for one statement might be small, but repeatedly waiting for the next result accumulates within that one request.

With `ProjectedPickList`, the startup metadata and transaction setup are the same. The runtime path differs at `getResultList()`: Hibernate translates the JPQL joins and selected attributes to SQL, reads the scalar values from the result, and invokes the `PickRow` constructor for each row. It need not create managed orders, lines, or products for this result. There is no collection wrapper or product proxy in a `PickRow` to initialize later.

Writes cross the same boundary in the other direction. A mapped object that belongs to the current persistence context is *managed*. For a normal managed entity in a write transaction, Hibernate records loaded state so it can detect later changes. During *flush*, which synchronizes pending changes with the database, Hibernate checks the entity state and sends the SQL needed to make the change. A normal commit triggers a flush if one is needed; flushing alone is not committing. Calling `changeQuantity` changes a Java field. It does not itself send an `UPDATE`.

### See It Yourself

Merge these log levels into `application.yml` in development. `org.hibernate.SQL` shows the SQL statements, and `org.hibernate.orm.jdbc.bind` shows the values Hibernate binds to statement parameters. A bound value fills a placeholder without becoming part of the SQL text. Leave binding logs off in production unless you have a specific diagnostic need and have accounted for sensitive data.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Call each Spring-managed service with `read(4201, 4201)` in a separate transaction and a fresh persistence context. With the sample data, ordinary lazy loading, and no extra fetching or caching settings, the navigating call selects the order, its lines, and each of the two products. The projected call selects the four values in one statement. Set breakpoints inside `PurchaseOrder.getLines()` and at `getResultList()` in `ProjectedPickList` to see where the two paths diverge. Avoid expanding lazy objects in the debugger while counting statements: inspecting a value through an accessor can do the very work you are trying to measure.

**Key points**
- The factory holds shared mapping metadata; the session holds transaction-local entity state.
- Collection access and product access can each turn into SQL on the calling thread.
- A scalar projection constructs result values without managing the related entities.
- Flushing sends pending writes; committing makes the transaction's changes durable.

## What Changes Under Load

A query that loads a list, followed by one query per result to load related data, is called *N+1*. Here the initial order query can be followed by one collection query per order and additional product queries. For 50 returned orders and 100 distinct products not already loaded, that is `1 + 50 + 100 = 151` statements under ordinary lazy loading without batch fetching or an applicable cache. This is a count derived from the data shape, not a benchmark. If the same product appears repeatedly, the persistence context can reduce the product count. The same code can look fine against a test fixture with one order and two shared products.

A connection pool keeps a bounded set of database connections available to the application. As each request waits on more statements, its transaction can occupy a connection longer. If enough requests overlap, later requests wait for a free connection before doing useful work. The incident may show up as a connection-acquisition timeout even when no individual order lookup is particularly slow.

```mermaid
flowchart TD
    Shape["How much data does this operation need?"] -->|"bounded screen fields"| Projection["Select pick rows"]
    Shape -->|"one order to change"| Managed["Load managed lines"]
    Shape -->|"page of orders with lines"| Ids["Page order IDs"]
    Ids -->|"load lines for those IDs"| Graph["Bounded order graph"]
    Graph -->|"keep the original order"| Page["Page of orders"]
```
1. Start at `How much data does this operation need?` Identify whether the limit is on output rows, managed objects, or parent orders before deciding how to query.
2. For `bounded screen fields`, `Select pick rows` returns the screen's fields directly. A result-size limit is still important: one statement can return too many rows.
3. For `one order to change`, `Load managed lines` brings the state you intend to change into the transaction. There is no need to fetch every product name for a quantity update.
4. For a `page of orders with lines`, `Page order IDs` first selects the IDs for the requested page. Then `Bounded order graph` loads lines for those IDs, which limits the parent orders that can be expanded.
5. `Page of orders` keeps the original order from the ID query. An `IN` predicate expresses membership, not sort order, so preserve or reapply the order explicitly.

A *fetch join* is a JPQL join that also asks Hibernate to initialize an association on the returned entities. For a single order, fetching its lines can be a good fit. For paging orders, however, a collection fetch join expands an order into multiple SQL rows. A page of 20 SQL rows is not a page of 20 orders. Hibernate can paginate such a result in memory instead of limiting the database work. In Hibernate 7.4, the same JPQL running unpaged first can also lead to a later paged collection fetch returning all results. Do not make the correctness of a page depend on which query ran first.

This comparison uses a limit on one fetch-joined query in the wrong method. The right method applies the limit to IDs, then loads the collection only for those IDs. It assumes a fixed page size of 20 and takes the last order ID from the previous page. Rebuilding the result in ID order keeps the page stable even though the second query has no `order by`.

```java
package com.example.warehouse;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class WarehouseOrderPages {
    private static final int PAGE_SIZE = 20;

    private final EntityManager entityManager;

    public WarehouseOrderPages(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<PurchaseOrder> readWrong(long afterOrderId) {
        return entityManager.createQuery("""
                select purchase from PurchaseOrder purchase
                left join fetch purchase.lines
                where purchase.id > :afterId
                order by purchase.id
                """, PurchaseOrder.class)
                .setParameter("afterId", afterOrderId)
                .setMaxResults(PAGE_SIZE) // Do not page over a collection fetch join.
                .getResultList();
    }

    @Transactional(readOnly = true)
    public List<PurchaseOrder> readPage(long afterOrderId) {
        List<Long> orderIds = entityManager.createQuery("""
                select purchase.id from PurchaseOrder purchase
                where purchase.id > :afterId
                order by purchase.id
                """, Long.class)
                .setParameter("afterId", afterOrderId)
                .setMaxResults(PAGE_SIZE) // Limit orders before expanding their lines.
                .getResultList();

        if (orderIds.isEmpty()) {
            return List.of();
        }

        List<PurchaseOrder> orders = entityManager.createQuery("""
                select purchase from PurchaseOrder purchase
                left join fetch purchase.lines
                where purchase.id in :orderIds
                """, PurchaseOrder.class)
                .setParameter("orderIds", orderIds)
                .getResultList();

        Map<Long, PurchaseOrder> ordersById = new HashMap<>();
        for (PurchaseOrder order : orders) {
            ordersById.put(order.getId(), order);
        }
        return orderIds.stream()
                .filter(ordersById::containsKey)
                .map(ordersById::get)
                .toList();
    }
}
```

The second query uses a left join, which keeps orders that have no lines. It initializes the line collections, not the products. If a caller needs product names after the transaction, give that caller a projection or load the required values within the transaction. Returning a partially loaded entity graph is not a contract that all its getters will work later.

Two queries also create two opportunities to observe changes. At PostgreSQL's default `READ COMMITTED` isolation, each statement sees its own snapshot of committed data. An order can disappear between the ID query and the fetch; the method deliberately skips a missing ID and can return a short page. Decide whether that is acceptable before changing isolation. Also note what the limit means: 20 orders can still contain thousands of lines. A limit on parents is not a limit on the child rows transferred.

**Key points**
- Count statements and returned rows with realistic relationship sizes.
- Repeated short queries can keep connections busy long enough to queue other requests.
- Page parent IDs first when you need a bounded page of parents with collections.
- Decide how to handle concurrent changes between the two reads.

## What ORM Is NOT

```mermaid
flowchart TD
    ORM["ORM mapping"] -->|"maps identity"| Identity["Not Java reference equality"]
    ORM -->|"maps navigation"| Navigation["Not a read contract"]
    ORM -->|"maps state changes"| Rules["Not a database constraint"]
```
1. `ORM mapping` relates a Java entity's identity to a database key. `Not Java reference equality` means it does not make instances from different sessions interchangeable under `==`.
2. `ORM mapping` describes associations that Java can navigate. `Not a read contract` means it does not specify the rows and columns that each use case should select.
3. `ORM mapping` translates entity changes into SQL. `Not a database constraint` means it cannot enforce storage rules on other writers, such as an import job.

### Not Java Reference Equality

Two independent transactions can load `PurchaseOrder` with ID `4201` into two different instances. `==` can say `false` even though both instances represent the same database row. If you need to compare two known orders from different calls, compare their persisted IDs. Do not compare IDs across unrelated entity types, and do not treat two not-yet-assigned IDs as proof of equality. That is a separate decision from whether you need to override `equals` on an entity.

### Not a Read Contract

An association mapping says how an order and its lines are related. A read contract says what a caller gets: perhaps the 20 next order IDs, perhaps one record per pick line. Setting an association to eager loading, which requires its data to be available when the entity is loaded, does not require Hibernate to use one SQL join. It can use additional selects. Making the association eager to fix one screen also changes unrelated reads, including a service that only needs to check whether an order exists.

### Not a Database Constraint

`optional = false` describes a required entity association. The actual foreign key is what prevents an `order_line` row from referencing a missing product. Likewise, `changeQuantity` rejects bad input on the Java path, while the SQL check rejects it on any write path. Validating the mapped schema at startup is not a substitute for applying and testing the schema changes that create those constraints.

**Key points**
- Use persisted keys to compare known row identities across contexts.
- Specify query shape per operation instead of expecting a mapping to define it.
- Put invariants that must hold for every writer in the database.

## Putting It All Together

Give reads and writes names that make their cost and purpose visible. `ProjectedPickList.read` answers the warehouse screen's question directly. `ChangeLineQuantity.change` loads one line, applies its rule, and lets Hibernate store the changed quantity. The latter uses a managed entity so it can apply `changeQuantity` and let Hibernate track the change. Direct SQL or a bulk JPQL update can change the row without loading the entity, but neither calls that Java method. It does not need to traverse the order or initialize the product just to validate an integer.

```mermaid
flowchart TD
    Request["Warehouse request"] -->|"show order 4201"| Read["ProjectedPickList"]
    Read -->|"return display values"| Screen["PickRow records"]
    Request -->|"change line 9002"| Write["ChangeLineQuantity"]
    Write -->|"check and set quantity"| Line["Managed OrderLine"]
    Line -->|"flush before commit"| Store["order_line row 9002"]
```
1. `Warehouse request` can ask to show order `4201` or change line `9002`. Those operations need different shapes of data.
2. For `show order 4201`, `ProjectedPickList` selects the display fields. `PickRow records` carry those values to the caller without requiring a session later.
3. For `change line 9002`, `ChangeLineQuantity` loads a `Managed OrderLine`. The line checks the new quantity and then changes its Java field.
4. Hibernate detects the change during flush and sends the update for `order_line row 9002`. The database checks the write; commit makes it durable.

```java
package com.example.warehouse;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ChangeLineQuantity {
    private final EntityManager entityManager;

    public ChangeLineQuantity(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void change(long lineId, int newQuantity) {
        OrderLine line = entityManager.find(OrderLine.class, lineId);
        if (line == null) {
            throw new EntityNotFoundException("No order line " + lineId);
        }
        line.changeQuantity(newQuantity); // Hibernate tracks the managed change.
    }
}
```

Call `change(9002, 3)` through the Spring-managed service, let the transaction commit, then call `ProjectedPickList.read(4201, 4201)` in a new transaction. The row for position `2` should show `USB-C Cable` with quantity `3`. Call `change(9002, 0)` instead and the Java method throws before assigning the new value. The database check remains a separate protection if a different writer tries the same invalid update.

That example proves the mapping and the basic write rule, not safe concurrent editing. If two workers replace the quantity at the same time, this mapping does not detect that one worker read an older value. Treat conflict detection as a requirement when simultaneous edits matter; do not infer it from the fact that the method is transactional.

The habit to take into the next lesson is simple: sketch the objects you need to work with, the rows you need to store, and the result each caller actually needs. Those sketches often differ. A good mapping makes the differences explicit, so a getter, a query, and a command each do work you can explain and measure.

**Key points**
- Use a projection for a bounded screen result and a managed entity for a domain change.
- Follow a Java operation to its SQL before assuming it is cheap or safe.
- Keep storage rules in the database and make concurrency guarantees explicit.
