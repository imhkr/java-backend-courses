# Cascades and Orphan Removal

An order in your shop has line items. You write `order.addItem("SKU-91", 2, price)` and call `entityManager.persist(order)`. Suppose `Order.items` has no `PERSIST` cascade and you never explicitly persist the new item. The item stays transient, and Hibernate can reject the unsaved reference at flush. An order INSERT issued before that failure does not mean the transaction committed.

Explicitly persisting each new item is one fix. Declaring `PERSIST` on `Order.items` makes that rule part of the mapping instead of requiring every caller to remember it.

Then there is the opposite direction. You take a line out of the collection, flush, and the row is still in `order_items`. `List.remove` does not itself issue SQL. What Hibernate does at flush depends on the mapping: removing an item only from this inverse collection, without orphan removal, does not delete its row or change its foreign key. Rows accumulate, a revenue report double counts, and someone writes a cleanup script with a `WHERE id NOT IN`.

Both problems have the same cause: you declared a relationship in the mapping, then hoped the runtime would guess what should follow it. It does not guess.

**A cascade propagates a specified persistence operation across a mapped association. Orphan removal also lets the provider delete a managed child at flush when it has been disassociated from its parent.**

## The Problem: One Operation, a Whole Graph

Entity operations such as `persist(o)`, `merge(o)`, `remove(o)`, `refresh(o)`, and `detach(o)` each have an entity as their target. The persistence context tracks managed instances; Hibernate's action queue coordinates pending writes. Merely declaring an association does not make these operations propagate.

`jakarta.persistence.CascadeType` specifies which operations propagate along a particular association. Propagation continues along subsequent associations only where their mappings also cascade that operation.

| CascadeType | Propagates when you call | Typical declaration |
|---|---|---|
| `PERSIST` | `persist`, including Spring Data `save` when it delegates to `persist`; also applies during flush to new children reached from managed entities | Parent owns new children |
| `MERGE` | `merge`, including Spring Data `save` when it delegates to `merge` | Copying state from a detached graph |
| `REMOVE` | `remove` of the parent | Parent is a composition root |
| `REFRESH` | `refresh` of the parent | Reload associated entities too |
| `DETACH` | `detach` of the parent; `clear()` detaches all managed entities regardless of cascades | Detach an associated graph |
| `ALL` | All five cascade types | Composition, with care |

Three facts about that table cause most of the support tickets. First, `cascade` defaults to empty: entity operations do not propagate by default. That does not prevent dirty checking of managed children or deletion through a separately configured orphan-removal rule. Second, cascade is directional and follows the mapping as written, so a `@ManyToOne` on the child side does not cascade to the parent unless you write `cascade` there, and you almost never should. Third, `CascadeType.REMOVE` is a data-deletion instruction, not a memory instruction; putting it on an association you did not design as a composition is how shared rows disappear.

`orphanRemoval = true` is not a cascade type. It is a separate attribute that only means something on `@OneToMany` and `@OneToOne`. Unlike `CascadeType.REMOVE` alone, orphan removal also deletes a managed child disassociated from a managed parent at flush. With orphan removal enabled, removing the managed parent also removes the associated children without an explicit `CascadeType.REMOVE`.

```mermaid
classDiagram
    class Order {
        Long id
        Customer customer
        List~OrderItem~ items
    }
    class OrderItem {
        Long id
        Order order
        String sku
        int quantity
    }
    class Customer {
        Long id
        String name
    }
    Order "1" --> "0..*" OrderItem : inverse items, cascade ALL plus orphanRemoval
    OrderItem --> Order : owning order reference, no cascade
    Order "0..*" --> "1" Customer : illustrative shared reference, no cascade
```

1. `Order` is the aggregate root. Its `items` association carries `cascade = CascadeType.ALL` and `orphanRemoval = true`, because a line item has no meaning without its order; the two live and die together.
2. `OrderItem` is the child. It holds the `order_id` foreign key, because the collection is mapped with `mappedBy` and so its owner is the child side.
3. The shared `Order.customer` entity association illustrates a mapping with no cascade. The runnable example below uses a `String customer` instead and has no `Customer` entity association.
4. The configured cascade runs from `Order.items` to its items. No entity operation cascades through `OrderItem.order` or the illustrative `Order.customer` association.

**Key points**
- `EntityManager` methods act on one instance; cascade is the mapping declaration that extends them along associations.
- The default cascade is none, and cascade follows the direction you mapped, not the direction you meant.
- `orphanRemoval` is an attribute for `@OneToMany` and `@OneToOne`, not a `CascadeType` value.
- Cascades belong on composition; associations to shared reference data stay without them.

## Declaring It in the Mapping

Configuration first, because you will want to read the SQL these rules produce:

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: validate
    show-sql: false
    properties:
      hibernate:
        format_sql: true
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

The parent owns new children, so it cascades. The collection is mapped `mappedBy`, which makes `OrderItem.order` the owning side and puts `order_id` in the child table.

```java
package com.example.relationships;

import jakarta.persistence.CascadeType;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false)
    private String customer;

    @OneToMany(mappedBy = "order", cascade = CascadeType.ALL, orphanRemoval = true)
    private List<OrderItem> items = new ArrayList<>();

    protected Order() {
    }

    public Order(String customer) {
        this.customer = customer;
    }

    public void addItem(String sku, int quantity, BigDecimal price) {
        OrderItem item = new OrderItem(this, sku, quantity, price);
        this.items.add(item);
    }

    public void removeItem(OrderItem item) {
        if (this.items.remove(item)) {
            item.clearOrder();
        }
    }

    public Long getId() {
        return id;
    }

    public String getCustomer() {
        return customer;
    }

    public List<OrderItem> getItems() {
        return java.util.Collections.unmodifiableList(items);
    }
}
```

`addItem` is not decoration. The child's `order` field must be set, because that field is the owning side and therefore the one that produces the `order_id` column value. Adding a child only to the inverse list does not set `order_id`. If the child is persisted with `order` unset, Hibernate can reject the null reference before issuing SQL; the database's `NOT NULL` constraint also rejects any such INSERT that reaches it.

```java
package com.example.relationships;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

import java.math.BigDecimal;

@Entity
@Table(name = "order_items")
public class OrderItem {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY, optional = false)
    @JoinColumn(name = "order_id", nullable = false)
    private Order order;

    @Column(nullable = false)
    private String sku;

    @Column(nullable = false)
    private int quantity;

    @Column(nullable = false, precision = 12, scale = 2)
    private BigDecimal price;

    protected OrderItem() {
    }

    OrderItem(Order order, String sku, int quantity, BigDecimal price) {
        this.order = order;
        this.sku = sku;
        this.quantity = quantity;
        this.price = price;
    }

    public Long getId() {
        return id;
    }

    void clearOrder() {
        this.order = null;
    }

    public String getSku() {
        return sku;
    }

    public int getQuantity() {
        return quantity;
    }
}
```

Note the absence of `cascade` on `@ManyToOne`. Deleting one line item must not delete its order and, through the order's `CascadeType.ALL`, the other nine items.

```java
package com.example.relationships;

import org.springframework.data.jpa.repository.JpaRepository;

public interface OrderRepository extends JpaRepository<Order, Long> {
}
```

One `save` persists the new order and its items in this mapping. If `dropItem` finds the requested item, Hibernate deletes its row during flush; if it finds no match, there is no item delete.

```java
package com.example.relationships;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;

@Service
public class OrderService {

    private final OrderRepository orders;

    public OrderService(OrderRepository orders) {
        this.orders = orders;
    }

    @Transactional
    public Long placeOrder(String customer, String sku, int quantity, BigDecimal price) {
        Order order = new Order(customer);
        order.addItem(sku, quantity, price);
        order.addItem("SHIPPING", 1, new BigDecimal("4.99"));
        return orders.save(order).getId();
    }

    @Transactional
    public void dropItem(Long orderId, Long itemId) {
        Order order = orders.findById(orderId).orElseThrow();
        order.getItems().stream()
                .filter(item -> itemId.equals(item.getId()))
                .findFirst()
                .ifPresent(order::removeItem);
    }
}
```

`OrderService.dropItem` performs no `delete` call at all. It mutates a managed collection inside a transaction; when the transaction commits, Hibernate compares the collection with the snapshot it took when it loaded it and deletes what disappeared.

```mermaid
flowchart TD
    A["new Order and addItem twice"] --> B["save delegates to persist for the new order"]
    B --> C{"Does items cascade PERSIST?"}
    C -- "no" --> D["Items stay transient unless explicitly persisted"]
    D --> E["Flush can reject the remaining transient references"]
    C -- "yes" --> F["Persist both items through the collection"]
    F --> G["Order INSERT precedes item INSERTs; IDENTITY can execute them during persist"]
```

1. Two calls to `addItem` build the graph and set both child back references.
2. Spring Data detects the new order and calls `EntityManager.persist`.
3. Without `PERSIST` on `items` and without explicit child persists, the children remain transient. A flush can reject the references; a null identifier is not the general test for transient state.
4. With `PERSIST` (included in `ALL`), Hibernate also persists both items.
5. The order INSERT must precede the item INSERTs so the generated key is available for `order_id`. With this `IDENTITY` mapping, the INSERTs can execute during `persist`, not just at flush.

**Key points**
- `@OneToMany(mappedBy = "...", cascade = ALL, orphanRemoval = true)` is the standard mapping for a composition.
- The owning side of a `mappedBy` collection is the child, so always set the child's back reference in a helper method.
- With orphan removal, removing from a managed collection is a delete; no `delete` call is needed.
- Do not put `cascade = REMOVE` on `@ManyToOne` in portable JPA mappings. If deleting the parent is intended, make it explicit.

## Under the Hood

The cascade you write as an annotation is read once, at startup, and becomes metadata. During metadata bootstrap, Hibernate's annotation binders, including `CollectionBinder` for `items`, translate the cascade declaration into cascade metadata for the association property. `orphanRemoval = true` adds delete-orphan behavior and sets the collection mapping's orphan-delete flag. The finished `CollectionPersister` exposes `hasOrphanDelete()`, which returns true for this mapping. At run time nothing inspects annotations; the persister already knows.

`SessionImpl.persist(Object)` fires a `PersistEvent`. `DefaultPersistEventListener` uses persistence-context state and transient-state checks to classify the entity; an instance without an entry can also be detached. For a transient entity, Hibernate's save handling cascades at points before and after adding the insert action. `org.hibernate.engine.internal.Cascade.cascade(...)` follows associations enabled for the action at the relevant point and invokes persist handling for their targets.

For this mapping, Hibernate handles the order's insert before cascading into the `items` collection. Because all three IDs use `IDENTITY`, Hibernate uses identity insert actions and can execute the INSERTs during `persist` in the active transaction. The order INSERT obtains the key that the item INSERTs bind to `order_id`; the dependency is not a promise that all three actions wait in the queue until commit.

```mermaid
sequenceDiagram
    participant Svc as OrderService
    participant Repo as OrderRepository
    participant Em as Hibernate Session
    participant Lst as DefaultPersistEventListener
    participant Cas as Cascade
    participant Aq as ActionQueue
    participant Db as Database
    participant Tx as Spring Transaction Manager
    Svc->>Repo: save new order
    Repo->>Em: persist(order)
    Em->>Lst: dispatch PersistEvent
    Lst->>Aq: add order identity insert action
    Aq->>Db: INSERT order during persist
    Db-->>Aq: generated order ID
    Lst->>Cas: cascade PERSIST into items
    loop Two new items
        Cas->>Em: persist item
        Em->>Lst: dispatch item PersistEvent
        Lst->>Aq: add item identity insert action
        Aq->>Db: INSERT item with order ID
        Db-->>Aq: generated item ID
    end
    Repo-->>Svc: return order with ID
    Note over Svc,Tx: When the enclosing transaction completes
    Tx->>Em: commit JPA transaction
    Em->>Aq: execute pending work at flush
    Em->>Db: commit database transaction
```

1. `OrderService` calls the repository, which delegates to `EntityManager.persist` for this new order.
2. The Hibernate session dispatches a `PersistEvent`. The default listener classifies this newly constructed order as transient.
3. The order's identity insert action executes in the active transaction and obtains the generated order ID.
4. The cascade into `items` invokes persist handling for each new item. Their identity inserts use the order ID.
5. The repository returns the order with its ID. The early INSERTs are still uncommitted.
6. At the enclosing transaction boundary, Spring asks the JPA transaction to commit. Hibernate flushes pending work as part of that process; the identity INSERTs already executed are not repeated.

For this initialized collection, Hibernate's wrapper can identify orphans by comparing previously recorded elements with the current elements. The snapshot representation depends on the collection implementation. During flush-time cascading, `Cascade` uses the collection's orphan-delete metadata and requests removal of the missing children through Hibernate's delete-event machinery. `AbstractFlushingEventListener.prepareCollectionFlushes()` is separate: it prepares collection dirty-checking and bookkeeping, rather than deciding which children are orphans.

The action queue distinguishes orphan collection removals and `OrphanRemovalAction`s, which run before queued entity inserts, from ordinary entity deletes, which run after collection actions. Collection-orphan deletion can go through the normal delete-event path; do not infer an action's phase from the `orphanRemoval` annotation alone. In this mapping, deleting the item removes the row that holds `order_id`, so the parent can remain and no intermediate UPDATE to set `order_id` to `NULL` is needed. Any unrelated foreign keys referencing the item still apply.

```mermaid
sequenceDiagram
    participant Svc as OrderService
    participant Ord as Managed Order
    participant Tx as Spring Transaction Manager
    participant Em as Hibernate Session
    participant Fl as FlushListener
    participant Cas as Cascade
    participant Coll as Hibernate Collection
    participant Del as DeleteEventListener
    participant Aq as ActionQueue
    participant Db as Database
    Svc->>Ord: removeItem and clear back reference
    Tx->>Em: commit JPA transaction
    Em->>Fl: flush
    Fl->>Cas: run flush-time cascades
    Cas->>Coll: identify orphans against stored snapshot
    Coll-->>Cas: one missing item
    Cas->>Em: request deletion of orphan
    Em->>Del: dispatch delete event
    Del->>Aq: queue delete action
    Fl->>Aq: executeActions
    Aq->>Db: DELETE from order_items
```

1. `dropItem` calls the aggregate's removal helper when it finds a match. No explicit persistence delete is called.
2. In this example, transaction completion triggers a flush. The flush listener runs flush-time cascades.
3. For the initialized collection, orphan detection compares the two original items with the one remaining item.
4. The association's orphan-delete metadata makes the missing item a target for Hibernate's delete-event machinery, which schedules its removal.
5. The queue executes one item DELETE. The remaining item's foreign key has not changed.

### See It Yourself

Turn on SQL and parameter logging, place an order, drop an item, and read the statement order:

```properties
logging.level.org.hibernate.SQL=DEBUG
logging.level.org.hibernate.orm.jdbc.bind=TRACE
```

The log for `placeOrder` shows one `insert into orders ...` followed by two `insert into order_items ...` statements. The log for `dropItem` shows a `select` for the order, a `select` for the items, and exactly one `delete from order_items where id=?` with no `update order_items set order_id=null`.

To watch the decision rather than its result, set breakpoints on `DefaultPersistEventListener#onPersist` (the cascade into children is entered from there) and on `org.hibernate.engine.internal.Cascade#cascade`, where you can read the cascade style being applied. For the orphan side, break on `org.hibernate.engine.internal.Cascade#deleteOrphans` during flush and inspect the orphans returned for the initialized collection.

**Key points**
- Cascade configuration is read once at startup into persister metadata; runtime cascade walks objects, not annotations.
- The parent's `IDENTITY` insert supplies the key for child inserts; these inserts can run during `persist`.
- Flush-time cascade logic identifies orphans in initialized collections using their snapshots.
- `ActionQueue` runs ordinary entity deletes after collection actions, but has earlier phases for orphan collection removals and `OrphanRemovalAction`s.

## Production Concerns and Pitfalls

The costliest mistake is putting `REMOVE` on the child side. It looks symmetric; it is not.

```java
package com.example.relationships;

import jakarta.persistence.CascadeType;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

import java.math.BigDecimal;

@Entity
@Table(name = "discount_lines")
public class LoudOrderItem {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(cascade = CascadeType.REMOVE)
    @JoinColumn(name = "order_id", nullable = false)
    private Order order;

    private String sku;

    private BigDecimal price;

    protected LoudOrderItem() {
    }

    public Long getId() {
        return id;
    }
}
```

In Hibernate, removing a `LoudOrderItem` can request removal of its `Order`, which in turn cascades to `Order.items`. If the database permits the deletes, one support operation can delete the whole order. Other `discount_lines` referencing the same order are not in `Order.items` and can block the deletion. Remove the nonportable `REMOVE` cascade from the `@ManyToOne`, then remove only the intended discount line.

Second pitfall: cascaded deletes over large collections. With this mapping and no database-side cascade, removing a parent can initialize an unloaded collection and schedule a DELETE per child. JDBC batching can reduce round trips, but Hibernate still processes each child.

```mermaid
flowchart TD
    A["Parent with 100k children"] --> B["Entity removal with ORM REMOVE and no database cascade"]
    B --> C["Visit children; initialize collection if needed"]
    C --> D["Schedule per-child delete actions"]
    D --> E["One DELETE per child, possibly JDBC-batched"]
    E --> F["Measure memory use, transaction time, and locks"]
    A --> G["Parent DELETE with an installed ON DELETE CASCADE foreign key"]
    G --> H["Database deletes children; direct SQL does not load them in Hibernate"]
```

1. Entity-level removal with an ORM cascade can visit every child and retain the collection and delete actions until flush.
2. Without database-side cascade, this mapping deletes the child rows individually; JDBC batching can group executions. Locks are acquired as database work proceeds, not necessarily at the start of the transaction.
3. For the database path, install `ON DELETE CASCADE` on the foreign key. `@OnDelete(action = OnDeleteAction.CASCADE)` can declare this for generated DDL; with `ddl-auto: validate`, install it through a migration.
4. A direct parent SQL DELETE can let the database delete the children without materializing them in Hibernate. If entity-level deletion still cascades `REMOVE` or uses orphan removal, Hibernate can still visit or load the children even when the database performs their physical deletes.

Third pitfall: orphan removal plus `merge` of a detached graph. With this mapping, merging an initialized but incomplete collection can turn omitted items into orphans. JPA requires merge to ignore unfetched lazy state; a request mapper that constructs an empty or partial list is not supplying unfetched state. Load the managed order inside a transaction and apply only the requested changes.

Fourth: keep both sides consistent. Adding only to the inverse list does not set the foreign key. Setting only the owning reference can supply the correct foreign key when the child is explicitly persisted, but leaves an initialized inverse list stale and does not make the child reachable by a cascade from that list. An item absent from both the snapshot and the current list is not an orphan merely because it is absent. Use add and remove helpers that update both sides.

| Approach | Who deletes | Cost |
|---|---|---|
| `cascade = CascadeType.REMOVE`, no database cascade | Hibernate issues child DELETEs | Can initialize the collection; JDBC batching can reduce round trips |
| Direct parent DELETE with a deployed `ON DELETE CASCADE` foreign key | Database deletes dependent rows | One client DELETE in this example; no ORM child loading |
| ORM removal with `CascadeType.REMOVE` and `@OnDelete(action = OnDeleteAction.CASCADE)` backed by the deployed constraint | Database performs the physical child deletes | Hibernate can still load children for removal bookkeeping |

**Key points**
- `cascade = CascadeType.REMOVE` on `@ManyToOne` is nonportable and can trigger removal of the parent in Hibernate.
- ORM-only removal in this mapping processes each child; batching can reduce round trips.
- A deployed `ON DELETE CASCADE` constraint can replace client-issued child DELETEs. ORM cascades can still load children.
- An initialized, incomplete collection supplied to `merge` can cause orphan deletion. Apply partial updates to a managed aggregate instead.

## What Cascade and Orphan Removal Is NOT

### It Is Not a Foreign Key Constraint

`CascadeType.REMOVE` and `ON DELETE CASCADE` produce a similar outcome by completely different machinery, in different layers. ORM remove cascades are part of entity-level removal, not arbitrary SQL execution. PostgreSQL enforces the deployed foreign key regardless of who sends the DELETE. A migration can install `ON DELETE CASCADE` without `@OnDelete`, and `@OnDelete` does not retrofit an existing constraint when Hibernate runs with `ddl-auto: validate`. A parent DELETE issued outside entity-level removal must rely on the deployed referential action or explicitly handle dependent rows.

### It Is Not a Load Strategy

Cascade says which operations follow an association. It says nothing about when the association is read. A `@OneToMany` with `CascadeType.ALL` is still lazy by default. Persisting a freshly constructed order can walk its in-memory children, while an entity-level remove can initialize a lazy collection to process the removal cascade. Reach for fetch joins, entity graphs and batch fetching for loading; cascades do not replace them.

### It Is Not Applied to Bulk Statements

JPQL and criteria bulk mutations operate on rows rather than invoking entity-level operations on the matched entities. This simple mapping can use one DELETE; other mappings can require multiple SQL operations. The bulk mutation does not cascade entity removal, invoke removal callbacks, or update already-managed instances to reflect its results. Hibernate can still auto-flush pending changes before executing it.

```java
package com.example.relationships;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

@Component
public class OrderSweeper {

    private final EntityManager entityManager;

    public OrderSweeper(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public int deleteOrdersFor(String customer) {
        return entityManager.createQuery("delete from Order o where o.customer = :c")
                .setParameter("c", customer)
                .executeUpdate();
    }
}
```

With `order_items.order_id` not nullable and no database-side cascade, this fails with a foreign key violation the moment a matching order has items, because nothing removes the children.

```mermaid
flowchart LR
    A["Execute bulk JPQL delete"] --> B["Auto-flush pending changes if required"]
    B --> C["Execute SQL DELETE against orders in this mapping"]
    C --> D["No entity removal callbacks or ORM REMOVE cascade for matched rows"]
    C --> E["Managed instances are not synchronized to the bulk result"]
    C --> F{"Database handling of existing dependent rows"}
    F -- "Restrictive foreign key" --> G["DELETE rejected"]
    F -- "ON DELETE CASCADE" --> H["Database deletes dependent rows"]
    F -- "No foreign key or other cleanup" --> I["Dangling child rows can remain"]
```

1. `deleteOrdersFor` executes a bulk JPQL delete. Hibernate may flush pending work first.
2. For this mapping, Hibernate can issue `delete from orders where customer=?` without loading matching `Order` entities.
3. The bulk delete itself does not call entity removal, cascade it, or invoke `@PreRemove` for matching entities. Already-managed instances are not synchronized to the result.
4. With matching item rows, a restrictive foreign key rejects the parent DELETE. `ON DELETE CASCADE` removes the children; without a foreign key or other cleanup, dangling references can remain.
5. Choose entity-level removal if callbacks are required. For a bulk path, use an appropriate database cascade or delete dependent rows first in the same transaction.

**Key points**
- Cascades are a persistence-context feature; foreign keys are a database feature, and neither implies the other.
- Cascades do not decide when associations are loaded.
- Bulk mutations bypass entity-level removal handling for their target rows, not the session itself.
- Make each deletion path explicit. ORM removal bookkeeping and database-side physical deletion can be used together.

## Putting It All Together

The decision is short when you ask one question about the child: can the row exist without this parent?

```mermaid
flowchart TD
    A["Should disassociation delete this privately owned child?"]
    A -- "yes" --> B["Use orphanRemoval on the parent-side OneToMany or OneToOne"]
    B --> C["Add only the cascades the use case needs"]
    A -- "no" --> D["Leave orphanRemoval off"]
    D --> E["Do not cascade REMOVE to a shared or independently managed entity"]
    C --> F["For bidirectional mappings, keep both sides in sync"]
    E --> F
```

1. Decide whether the child is privately owned and should be deleted on disassociation. An independently managed child need not be shared.
2. Put `orphanRemoval = true` on the appropriate parent-side `@OneToMany` or `@OneToOne`, including an inverse `mappedBy` association where applicable. Choose cascades separately: `PERSIST` may be sufficient; `ALL` also opts into `MERGE`, `REFRESH`, and `DETACH`.
3. Do not propagate `REMOVE` to shared entities. Enable other cascades only when the application needs that propagation.
4. For bidirectional associations, keep both sides consistent. In the order example, the parent controls the item's lifecycle, but `OrderItem.order` owns the foreign key.
5. Choose database-side cascade separately according to the foreign key, lifecycle, and deletion paths. A large delete alone does not justify deleting independently managed rows.

In the code example, one `save` persists the order and its items, and one successful `removeItem` call leads to one item DELETE at flush. In the separate customer-association example, removing an order does not cascade removal to its customer. Use `org.hibernate.SQL` at `DEBUG` to verify the observed SQL: cascade metadata determines propagation, while identifier generation, flush timing, action ordering, and database constraints also affect the outcome.

**Key points**
- Use orphan removal for privately owned children that should be deleted on disassociation. Choose other cascades as needed, and do not cascade `REMOVE` to shared data.
- Helpers that maintain both sides prevent null foreign keys and stale collections.
- Bulk statements and database cascades are separate tools with separate costs.
- The SQL log is the fastest way to see which rule actually fired.
