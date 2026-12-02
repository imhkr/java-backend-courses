# Records and Immutable Data

Your order service lets a customer correct their shipping destination. At first, `PurchaseOrder` exposes a mutable destination object. The service changes its city and postal code one at a time. Another caller can keep a reference to that same destination and change it later, without going through the order’s shipping rules.

You try making `PurchaseOrder` a Java record. Now the order’s fields cannot be reassigned, but that fixes the wrong problem. Order `42` needs to remain order `42` when its destination changes. A JPA entity represents that continuing identity, and a record is not a valid portable JPA entity.

Keep `PurchaseOrder` as an entity class. Make `ShippingAddress` a record and map it as an embeddable, a value whose fields are stored with its owner. A correction now replaces the whole address through one method. The order keeps its identity, and anyone holding the previous address still sees the previous values.

The order list has a different need: it displays an order number and destination, but it never changes an order. Return a record containing just those values. That record is a projection: a query result shaped for the caller rather than an entity tracked for writes.

**An immutable value is an object whose observable state cannot change after construction; in JPA, a record can represent that value inside an entity or carry it out of a query.**

## Decide What Can Change

Start with a question about identity: if the shipping destination changes, is it still the same thing? For an order, yes. Its identifier remains `42`, and the database should update that order. For the old destination, no. `Cambridge, 02139` and `Somerville, 02143` are different values. There is no separate shipping-address identity to preserve in this model.

A Java record declares its data as *components*, the named values in the record header. Java provides a private final field and a public accessor for each component, and it provides a constructor whose parameters correspond to those components. That constructor is called the *canonical constructor*. The generated `equals` and `hashCode` use the component values. Two `ShippingAddress` records with the same city and postal code therefore compare equal, even if you created them separately.

Final fields give you only *shallow immutability*: a component cannot be reassigned, but an object it refers to may still change. `String` is immutable, so two `String` components are enough for a genuinely immutable `ShippingAddress`. A record containing a mutable list does not make the list immutable.

The three roles in this lesson have different mapping rules:

```mermaid
flowchart TD
    Q["What does this object represent?"]
    Q -->|"Identity across changes"| E["PurchaseOrder entity"]
    Q -->|"Value stored with the order"| V["ShippingAddress embeddable"]
    Q -->|"Values selected for a screen"| P["OrderSummary projection"]
```

1. **What does this object represent?** Decide what the caller needs to preserve: identity, an owned value, or a query result.
2. **PurchaseOrder entity** preserves the order’s identity across changes. JPA tracks a loaded order while it is managed.
3. **ShippingAddress embeddable** represents the current destination. It has no identifier or table of its own in this mapping; its columns are part of the order row.
4. **OrderSummary projection** carries selected values to the screen. It is not managed, and JPA does not write it back.

An entity can expose fewer ways to change than its database row has columns. In this example, callers can read the address and request a destination change, but they cannot set the identifier or edit one address component at a time. That is the useful boundary: let the order control changes without making every object in the model mutable.

**Key points**
- Use an entity for identity that survives a change.
- Use an embeddable record for a value stored with its owner.
- Use a projection record when a caller needs data but not a managed entity.

## Map the Value and Replace It

Put the address rules in the record’s *compact constructor*, a form of the canonical constructor that does not repeat the component parameter list. Java assigns the fields from the final parameter values after the constructor body runs. That lets you strip whitespace and reject blank input in one place. Keep the postal code as a `String`: converting `02139` to a number would lose the leading zero.

```java
package com.example.orders;

import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Embeddable;

@Embeddable
public record ShippingAddress(
        @Column(name = "shipping_city", nullable = false) String city,
        @Column(name = "shipping_postal_code", nullable = false) String postalCode) {

    public ShippingAddress {
        city = requireText(city, "city");
        postalCode = requireText(postalCode, "postalCode");
    }

    private static String requireText(String value, String name) {
        String normalized = Objects.requireNonNull(value, name).strip();
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException(name + " must not be blank");
        }
        return normalized;
    }
}
```

`@Embeddable` tells JPA that `ShippingAddress` describes a value it can map inside an owner. `@Embedded` marks the field where that value is used. The entity uses *field access*: placing `@Id` on the `id` field tells JPA to use the fields for its persistent state, so Hibernate does not need public setters. The protected no-argument constructor is for JPA; application code uses the constructor that requires a destination.

```java
package com.example.orders;

import java.util.Objects;

import jakarta.persistence.Embedded;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {

    @Id
    private Long id;

    @Embedded
    private ShippingAddress shippingAddress;

    protected PurchaseOrder() {
    }

    public PurchaseOrder(long id, ShippingAddress shippingAddress) {
        this.id = id;
        changeShippingAddress(shippingAddress);
    }

    public Long id() {
        return id;
    }

    public ShippingAddress shippingAddress() {
        return shippingAddress;
    }

    public void changeShippingAddress(ShippingAddress replacement) {
        this.shippingAddress = Objects.requireNonNull(replacement, "replacement");
    }
}
```

The application assigns the identifier here so the example can focus on the address. The entity is not final, and its address field is not final: the entity must be able to point to a new value. The record’s own component fields remain final. Returning `shippingAddress()` directly is safe because neither component can be changed through the returned reference.

Run a destination change in a *transaction*, a unit of database work that commits or rolls back as a whole. A *managed entity* is an entity instance associated with the persistence context, the set of tracked objects used by the `EntityManager`. The service loads a managed order and replaces its address. It does not need a `save` call after the replacement.

```java
package com.example.orders;

import java.util.NoSuchElementException;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ShippingService {

    private final EntityManager entityManager;

    public ShippingService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void changeDestination(long orderId, String city, String postalCode) {
        ShippingAddress replacement = new ShippingAddress(city, postalCode);
        PurchaseOrder order = entityManager.find(PurchaseOrder.class, orderId);
        if (order == null) {
            throw new NoSuchElementException("Order " + orderId + " does not exist");
        }
        order.changeShippingAddress(replacement); // Replace the value on the managed owner.
    }
}
```

```mermaid
flowchart LR
    A["Construct Somerville address"]
    B["Load order 42 with Cambridge address"]
    C["Replace address: order 42 points to Somerville"]
    D["Old address still says Cambridge"]
    A --> B
    B --> C
    C --> D
```

1. **Construct Somerville address** creates and validates the replacement before the service loads the order. If construction fails, the service does not load or modify the order.
2. **Load order 42 with Cambridge address** obtains the managed entity and its current destination.
3. **Replace address: order 42 points to Somerville** assigns the new record without changing the order’s identifier.
4. **Old address still says Cambridge** because the assignment changes the order’s reference, not the old record. A caller that retained the old record still sees the old value.

Start with this design when the address belongs to one order and is normally read and replaced as a unit. If addresses later need independent identifiers, their own update lifecycle, or rules for sharing a single editable address across orders, revisit the model. Reusing the same record instance in memory does not create a shared database object.

**Key points**
- Put value-level validation in the record constructor and order-level rules on the entity.
- Replace the embedded value through a method on the managed entity.
- A record embeddable contributes columns to its owner; it does not create a separate row.

## Under the Hood

The important question is when `order.changeShippingAddress(replacement)` becomes an SQL update. In this example, it does not happen inside that method. The method assigns a field on a Java object. Hibernate compares the new state with the loaded state when it *flushes*, which means synchronizing pending changes with the database.

### Startup: Build the Mapping

When Spring creates the JPA `EntityManagerFactory`, Hibernate builds the mapping for `PurchaseOrder`. It records the identifier, the table name, the embedded attribute, and the columns contributed by that attribute. Hibernate’s `EmbeddableMappingType` represents the embedded mapping at run time. Its `EmbeddableInstantiator` contract separates *which values belong to the address* from *how to construct a Java address from those values*.

That separation matters for records. Hibernate can construct an ordinary entity with a no-argument constructor and populate its fields. A record instead exposes a canonical constructor declaring all its components. When Hibernate reads a present `ShippingAddress`, it supplies the mapped component values to that constructor in record component order. It does not construct an empty record and then set the final fields. Your normalization and validation run on database reads as well as on the explicit `new ShippingAddress(...)` call.

Spring also prepares the transaction boundary around `ShippingService`. With ordinary proxy-based transaction management, a *proxy* is the object through which an external caller invokes the service. Spring’s `TransactionInterceptor` applies the `@Transactional` settings before invoking the target method. An invocation that bypasses the proxy does not get this transaction boundary merely because the method carries the annotation.

### Run Time: Load, Replace, Flush

Assume the application calls the service through its Spring proxy, no transaction is already running, and the order has not been loaded into this persistence context. A Hibernate `Session` is the provider-side implementation of the JPA `EntityManager` contract. The sequence uses **Session** for Hibernate’s work and **DB** for the database reached through JDBC, Java’s SQL connection interface.

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Tx proxy
    participant S as Service
    participant H as Session
    participant D as DB
    C->>P: Call changeDestination
    P->>H: Begin transaction
    P->>S: Invoke service
    S->>S: Construct replacement
    S->>H: Find order 42
    H->>D: Select order 42
    D-->>H: Return order row
    H->>H: Construct and track order
    H-->>S: Return managed order
    S->>S: Replace address reference
    S-->>P: Return from method
    P->>H: Commit transaction
    H->>H: Flush dirty order
    H->>D: Update order row
    H->>D: Commit database transaction
    P-->>C: Return after commit
```

1. **Caller → Tx proxy: Call changeDestination.** The caller enters through the Spring proxy so transaction advice can run.
2. **Tx proxy → Session: Begin JPA transaction via transaction manager.** The interceptor delegates to `JpaTransactionManager`, which begins the JPA transaction and then binds the newly created `EntityManager` to the current thread. The arrow represents that delegation, not a direct proxy-to-`Session` method call.
3. **Tx proxy → Service: Invoke service.** The method body now runs within the transaction. The injected `EntityManager` reference delegates to the one bound to this transaction.
4. **Service → Service: Construct replacement.** The compact constructor normalizes and checks the proposed values before the service loads the order.
5. **Service → Session: Find order 42.** `EntityManager.find` asks Hibernate for the entity by identifier. Hibernate first checks the persistence context for the managed instance.
6. **Session → DB: Select order 42.** The order is not already tracked in this example. Hibernate issues a select that includes `shipping_city` and `shipping_postal_code` along with the identifier.
7. **DB → Session: Return order row.** JDBC supplies the row’s values to Hibernate. The database does not know those two shipping columns will become a Java record.
8. **Session → Session: Construct and track order.** Hibernate constructs the address from the mapped column values, places it on the entity, and tracks the order by entity type and identifier. For this normal writable load, an `EntityEntry` holds the loaded attribute state used for later comparison.
9. **Session → Service: Return managed order.** The service receives the tracked `PurchaseOrder`, not a detached copy.
10. **Service → Service: Replace address reference.** The entity field now points to the proposed address. The previously loaded address has not changed, and this assignment makes no JDBC call.
11. **Service → Tx proxy: Return from method.** The business method has finished, but the transaction has not committed. An update or commit can still fail.
12. **Tx proxy → Session: Commit transaction.** Spring asks the transaction manager to commit the JPA transaction. In this example there is no earlier operation that requires a flush.
13. **Session → Session: Flush dirty order.** Hibernate performs *dirty checking*, determining which persistent state has changed. In the ordinary snapshot-based path, it compares the current properties with the loaded state and checks the embedded components using their mappings. A new address instance with equal mapped values is not, by itself, a change. For this changed address, Hibernate schedules an `EntityUpdateAction` in its `ActionQueue`.
14. **Session → DB: Update order row.** Hibernate executes the queued update over JDBC. It updates `purchase_orders`; it does not issue a second statement for an address table.
15. **Session → DB: Commit database transaction.** The database commits the update. A flush sends SQL, but it does not make that work durable independently of the transaction.
16. **Tx proxy → Caller: Return after commit.** On success, the proxy returns normally after commit and Spring cleans up its transaction resources. On failure, the caller gets an exception instead of a success return.

This request path is synchronous. The service, Hibernate’s dirty checking, and its JDBC calls run on the calling thread. The persistence context stores tracked entities and their loaded state in memory for the unit of work. There is no background thread that notices a record replacement later. If the service joins an existing transaction, the outer boundary may commit after this method returns; if an earlier operation triggers a flush, the SQL may run before commit.

### See It Yourself

Enable Hibernate’s SQL logger in a local `application.yml`:

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
```

With the application’s schema in place, use a development row for order `42` starting at `Cambridge, 02139`. Set one breakpoint on the assignment in `PurchaseOrder.changeShippingAddress` and another in `EntityUpdateAction.execute`. Invoke the proxied service with `Somerville, 02143`. At the first breakpoint, the load has run but the update has not. At the second, Hibernate is executing the update scheduled during the flush.

The following is the SQL shape to look for, not an exact log excerpt. Hibernate can vary formatting and column order.

```sql
select id, shipping_city, shipping_postal_code
from purchase_orders
where id = ?;

update purchase_orders
set shipping_city = ?, shipping_postal_code = ?
where id = ?;
```

Repeat the same change in a fresh transaction once `Somerville, 02143` is stored. With the mapping shown, no other changes, and the usual snapshot-based checking, the select still loads the order, but there is no changed address to update. This is why object identity and persistent value equality are different questions.

**Key points**
- Hibernate builds the embedded mapping at startup and invokes the record constructor when it reads a value.
- Replacing an address changes Java state immediately; the SQL update runs at flush.
- Dirty checking compares mapped state, not just whether a record reference is new.
- A flush sends SQL; commit completes the database transaction.

## Production Costs and Failure Modes

Constructor validation is useful because there is one path to a valid record. It can also turn legacy data into a read failure. If an older import stored a blank city, loading that order can fail when Hibernate passes the blank string to the constructor. The service cannot simply load the entity and repair it if construction fails first. Check the existing rows and fix invalid data before deploying stricter validation.

Database constraints solve a different problem: they protect the table when a writer does not use your Java constructor. `nullable = false` is mapping metadata, not proof that a previously deployed table has a `NOT NULL` constraint. Keep those constraints in the schema and check existing data before enforcing them. For example, this query can find nulls and ordinary space-only values before a migration. SQL `trim` here is not an exact substitute for Java `strip`, so it is a first pass, not proof that every row will pass the Java constructor.

```sql
select id, shipping_city, shipping_postal_code
from purchase_orders
where shipping_city is null
   or shipping_postal_code is null
   or trim(shipping_city) = ''
   or trim(shipping_postal_code) = '';
```

A second failure mode is aliasing: two pieces of code hold references to the same object. Aliasing is safe for `ShippingAddress` because its components are immutable. It is not safe if you put a caller-owned mutable list in a record. The following two records are ordinary Java examples, not JPA mappings. Do not infer that adding a list component will map it to a column.

```java
package com.example.orders;

import java.util.List;

public record UnsafeDeliveryNotes(List<String> lines) {
    // The generated constructor retains the caller's mutable list.
}
```

```java
package com.example.orders;

import java.util.List;

public record DeliveryNotes(List<String> lines) {

    public DeliveryNotes {
        lines = List.copyOf(lines); // Store an unmodifiable snapshot of the elements.
    }
}
```

`List.copyOf` rejects null elements. Because each element here is a `String`, freezing the list structure is enough. If the elements were mutable objects, callers could still modify those objects; use immutable elements or copy the elements as well. Returning the generated `lines()` accessor is safe for the corrected example because callers cannot change the list or the strings it contains.

```mermaid
flowchart TD
    A["Caller supplies a mutable list"]
    A -->|"Keep the reference"| B["UnsafeDeliveryNotes"]
    A -->|"Copy the contents"| C["DeliveryNotes"]
    B -->|"Caller changes the list"| D["Stored notes change"]
    C -->|"Caller changes the list"| E["Stored notes stay the same"]
```

1. **Caller supplies a mutable list** to construct a record of delivery notes.
2. **UnsafeDeliveryNotes** keeps the reference it was given, so both objects refer to the same list.
3. **DeliveryNotes** takes an unmodifiable snapshot of the list contents, so the caller’s mutable list no longer determines what the record sees.
4. **Stored notes change** in the unsafe version when the caller edits the original list. The record’s final component has not been reassigned; the object it points to has changed.
5. **Stored notes stay the same** in the corrected version when the caller edits the original list. This example is safe all the way down because the elements are immutable strings.

Under load, look first at the unit of work rather than at the record allocation. If a repair job loads thousands of orders in one transaction, Hibernate keeps those managed entities and their loaded state until the context is cleared or closed. Flush then has more state to inspect, and a large write transaction can hold database locks until commit. Processing a bounded group of orders per transaction limits those costs, but gives up an all-or-nothing commit across the entire job. Pick the boundary based on whether partial progress is acceptable.

An immutable address does not protect the order from concurrent writes. Two transactions can each read `Cambridge`, construct different replacements, and attempt to update order `42`. Without a concurrency check, one update can overwrite the other even though both address records are perfectly immutable. When overwrites are unacceptable, add optimistic locking with `@Version`, which lets Hibernate detect that a row changed since it was read. The version belongs to the entity that owns the update, not to the record.

**Key points**
- Check stored data before tightening a constructor that Hibernate also calls on reads.
- Copy mutable inputs and account for mutable elements, not just mutable containers.
- Bound large write transactions to control persistence-context size and lock duration.
- Immutability protects a value from mutation, not an entity from competing updates.

## What Records and Immutable Data Are NOT

```mermaid
flowchart TD
    A["Need a destination value"]
    A -->|"Value belongs to order"| B["ShippingAddress record"]
    A -->|"Make the order a record"| C["Invalid entity mapping"]
    A -->|"Put a mutable list in it"| D["Mutable contents"]
    A -->|"Apply Hibernate Immutable"| E["Different update policy"]
```

1. **Need a destination value** is the original requirement: represent one address without allowing its components to change.
2. **ShippingAddress record** works because the address is an owned value and its components are immutable strings.
3. **Invalid entity mapping** is the result of trying to make the order itself a record entity. Records are not valid portable JPA entities.
4. **Mutable contents** are still possible when a record exposes a mutable object through a component. `final` only prevents reassignment.
5. **Different update policy** is what Hibernate’s `@Immutable` supplies. It addresses how Hibernate treats persistent changes, not whether Java callers can mutate an object.

### Not a Record Entity

A record is final, and its component state is set through its canonical constructor. JPA’s entity rules do not allow records as entities. This wrong example compiles as Java, but it is not a valid entity mapping. Keep it out of the application’s entity set.

```java
package com.example.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;

@Entity // Wrong role: a record is not a valid JPA entity.
public record InvalidPurchaseOrder(
        @Id Long id,
        String city,
        String postalCode) {
}
```

The right model is the non-final `PurchaseOrder` entity with an embedded `ShippingAddress` record. Whether the entity exposes setters is a separate design decision. The class can keep its state private and expose only operations that make sense for an order.

### Not Deep Immutability by Default

A record header is not a guarantee about every object reachable from it. `ShippingAddress` is immutable because it contains strings. `UnsafeDeliveryNotes` is not immutable because it exposes a list someone can change. Inspect component types before describing a record as immutable, especially when the value crosses service boundaries or is used as a key in a hash-based collection. Changing a component’s contents can change the record’s generated hash code while the record is still in the collection.

### Not Hibernate’s `@Immutable`

Hibernate’s `org.hibernate.annotations.Immutable` is a provider-specific mapping annotation. On an entity, it tells Hibernate not to synchronize modifications to that entity’s state as updates. It does not rewrite Java fields or stop a method from assigning a new address. A Java caller could see an in-memory change that never reaches the database.

Do not put `@Immutable` on `PurchaseOrder` to express that its address cannot be edited in place. That would suppress the order updates this lesson is trying to preserve. Leave the entity writable, make the address immutable in Java, and replace the address when the destination changes.

**Key points**
- A valid record embeddable does not make a record a valid entity.
- A record’s immutability depends on what its components expose.
- Hibernate’s `@Immutable` controls persistence behavior, not Java mutability.

## Putting It All Together

The two sides of the order feature should now use different shapes. Changing a destination needs a managed `PurchaseOrder` and a transaction. Listing destinations needs only an identifier, city, and postal code. A record projection keeps the reader from mistaking the result for an editable order.

JPQL, the JPA query language, names entities and their Java attributes rather than tables and columns. A JPQL *constructor expression* selects values and passes them, in order, to a constructor. Match the selected types to the record constructor and use the fully qualified record name in the query.

```java
package com.example.orders;

public record OrderSummary(Long orderId, String city, String postalCode) {
}
```

```java
package com.example.orders;

import java.util.List;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class OrderSummaryQueries {

    private final EntityManager entityManager;

    public OrderSummaryQueries(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<OrderSummary> firstPage() {
        return entityManager.createQuery("""
                select new com.example.orders.OrderSummary(
                    purchase.id,
                    purchase.shippingAddress.city,
                    purchase.shippingAddress.postalCode
                )
                from PurchaseOrder purchase
                order by purchase.id
                """, OrderSummary.class)
                .setMaxResults(50)
                .getResultList();
    }
}
```

The query selects the three mapped values directly. It constructs `OrderSummary` records, not `PurchaseOrder` entities or `ShippingAddress` records. That also means the `ShippingAddress` constructor does not validate strings selected by this query. If both reads and writes must reject invalid stored values, protect the data when it is written rather than relying on one read path to detect bad rows. `readOnly = true` is a transaction hint; it is not what makes these results unmanaged. They are unmanaged because the query constructs plain record values.

```mermaid
flowchart TD
    A["Order feature"]
    A -->|"Correct destination"| B["Load PurchaseOrder"]
    B --> C["Replace ShippingAddress"]
    C --> D["Flush update at commit"]
    A -->|"List destinations"| E["Select three values"]
    E --> F["Return OrderSummary records"]
```

1. **Order feature** has two jobs: change a stored order or display some of its data.
2. **Load PurchaseOrder** enters the write path and gets a managed entity inside the service transaction.
3. **Replace ShippingAddress** assigns a new value while keeping the same order identifier.
4. **Flush update at commit** writes the changed owner row in this service flow.
5. **Select three values** enters the read path and queries only the identifier, city, and postal code, with at most 50 results.
6. **Return OrderSummary records** gives callers read data without managed orders or embedded address instances to track.

Verify the distinction with a round trip. Seed order `42` as `Cambridge, 02139`, call `changeDestination` with `Somerville, 02143`, then use a summary query filtered by order ID in a separate transaction. Expect order `42` with `Somerville, 02143`; reading in a separate transaction verifies stored data rather than just the Java field assignment. Then try a blank city and verify that the constructor rejects it and the database still returns the previously committed destination.

**Key points**
- Keep the entity on the write path and use a record projection on the display path.
- A constructor projection does not instantiate or track the entity whose columns it selects.
- Verify address replacement by reading the persisted result in a separate transaction.
