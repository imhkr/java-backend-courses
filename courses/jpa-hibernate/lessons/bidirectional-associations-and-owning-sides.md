# Bidirectional Associations and Owning Sides

An order screen needs to list the lines on order `1001`. A warehouse worker who scans line `5001` needs to go the other way and find its order. PostgreSQL already has enough information for both screens: the `order_id` column on the line points to the order.

You add `lines` to the Java order and `order` to the Java line. Now both screens can navigate the relationship. But during a transfer, you add line `5001` to order `1002` and remove it from order `1001` in Java. The next request still finds the line on order `1001`.

The mistake is treating the two Java references as two ways to write the database relationship. Hibernate can read it in either direction, but the mapping gives one side authority to write it. Changing the other side can make your Java objects tell a different story from the database.

Give the transfer one method that updates both Java references and writes through the authoritative side. Then test the transfer by discarding the current objects and reading the relationship back from PostgreSQL. The order screen and the warehouse scan now agree, including on the request that performs the transfer.

**A bidirectional association exposes one database relationship through Java references in both directions, and its owning side is the mapped attribute whose value determines writes to that relationship.**

## One Foreign Key, Two Java Views

A foreign key is a database constraint that requires a reference to match a row in another table. Here, the `order_line.order_id` column stores the reference, and the constraint requires it to match a `purchase_order.id`. The database does not store a second list of line IDs on `purchase_order`. It finds an order’s lines by looking for rows with the matching `order_id`.

```sql
CREATE TABLE purchase_order (
    id bigint PRIMARY KEY
);

CREATE TABLE order_line (
    id bigint PRIMARY KEY,
    order_id bigint NOT NULL REFERENCES purchase_order (id)
);

CREATE INDEX order_line_order_id_idx ON order_line (order_id);
```

In Java, `OrderLine.order` is a single reference and `PurchaseOrder.lines` is a collection. `@ManyToOne` says that many lines can refer to the same order. `@JoinColumn(name = "order_id")` identifies the column that stores that reference. Together, these annotations put ownership on `OrderLine.order` in this mapping.

On `PurchaseOrder.lines`, `@OneToMany(mappedBy = "order")` says to use the mapping already declared by the line’s `order` attribute. This is the *inverse side*: it describes the same relationship from the other direction without supplying a second mapping for the foreign key. `mappedBy` names a Java attribute, not a SQL column. If you rename `OrderLine.order` to `purchaseOrder`, change `mappedBy` to `"purchaseOrder"` and leave `@JoinColumn(name = "order_id")` alone.

```mermaid
flowchart TD
    A["PurchaseOrder.lines"] -->|mappedBy points to| B["OrderLine.order"]
    B -->|maps to| C["order_line.order_id"]
    C -->|references| D["purchase_order.id"]
```

1. `PurchaseOrder.lines` declares `mappedBy`, which points to `OrderLine.order`. Hibernate uses that mapping to determine which line rows belong in the collection.
2. `OrderLine.order` maps to `order_line.order_id`. Assigning a different order to a managed line changes the value Hibernate must write for that column.
3. `order_line.order_id` references `purchase_order.id`. PostgreSQL checks that the referenced order exists, regardless of what either Java object currently contains.

Ownership is about which mapping writes the link, not which entity matters more to the business. The order can decide whether a transfer is legal while the line still owns the foreign key. Nor is ownership a restriction on where you put the Java method: an `order.addLine(...)` method can work, provided it also assigns the new order to the line.

Before making the association bidirectional, ask whether the second direction needs to be an object collection at all. If the order screen always requests 25 lines at a time and never manipulates membership through an order object, a query for lines by order ID may be enough. Keeping only `OrderLine.order` removes an in-memory invariant: there is no parent collection for your write methods to keep in sync.

**Key points**
- `OrderLine.order` owns the association because it maps `order_line.order_id`.
- `mappedBy = "order"` names the owning Java attribute, not the column.
- Add a reverse collection when the domain needs it, not merely because SQL can query in both directions.

## Make Both Sides Agree

Use one operation to move a line. It must know the previous order, the new order, and the line being moved. Keeping the operation on `OrderLine` lets it obtain the previous order from the owning attribute instead of trusting the caller to pass the right one.

The examples use application-assigned IDs, so `1001`, `1002`, and `5001` refer to the same records in the Java, SQL, and tests. Put the entities in separate files named after their public classes. A *persistence context* is the set of entity instances Hibernate tracks as a unit. A *managed* entity is one currently tracked by that context. The transfer operation below expects the line and both orders to be managed in the same context when used to change existing rows.

```java
package com.example.relationships;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {

    @Id
    private Long id;

    @OneToMany(mappedBy = "order")
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {
    }

    public PurchaseOrder(long id) {
        this.id = id;
    }

    public Long getId() {
        return id;
    }

    public List<OrderLine> getLines() {
        return Collections.unmodifiableList(lines);
    }

    void addLineReference(OrderLine line) {
        lines.add(line);
    }

    void removeLineReference(OrderLine line) {
        lines.remove(line);
    }
}
```

The getter returns a read-only view so callers cannot accidentally write `order.getLines().add(line)` and change just the inverse side. Hibernate can still manage the field directly: placing `@Id` on a field selects field access for this entity, so Hibernate does not need to make updates through the getter. The two reference helpers are package-private; keep application services outside the entity package so their normal entry point is `moveTo`.

```java
package com.example.relationships;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;
import java.util.Objects;

@Entity
@Table(name = "order_line")
public class OrderLine {

    @Id
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "order_id", nullable = false)
    private PurchaseOrder order;

    protected OrderLine() {
    }

    public OrderLine(long id, PurchaseOrder initialOrder) {
        this.id = id;
        moveTo(initialOrder);
    }

    public Long getId() {
        return id;
    }

    public PurchaseOrder getOrder() {
        return order;
    }

    public void moveTo(PurchaseOrder destination) {
        Objects.requireNonNull(destination, "destination");
        PurchaseOrder previous = order;
        if (previous != null && previous.getId().equals(destination.getId())) {
            return;
        }

        if (previous != null) {
            previous.removeLineReference(this);
        }
        order = destination; // This assignment changes the owning side.
        destination.addLineReference(this);
    }
}
```

```mermaid
flowchart TD
    A["moveTo"] --> B{"Same order ID?"}
    B -->|Yes| C["Return unchanged"]
    B -->|No| D{"Previous order exists?"}
    D -->|Yes| E["Remove previous line reference"]
    D -->|No| F["Assign OrderLine.order"]
    E --> F
    F --> G["Add destination line reference"]
```

1. `moveTo` requires a non-null destination, then checks `Same order ID?`. Comparing identifiers lets an order reference and a Hibernate stand-in for that same order count as the same destination.
2. If `Same order ID?` is yes, `Return unchanged` makes a repeated request a no-op. It does not append a duplicate.
3. If the ID differs or there is no previous order, `Previous order exists?` decides whether there is an old collection to update.
4. If there is a previous order, `Remove previous line reference` removes the line from that order’s Java collection. A new line skips this step because it has no previous order.
5. Both paths reach `Assign OrderLine.order`. This is the step that gives Hibernate a different foreign key value to write for an existing line.
6. `Add destination line reference` updates the new order’s Java collection so navigation agrees in both directions before the transaction commits.

The method does not permit a line with no order. That decision agrees with `optional = false`, `nullable = false`, and the database’s `NOT NULL` constraint. It also does not delete a line when it leaves a collection: a transfer preserves line `5001` and changes which order it references. No cascade is configured. A cascade propagates an entity operation such as `persist` to a related entity; it is not needed to change a reference between existing managed entities.

The wrong way is to edit the two collections and leave the line untouched. The following example sits in the entity package to illustrate how bypassing `moveTo` produces the bug; it is not another public write API.

```java
package com.example.relationships;

final class InverseOnlyTransfer {

    void move(OrderLine line, PurchaseOrder destination) {
        line.getOrder().removeLineReference(line);
        destination.addLineReference(line); // OrderLine.order still points to the old order.
    }
}
```

The right way is to load the line and destination inside one database transaction, a unit of work that commits or rolls back as a whole. The Spring service below is in a different package and uses only the domain operation. Its callers invoke it through the Spring-managed service. No repository `save` call is needed for an existing managed line.

```java
package com.example.relationships.application;

import com.example.relationships.OrderLine;
import com.example.relationships.PurchaseOrder;
import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class LineTransferService {

    private final EntityManager entityManager;

    public LineTransferService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void transfer(long lineId, long destinationOrderId) {
        OrderLine line = entityManager.find(OrderLine.class, lineId);
        if (line == null) {
            throw new EntityNotFoundException("Order line " + lineId);
        }

        PurchaseOrder destination =
                entityManager.find(PurchaseOrder.class, destinationOrderId);
        if (destination == null) {
            throw new EntityNotFoundException("Purchase order " + destinationOrderId);
        }

        line.moveTo(destination);
    }
}
```

**Key points**
- Give callers one operation that updates the owner and both affected collections.
- Do not expose a mutable inverse collection as a write API.
- A transfer changes the foreign key without deleting or recreating the line.
- Hibernate tracks changes to managed entities; calling `save` is not what gives the association an owner.

## Under the Hood

At startup, Hibernate builds the mapping it will reuse for every transaction. It maps `OrderLine` and `PurchaseOrder` as entities and `PurchaseOrder.lines` as a collection. An `EntityPersister` describes how Hibernate loads and writes an entity; a `CollectionPersister` describes how it handles a mapped collection. The collection mapping resolves `mappedBy = "order"` to the line attribute. From that resolved mapping, Hibernate knows which column to read to find members and that this collection is inverse. A misspelled `mappedBy` fails at startup rather than becoming a query for a column named after the typo.

At run time, the application uses an `EntityManager`, the Jakarta Persistence interface for loading and managing entities. Hibernate implements that contract through its session. A call to `find` first checks the persistence context for the entity’s identity, which consists of its mapped type and identifier. Loading the same line twice in that context does not give you two independent managed line objects. For each managed entity Hibernate keeps an `EntityEntry`, which can hold the loaded state used to compare values later.

For a loaded `List` with this mapping, Hibernate uses a `PersistentBag`, a collection wrapper that can track changes and load its members when needed. The list has no stored position because the mapping does not declare an order column. The wrapper records collection state separately from the line’s entity state. That separation matters: Hibernate can know that a collection changed without treating that change as permission to rewrite `order_id`.

*Flushing* means synchronizing pending changes from the persistence context to the database. It is not the same as committing: a transaction can flush and still roll back. In the usual synchronous Spring transaction used here, the service, Hibernate, and the JDBC calls run on the caller’s thread. JDBC is Java’s database access API. There is no background worker watching for Java field assignments.

```mermaid
sequenceDiagram
    participant Tx as Transaction infrastructure
    participant Service as Transfer service
    participant Model as Java model
    participant Session as Hibernate session
    participant Queue as Action queue
    participant JDBC as JDBC connection
    participant DB as PostgreSQL
    Tx->>Service: Invoke transfer inside the transaction
    Service->>Session: Find line and destination via EntityManager
    opt Database reads needed
        Session->>JDBC: Execute entity selects
        JDBC->>DB: Read entity rows
        DB-->>JDBC: Return rows
        JDBC-->>Session: Return results
    end
    Session-->>Service: Return managed entities
    Service->>Model: Call moveTo
    opt Collection initialization needed
        Model->>Session: Request members via the collection wrapper
        Session->>JDBC: Execute collection select
        JDBC->>DB: Read line rows
        DB-->>JDBC: Return rows
        JDBC-->>Session: Return results
        Session-->>Model: Initialize collection wrapper
    end
    Model-->>Service: Return from moveTo
    Service-->>Tx: Return from transfer
    Note over Tx,Session: Commit path at the owning transaction boundary
    Tx->>Session: Commit, including the pre-commit flush
    Session->>Queue: Enqueue and execute the line update action
    Queue->>JDBC: Execute the queued action through Hibernate's JDBC layer
    JDBC->>DB: UPDATE order_line
    Session->>JDBC: Commit after the flush succeeds
    JDBC->>DB: Commit the database transaction
```

1. The transfer service calls `EntityManager.find` for the line and destination. The Hibernate session returns managed entities and reads rows through JDBC when needed.
2. The transfer service calls `moveTo`. If a collection operation needs to initialize a lazy collection, Hibernate reads its rows through JDBC and populates the wrapper. The method updates the owning reference and both collections.
3. At the transaction boundary that owns the commit, Hibernate flushes pending changes before committing. Dirty checking detects the changed owning reference and queues a line update.
4. The action queue runs the update action. Hibernate executes the SQL through JDBC, and PostgreSQL checks the foreign key; it does not interpret the Java collections.
5. After the flush succeeds, the database transaction commits through JDBC. Until then, the update can still be rolled back.

The flush path explains why the inverse-only transfer fails. Hibernate’s `DefaultFlushEventListener` handles a full flush. During the process, `DefaultFlushEntityEventListener` handles the check for whether an entity needs an update. The example uses ordinary entity classes without requiring bytecode enhancement, so the important comparison is the line’s current owning reference against its loaded state. If it changed from order `1001` to order `1002`, Hibernate schedules an `EntityUpdateAction` in the session’s `ActionQueue`. Executing that action binds the destination identifier as the new foreign key.

Hibernate also processes the collection state during the flush. But the inverse collection does not supply foreign key writes. If application code only called `InverseOnlyTransfer.move`, the collection wrappers may have recorded changes, yet the `order` attribute of `OrderLine` still refers to `1001`. There is no change to that attribute to schedule as a line update. Hibernate does not inspect both collections and decide which one should win.

For the successful transfer, the relevant statement is equivalent to the following. The placeholders are JDBC bind parameters, not standalone SQL values.

```sql
UPDATE order_line
SET order_id = ?
WHERE id = ?;
```

For this example, Hibernate binds `1002` as `order_id` and `5001` as `id`. The inverse collections require no second relationship update. If you explicitly call `flush`, or run a query that triggers a flush, you can see the update before the service method returns. The call to `moveTo` itself does not send this `UPDATE`, even though accessing a collection within it can send a `SELECT`.

### See It Yourself

Enable these loggers in a local `application.yml`. The first shows SQL and the second shows the values Hibernate binds. Do not enable parameter tracing on production traffic without reviewing what those parameters can expose.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Run the two write patterns in separate transactions against the same initial data. Set a breakpoint on the owning assignment in `moveTo`, and another in `org.hibernate.event.internal.DefaultFlushEntityEventListener.onFlushEntity`. For the correct path, watch `OrderLine.order` change before the flush and look for an `UPDATE` binding `1002` and `5001`. For the inverse-only path, the line can still be visited during flush, but there should be no update of its foreign key. A breakpoint hit is not proof that Hibernate issued SQL.

**Key points**
- Startup resolves which attribute writes the foreign key; flush uses that mapping rather than inferring intent.
- A managed entity and its collection wrapper track different kinds of changes.
- The flush issues SQL; commit makes a successful transaction’s change durable.
- Compare bind values as well as SQL text when diagnosing a transfer.

## Verify It Against the Database

A test that only checks `destination.getLines().contains(line)` proves that you changed a Java collection. It does not prove that another request will read the same association. A test that calls `find` again without clearing the persistence context can have the same flaw: Hibernate may hand back the very object the test just modified.

Test both properties separately. Check the object graph first, then flush and clear. `EntityManager.clear()` detaches the tracked instances, meaning the context stops managing them. The next read cannot reuse those instances. Use PostgreSQL for this test so the observed foreign key behavior comes from the same database engine as the application. `@DataJpaTest` loads the persistence slice and runs each test in a transaction that rolls back afterward. In this example, `flush` makes the writes visible to the test transaction without requiring a commit.

```mermaid
flowchart TD
    A["Move line 5001"] --> B["Check Java references"]
    B --> C["Flush pending writes"]
    C --> D["Clear persistence context"]
    D --> E["Read line 5001 again"]
    E --> F["Check order 1002"]
```

1. `Move line 5001` exercises the same `moveTo` operation the service calls.
2. `Check Java references` verifies that the line points to the destination and that the old and new order collections agree with it.
3. `Flush pending writes` forces Hibernate to synchronize the pending changes while the test transaction is still open.
4. `Clear persistence context` prevents Hibernate from returning the original managed objects as evidence that the transfer worked.
5. `Read line 5001 again` reconstructs the line’s association from persisted state rather than from the Java objects changed by the test.
6. `Check order 1002` verifies the destination identifier. The test also reads both order collections again to verify navigation in the other direction.

The test uses the Boot JPA test starter, the PostgreSQL JDBC driver, and Testcontainers’ PostgreSQL and JUnit Jupiter modules. It expects a Docker runtime and a Spring Boot application configuration that discovers the entities. For this test class only, Hibernate creates and drops the tables. In a project that manages its schema with versioned migrations, run those migrations in the container and validate the mapping against them instead.

```java
package com.example.relationships;

import jakarta.persistence.EntityManager;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

@DataJpaTest(properties = {
        "spring.test.database.replace=none",
        "spring.jpa.hibernate.ddl-auto=create-drop"
})
@Testcontainers
class LineTransferTest {

    @Container
    static final PostgreSQLContainer postgres = new PostgreSQLContainer("postgres:19");

    private final EntityManager entityManager;

    @Autowired
    LineTransferTest(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", postgres::getJdbcUrl);
        registry.add("spring.datasource.username", postgres::getUsername);
        registry.add("spring.datasource.password", postgres::getPassword);
    }

    @BeforeEach
    void insertOrders() {
        PurchaseOrder previous = new PurchaseOrder(1001L);
        PurchaseOrder destination = new PurchaseOrder(1002L);
        entityManager.persist(previous);
        entityManager.persist(destination);
        entityManager.persist(new OrderLine(5001L, previous));
        entityManager.flush();
        entityManager.clear();
    }

    @Test
    void movingThroughTheOwnerSurvivesReload() {
        OrderLine line = entityManager.find(OrderLine.class, 5001L);
        PurchaseOrder previous = line.getOrder();
        PurchaseOrder destination = entityManager.find(PurchaseOrder.class, 1002L);

        line.moveTo(destination);

        assertFalse(containsLine(previous, 5001L));
        assertTrue(containsLine(destination, 5001L));
        assertEquals(Long.valueOf(1002L), line.getOrder().getId());

        entityManager.flush(); // Force the association write before discarding the objects.
        entityManager.clear();

        OrderLine reloaded = entityManager.find(OrderLine.class, 5001L);
        assertEquals(Long.valueOf(1002L), reloaded.getOrder().getId());
        assertFalse(containsLine(entityManager.find(PurchaseOrder.class, 1001L), 5001L));
        assertTrue(containsLine(entityManager.find(PurchaseOrder.class, 1002L), 5001L));
    }

    @Test
    void editingOnlyTheInverseCollectionsDoesNotMoveTheForeignKey() {
        OrderLine line = entityManager.find(OrderLine.class, 5001L);
        PurchaseOrder destination = entityManager.find(PurchaseOrder.class, 1002L);

        new InverseOnlyTransfer().move(line, destination);
        assertTrue(containsLine(destination, 5001L)); // This alone would pass.

        entityManager.flush();
        entityManager.clear();

        OrderLine reloaded = entityManager.find(OrderLine.class, 5001L);
        assertEquals(Long.valueOf(1001L), reloaded.getOrder().getId());
        assertFalse(containsLine(entityManager.find(PurchaseOrder.class, 1002L), 5001L));
    }

    private static boolean containsLine(PurchaseOrder order, long lineId) {
        return order.getLines().stream()
                .anyMatch(line -> line.getId().equals(lineId));
    }
}
```

There is a cost to keeping both collections correct. Removing a line from an unloaded source collection can require reading all its members. The destination collection can also involve collection work. A one-row update can therefore be preceded by a much larger read. Moving one line between small orders is a good fit for the helper. Moving thousands of lines across many orders may instead become a workload dominated by loading and tracking collections.

PostgreSQL does not automatically index the referencing side of a foreign key. The index from the first section gives the planner an alternative to scanning the entire line table when it looks up an order’s lines. It does not limit the number of rows Hibernate loads. If an order holds 80,000 lines, an index can help find those rows, but loading the collection still requires transferring and representing those members. Inspect the database plan separately from the number of objects the application materializes.

```sql
EXPLAIN
SELECT id, order_id
FROM order_line
WHERE order_id = 1001;
```

A separate risk is two requests transferring the same line at once. The example has no version column or explicit locking policy. Updating both Java collections in each request cannot coordinate the two transactions. If a second transfer based on stale state must fail rather than overwrite the first, put an optimistic version on `OrderLine`, the row that receives the update. Optimistic versioning detects a conflicting write by checking that the row still has the version the writer originally read.

**Key points**
- Flush and clear before asserting that a relationship change survived a database round trip.
- Measure collection reads as well as writes; a one-row update can load many rows first.
- Index the referencing column when reverse lookups warrant it, but bound how much data you load.
- Synchronizing Java references does not prevent concurrent transactions from overwriting each other.

## What Bidirectional Associations Are NOT

```mermaid
flowchart TD
    A["Association mapping"] --> B["Ownership"]
    A --> C["Cascade"]
    A --> D["Fetching"]
    A --> E["API shape"]
```

1. `Association mapping` describes a relationship between entities. The four branches are separate decisions, not steps that Hibernate performs in order.
2. `Ownership` decides which attribute supplies changes to the database relationship. Here that attribute is `OrderLine.order`.
3. `Cascade` decides whether an operation on one entity propagates to another. Propagating an operation does not change which attribute owns a foreign key.
4. `Fetching` decides when related objects are loaded. Loading a relationship sooner or later does not change how Hibernate writes it.
5. `API shape` decides what information an HTTP response contains. Two directions in the Java model do not require two directions in a response.

### Not a Cascade Rule

Adding `cascade = CascadeType.PERSIST` to a parent’s collection would let persisting an order propagate to its new lines. It would not fill in a missing `OrderLine.order` reference. A cascaded persist can still fail if the line has no order, because the foreign key column is non-null. The fixture explicitly persists both orders and the line so the test isolates ownership rather than operation propagation.

### Not a Fetch Plan

Making `PurchaseOrder.lines` eager asks the provider to load it sooner. It does not make inverse edits persist. Conversely, a lazy association defers loading when the provider can do so; it is not a promise that the association is free to touch. `removeLineReference` needs to find a member, so changing an order can involve reading the source collection even if the caller never asked to display it.

### Not an API Contract

A serializer that walks getters can follow an order to its lines, then a line back to its order. That cycle is a property of the object graph, not a request from JPA to serialize both sides. It can lead to recursive traversal or extra queries. Use a response type that represents the direction the endpoint needs. For a warehouse endpoint that needs only the two IDs, no collection belongs in the response.

```java
package com.example.relationships.application;

import com.example.relationships.OrderLine;

public record LineResponse(long lineId, long orderId) {

    public static LineResponse from(OrderLine line) {
        return new LineResponse(line.getId(), line.getOrder().getId());
    }
}
```

**Key points**
- Cascades propagate operations; they do not assign the owning reference.
- Fetch settings affect reads, not ownership.
- Expose a purpose-built response type rather than serializing a bidirectional entity graph.

## Putting It All Together

Start with the write the database must make: line `5001` moves from order `1001` to `1002`. That gives you the table, the foreign key, and the owning attribute. Add the inverse collection only if callers need an order object to navigate to its lines. If you add it, make the transfer method responsible for both directions rather than asking every caller to remember the update rules.

```mermaid
flowchart TD
    A["Locate the write"] --> B["Map the owning attribute"]
    B --> C{"Need reverse object navigation?"}
    C -->|No| D["Query lines by order ID"]
    C -->|Yes| E["Add mappedBy and one write method"]
    D --> F["Test the database result"]
    E --> F
```

1. `Locate the write` identifies `order_line.order_id` as the value that must change for this transfer.
2. `Map the owning attribute` maps `OrderLine.order` to that column so Hibernate has one source for the new value.
3. `Need reverse object navigation?` asks whether business code actually needs to traverse from a `PurchaseOrder` object to its lines.
4. If not, `Query lines by order ID` uses the database relationship without keeping an inverse collection in Java.
5. If it does, `Add mappedBy and one write method` makes reverse navigation available and keeps it consistent with the owning reference.
6. Both choices lead to `Test the database result`. Check the persisted foreign key after flush and clear so the test will fail if the write happened only in memory.

For small orders that business code already treats as a group, `moveTo` is a good trade: it gives correct navigation immediately and one relationship update at flush. For a bulk transfer where nobody needs those collections, avoid building thousands of object graphs just to keep them synchronized. A separate path can update rows directly, but direct writes bypass the managed objects. Run that path with a persistence context that does not retain stale line instances, and handle validation and concurrent writers explicitly.

When a transfer appears to succeed and then disappears, check the line before you check the collections. If `line.getOrder().getId()` still returns `1001`, the problem is in the write method. If it returns `1002` but a fresh read returns `1001`, look for the flush and the bound foreign key value, then check whether the transaction committed. These checks distinguish an inconsistent object graph, a missing SQL write, and a rolled-back transaction.

**Key points**
- Locate the foreign key before deciding which Java attribute owns the association.
- Keep both sides consistent only when you need both sides in the object model.
- Prove database behavior with a fresh read and investigate the owner, flush, and commit in that order.
