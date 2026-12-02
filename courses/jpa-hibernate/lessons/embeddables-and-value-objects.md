# Embeddables and Value Objects

A shop saves two addresses on each order: where to send the package and where to send the invoice. The first version of its Java code has six `String` fields on `PurchaseOrder`. It works until a checkout change passes the billing postal code into the shipping field. The compiler sees six strings and has no reason to object.

The shop already has the database shape it wants: one row per order, with separate columns for each address. The problem is in Java. There is nowhere to validate an address as a unit, compare two addresses, or express “replace the shipping address” without setting three fields independently.

The team introduces an `Address` type. Two addresses with the same street, city, and postal code represent the same value. Neither address needs an ID, and changing the shipping address on order 42 should not change it on order 43. That is what makes `Address` a *value object* rather than an *entity*, an object the application tracks by identity.

Jakarta Persistence, or JPA, lets the team keep both the Java grouping and the database layout. The order now has two `Address` fields. Hibernate, the library implementing JPA in this course, maps each field to its own set of columns in the existing order table.

**An embeddable is a JPA-mapped type with no persistence identity of its own whose attributes are stored as part of the entity that contains it.**

## Choose Identity Before Annotations

Start with a business question: if two orders contain the same address text and one order gets corrected, should the other change? For a shipping address captured at checkout, the answer is no. Even if both addresses came from the same customer address book, the order stores the address used for *that order*. Reusing the type does not mean sharing a database record.

The answer can differ for a saved address book entry. A customer might select “Home” and edit it while keeping the same entry ID. Other parts of the application might refer to that ID. The address book entry is then a candidate for an entity; it can still contain an `Address` value. In other words, “saved entry” and “address text” need not be the same model.

Value equality is a decision about which contents count as the same value. In this lesson, `Address` trims leading and trailing whitespace, then compares all three fields exactly. It does not decide that `12 Oak Street` and `12 Oak St` are the same destination. That would require a separate normalization rule, and treating the strings as equal without one could hide a real correction.

The original design groups fields only by their names. This method compiles even though it mixes shipping and billing data:

```java
package com.example.orders;

public final class FlatOrderDraft {
    private String shippingStreet;
    private String shippingCity;
    private String shippingPostalCode;

    public void copyShipping(
            String shippingStreet,
            String shippingCity,
            String shippingPostalCode,
            String billingPostalCode) {
        this.shippingStreet = shippingStreet;
        this.shippingCity = shippingCity;
        this.shippingPostalCode = billingPostalCode; // Compiles with the wrong string.
    }
}
```

An `Address` parameter moves the three strings across a method boundary as one value. It cannot prevent every mistake: a caller can still pass a complete billing address to a shipping method. But once an address has been assembled, each call no longer offers three separate chances to mix its parts with another address. It also gives the application one place to enforce the rules common to both roles.

```mermaid
flowchart TD
    Q["What does the business track?"] --> V["Address contents on this order"]
    Q --> I["Saved entry across edits"]
    V --> C["Compare by contents"]
    I --> D["Refer to the same entry by ID"]
```
1. At **What does the business track?**, ask whether the business cares about the supplied contents or about an object that remains identifiable as its contents change.
2. Choose **Address contents on this order** when checkout captures a particular destination. **Compare by contents** then treats two addresses with equal fields as equal values without linking their orders.
3. Choose **Saved entry across edits** when the user must be able to find and change the same address book entry. **Refer to the same entry by ID** preserves that identity even as its address text changes.

The persistence choice follows the business choice. An entity has an identifier, such as an order ID. An embedded address has no identifier, so you look up the order to find its address. If you need a separate address lifecycle, permissions attached to a saved entry, or references to the same record from several orders, an embeddable alone cannot express that.

**Key points**
- Use an entity when identity must survive changes to its contents.
- Use a value object when its contents define what it represents.
- Reuse the `Address` type without sharing one address record across orders.

## Map Two Addresses Into One Row

`@Embeddable` marks a type whose mapped fields can be included in another mapping. `@Embedded` identifies a particular use of that type. This example uses *field access*: Hibernate reads and writes the mapped fields directly, rather than calling getters and setters. The order places `@Id` on a field, and both types declare `@Access(AccessType.FIELD)` to make the choice explicit.

Give the value type a protected no-argument constructor for JPA and a public constructor for application code. The public constructor rejects missing or blank values and enforces the lengths chosen for the columns. The fields are private and there are no setters, so an application caller replaces the address rather than editing one piece of it. The fields are not `final`: this mapping lets Hibernate instantiate the object and populate the fields when it reads a row.

```java
package com.example.orders;

import jakarta.persistence.Access;
import jakarta.persistence.AccessType;
import jakarta.persistence.Column;
import jakarta.persistence.Embeddable;
import java.util.Objects;

@Embeddable
@Access(AccessType.FIELD)
public class Address {
    @Column(name = "street", nullable = false, length = 120)
    private String street;

    @Column(name = "city", nullable = false, length = 80)
    private String city;

    @Column(name = "postal_code", nullable = false, length = 20)
    private String postalCode;

    protected Address() {
    }

    public Address(String street, String city, String postalCode) {
        this.street = requiredText(street, "street", 120);
        this.city = requiredText(city, "city", 80);
        this.postalCode = requiredText(postalCode, "postalCode", 20);
    }

    public String street() {
        return street;
    }

    public String city() {
        return city;
    }

    public String postalCode() {
        return postalCode;
    }

    private static String requiredText(String value, String field, int maxLength) {
        String text = Objects.requireNonNull(value, field).strip();
        if (text.isEmpty() || text.codePointCount(0, text.length()) > maxLength) {
            throw new IllegalArgumentException("Invalid " + field);
        }
        return text;
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof Address address
                && Objects.equals(street, address.street)
                && Objects.equals(city, address.city)
                && Objects.equals(postalCode, address.postalCode);
    }

    @Override
    public int hashCode() {
        return Objects.hash(street, city, postalCode);
    }
}
```

`equals()` and `hashCode()` make value equality usable in Java, including in a `HashSet`. They do not give an embedded address a persistence identity. They also do not tell Hibernate which database columns changed; Hibernate has a mapping for that job.

Now place the type on the order. An *attribute override* replaces the column mapping for a named Java attribute at a particular use of the embeddable. The `name` in `@AttributeOverride` refers to a Java field here, so use `postalCode`, not `postal_code`. The nested `@Column` describes the replacement column, so repeat relevant settings such as `nullable` and `length` rather than assuming they carry over.

```java
package com.example.orders;

import jakarta.persistence.Access;
import jakarta.persistence.AccessType;
import jakarta.persistence.AttributeOverride;
import jakarta.persistence.Column;
import jakarta.persistence.Embedded;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.util.Objects;

@Entity
@Table(name = "purchase_orders")
@Access(AccessType.FIELD)
public class PurchaseOrder {
    @Id
    private Long id;

    @Embedded
    @AttributeOverride(
            name = "street",
            column = @Column(name = "shipping_street", nullable = false, length = 120))
    @AttributeOverride(
            name = "city",
            column = @Column(name = "shipping_city", nullable = false, length = 80))
    @AttributeOverride(
            name = "postalCode",
            column = @Column(name = "shipping_postal_code", nullable = false, length = 20))
    private Address shippingAddress;

    @Embedded
    @AttributeOverride(
            name = "street",
            column = @Column(name = "billing_street", nullable = false, length = 120))
    @AttributeOverride(
            name = "city",
            column = @Column(name = "billing_city", nullable = false, length = 80))
    @AttributeOverride(
            name = "postalCode",
            column = @Column(name = "billing_postal_code", nullable = false, length = 20))
    private Address billingAddress;

    protected PurchaseOrder() {
    }

    public PurchaseOrder(Long id, Address shippingAddress, Address billingAddress) {
        this.id = Objects.requireNonNull(id, "id");
        this.shippingAddress = Objects.requireNonNull(shippingAddress, "shippingAddress");
        this.billingAddress = Objects.requireNonNull(billingAddress, "billingAddress");
    }

    public Address shippingAddress() {
        return shippingAddress;
    }

    public void changeShippingAddress(Address replacement) {
        this.shippingAddress = Objects.requireNonNull(replacement, "replacement");
    }
}
```

The caller supplies the order ID so the example can focus on the address mapping. The address itself has no ID. Both address instances live in `purchase_orders`, and neither requires a foreign key, a separate insert, or an association to another entity.

```mermaid
flowchart LR
    O["PurchaseOrder"] --> S["shippingAddress"]
    O --> B["billingAddress"]
    O --> R["purchase_orders.id"]
    S --> SC["shipping_* columns"]
    B --> BC["billing_* columns"]
```
1. **PurchaseOrder** contains **shippingAddress** and **billingAddress**. Both fields use `Address`, but each has its own column overrides.
2. **PurchaseOrder** maps its identifier to **purchase_orders.id**. That column identifies the row containing both sets of address data.
3. **shippingAddress** maps its street, city, and postal code to the **shipping_* columns** in that row.
4. **billingAddress** maps the same three Java fields to the **billing_* columns** in that row. The prefixes keep the mappings separate without adding a table.

The following fragment shows the mapping mistake. Under ordinary column naming, each use claims the same writable `street`, `city`, and `postal_code` columns. Hibernate rejects duplicate writable column mappings at startup; it does not resolve the conflict by assigning one address to each role. Use explicit overrides as in `PurchaseOrder` rather than assuming the Java field name becomes a column prefix.

```java
package com.example.orders;

import jakarta.persistence.Embedded;

public class AmbiguousAddressFields {
    @Embedded
    private Address shippingAddress;

    @Embedded
    private Address billingAddress; // Without overrides, this repeats the column names.
}
```

This fragment is intentionally not an entity. It isolates the pattern that fails if you use it in a mapped entity with the default names shown on `Address`.

**Key points**
- `@Embeddable` declares the reusable mapping; `@Embedded` uses it.
- Override each repeated mapping explicitly, naming Java attributes in `@AttributeOverride`.
- Use constructors and replacement methods to keep partially edited addresses out of application code.

## Under the Hood

Hibernate does not infer the database layout every time an order is saved. During startup it builds *mapping metadata*: descriptions of the entities, their attributes, and the columns that hold their values. At runtime it uses those descriptions both to write Java state into SQL parameters and to reconstruct objects from returned rows.

### Startup: One Type, Two Places in the Mapping

Hibernate processes `PurchaseOrder` as an entity and discovers its two `@Embedded` fields. It processes each field in the context of its owning attribute. For shipping, the override resolves Java `postalCode` to `shipping_postal_code`; for billing, the same Java name resolves to `billing_postal_code`. If two writable attributes claim the same column on the entity, Hibernate can reject the mapping before any checkout request arrives.

The runtime description of an entity is exposed through Hibernate's `EntityPersister` interface. Its attribute mappings include two `EmbeddedAttributeMapping` instances, one for each address field. Each describes an occurrence of the embeddable in the entity and has an `EmbeddableMappingType` describing the constituent attributes. So Hibernate knows both *which field to read from the order* and *which column each part of its value belongs to*.

Spring Boot initializes this mapping when it builds the JPA `EntityManagerFactory`. The factory is shared across requests. An individual `EntityManager`, by contrast, works with a *persistence context*, which is the set of entity instances managed for a unit of work. In the usual synchronous Spring transaction, the persistence context is used by the calling thread. Do not hand an `EntityManager` or a managed order to another thread to perform a parallel edit.

### Runtime: Load, Replace, Flush

Suppose a transactional service calls `entityManager.find(PurchaseOrder.class, 42L)`. Hibernate checks whether the persistence context already manages order 42. If it does, the call can return that object without reading the order row again. The sequence below assumes a fresh persistence context and a database read.

```mermaid
sequenceDiagram
    participant S as Service
    participant H as Hibernate
    participant DB as PostgreSQL
    participant O as PurchaseOrder
    S->>H: find order 42
    H->>DB: Select order row
    DB-->>H: Return row
    H->>O: Populate both addresses
    H-->>S: Return managed order
    S->>O: Replace shipping address
    S->>H: Flush changes
    H->>O: Read current state
    H->>DB: Update order row
```
1. **Service** calls `find` for order 42. **Hibernate** resolves the entity mapping and, on this path, finds no managed instance to reuse.
2. **Hibernate** issues a select to **PostgreSQL** through JDBC, Java's database access API. The query reads the order and the columns for both addresses from the same row.
3. **PostgreSQL** returns the row. **Hibernate** reads the column values according to the shipping and billing mappings.
4. **Hibernate** populates **PurchaseOrder** with two `Address` values, assembling each from its own three columns.
5. **Hibernate** returns the managed **PurchaseOrder** to **Service**. The persistence context associates the instance with its entity type and ID.
6. **Service** replaces the shipping value on **PurchaseOrder**. This is a Java field assignment; it does not issue an update by itself.
7. **Service** requests a flush, which tells **Hibernate** to synchronize pending changes with the database. In normal service code, transaction commit can trigger the flush instead of an explicit call.
8. **Hibernate** reads the current state from **PurchaseOrder** and checks it against the state recorded when the order was loaded. It detects that the shipping value changed.
9. **Hibernate** issues an update for the order row in **PostgreSQL**. The update is part of the current transaction; flushing it does not commit that transaction.

Reading a row into Java state is called *hydration*. With the plain class and field access used here, Hibernate can instantiate each `Address` through the no-argument constructor and populate its fields from the mapped values. It does not call `new Address(street, city, postalCode)`. This is why the public constructor protects newly created Java values but cannot clean up a bad row written by an import job.

Checking managed state for changes is called *dirty checking*. In the ordinary snapshot-based path used here, Hibernate keeps an `EntityEntry` for the managed order with loaded state represented by an `Object[]` of entity property values. The two addresses contribute two property values, not six unrelated order fields and not two independent entity entries. During flush, Hibernate uses the component type mapping to compare the address state by its mapped parts. A new `Address` with the same three values does not, by its new object identity alone, make the owner dirty.

Once Hibernate decides that the order needs an update, it uses the column mappings to bind the SQL parameters. Do not confuse detecting a changed component with generating an update that lists only its changed columns. With the example's default mapping, an update can include writable billing columns even when only the shipping city changed. The database target is still one `purchase_orders` row.

### See It Yourself

Turn on these loggers in a local `application.yml`. The second logger can expose actual address data, so use fictional values and keep bind logging off in shared and production environments.

```yaml
logging:
  level:
    "org.hibernate.SQL": DEBUG
    "org.hibernate.orm.jdbc.bind": TRACE
```

Load an existing order in a fresh transaction, replace its shipping address with one that has a different city, and call `entityManager.flush()`. Look for the order select and update, and verify that the shipping city is bound to the parameter for `shipping_city`. Repeat in another fresh transaction with a new `Address` whose three values match the loaded ones. With no other change to the order, there should be no update for that replacement. For the read path, put a breakpoint in the protected `Address()` constructor and notice that reading the order does not go through the public three-argument constructor.

**Key points**
- Hibernate resolves the two embedded column mappings at startup and reuses them for reads and writes.
- The persistence context tracks the order by identity, not either address.
- Dirty checking compares mapped address state; a flush writes changes inside the current transaction.

## Keep the Database Contract Honest

The order requires both addresses. Enforce that in two places: reject invalid input when constructing a value, and protect the stored data with database constraints. The two checks cover different paths. In particular, `@Column(nullable = false)` describes the mapping and informs schema generation; it does not by itself add a `NOT NULL` constraint to an existing production table. Use a schema migration, a versioned SQL change applied to the database, to establish or update that contract.

Here is the table definition for the example. It mirrors the column names and lengths and rejects `NULL` for all six fields. The example assigns its own order ID, so there is no database-generated default for `id`.

```sql
CREATE TABLE purchase_orders (
    id                   bigint PRIMARY KEY,
    shipping_street      varchar(120) NOT NULL,
    shipping_city        varchar(80) NOT NULL,
    shipping_postal_code varchar(20) NOT NULL,
    billing_street       varchar(120) NOT NULL,
    billing_city         varchar(80) NOT NULL,
    billing_postal_code  varchar(20) NOT NULL
);
```

Wrong assumption: `NOT NULL` means “valid address.” It rejects `NULL`, but not a string made of spaces, and it cannot tell whether a postal code belongs to a city. Keep user-facing validation in the application. If every database writer must obey an additional invariant, express that invariant as a database constraint where practical. Do not assume the public Java constructor runs for every database write, or even for every creation of an `Address` in Java.

If another use case makes an entire address optional, give that absence a deliberate representation. For a simple address consisting of three basic fields, you can allow all three columns to be `NULL` for an absent address and require all three to be non-null for a present address. Without that second rule, an importer can write a street with no city, and a later load can populate an address that the public constructor would reject. In Hibernate, an all-null set of columns for a simple embedded value like this is read as a null reference; test the absent and present cases if you introduce that mapping.

```mermaid
flowchart TD
    W["Write an order row"] --> Q["What is the address rule?"]
    Q --> R["Required address"]
    Q --> O["Optional address"]
    R --> N["All address columns NOT NULL"]
    O --> C["All null or all present"]
```
1. At **Write an order row**, remember that checkout code is only one writer. An import or maintenance script can also reach the table.
2. **What is the address rule?** asks whether a row is allowed to represent an order without that address.
3. For **Required address**, use **All address columns NOT NULL** so the database rejects both a missing and an incomplete address in terms of column presence.
4. For **Optional address**, use **All null or all present**: nullable columns plus a check constraint that rejects mixed null and non-null fields. Test the Java result of loading both allowed shapes.

Keeping the values on the order row saves a join for ordinary order reads. It does not make the data free to read. If you turn `Address` into a grab bag of delivery instructions, contact details, and large text fields, each ordinary entity load can carry more data than a list screen needs. Under load, that can increase traffic between the database and the application and create more Java objects and data to process. Start with the necessary fields. If a hot list query needs only order IDs and cities, select just those values rather than loading full orders.

There is also a write trade-off. If two transactions load order 42 and edit different embedded addresses, they still update the same row. A transaction can wait for the row lock held by another transaction, and an update based on stale state can overwrite a concurrent change when both updates write the same columns. Replacing a Java value does not solve that. If the operation must detect such conflicts, put optimistic locking on the owner with `@Version`. A version is a database-backed revision number that Hibernate checks on update; it protects the order as a whole, not each address separately. The lesson's small mapping omits it.

Finally, an address field added to a reused type can mean several physical columns to deploy: one per use. On a populated table, adding a field required by the application often means introducing compatible columns first, filling them for old rows, and tightening constraints once the stored data and deployed writers comply. A small Java change is not necessarily a small database rollout.

**Key points**
- Constructor validation and database constraints protect different write paths.
- An optional multi-column value needs a rule for both absence and completeness.
- Embedded data widens the owner row and shares its write contention.
- A change to a reused embeddable can require a migration for every use.

## What Embedding Is NOT

Use the following map to separate three design choices that look similar in a Java class but mean different things in storage.

```mermaid
flowchart LR
    A["Address field"] --> E["Embedded columns"]
    A --> R["Reference to another entity"]
    A --> C["Converted basic column"]
```
1. **Address field** names the Java property, not its persistence design. Choose that design according to what you need to store, query, and change.
2. **Embedded columns** hold address parts directly on the owner row, with no address identity.
3. **Reference to another entity** points to a separately identifiable record, typically through a foreign key.
4. **Converted basic column** stores the value in one basic column through a conversion, rather than mapping its parts as individual attributes.

### Not a Relationship to an Address Entity

An entity relationship connects objects that have their own identities. `shippingAddress` in this mapping does not point to an address row. There is no address ID to set, and no need to save an `Address` separately. When a shop corrects a customer's address book entry, orders that captured earlier values should not change by reference. If the business instead requires an order to follow a live record, use an entity relationship and make that behavior explicit.

### Not a Single-Column Converter

A JPA `AttributeConverter` translates an attribute to and from a representation that can be mapped as a basic value. For example, a value type could convert to a `String` stored in one text column. That choice would not expose its city as a navigable JPQL attribute. JPQL is the JPA query language: it names Java entities and mapped attributes rather than tables and columns.

Because `Address` is embedded with a mapped `city` field, `shippingAddress.city` is a valid JPQL path. This method queries IDs without retrieving full order objects. Notice the distinction between Java names in the query and SQL names in the schema.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import java.util.List;

public class OrderLookup {
    private final EntityManager entityManager;

    public OrderLookup(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public List<Long> idsShippingTo(String city) {
        return entityManager.createQuery("""
                select purchase.id
                from PurchaseOrder purchase
                where purchase.shippingAddress.city = :city
                """, Long.class)
                .setParameter("city", city)
                .getResultList();
    }
}
```

Hibernate uses the mapping to translate the filter to the `shipping_city` column; it does not need an address join for this path. If the query becomes common on a large table, use its PostgreSQL execution plan and the distribution of city values to decide whether an index is useful. `@Embedded` does not decide that for you.

### Not a Guarantee of Immutability

`@Embeddable` says how to map a type, not how application code may change it. A setter on a mutable embedded address can change a managed order without calling `changeShippingAddress()`. If the same mutable address instance is assigned to shipping and billing, that setter can change both in memory, even though they map to different columns.

The `Address` in this lesson avoids public setters and uses `String`, whose contents cannot change. Changing the shipping address then means assigning a different reference to one field. If you introduce a mutable field later, such as an array, you must also control who can mutate that field through the constructor or an accessor. The annotation does not establish that boundary.

**Key points**
- An embedded value is not a reference to a separately identified row.
- A mapped address part is queryable as a JPQL path, unlike a part hidden inside a converted string.
- Replacement is an API design choice that keeps a value change local to one owner field.

## Putting It All Together

For checkout, create and validate the two address values before you persist the order. Later, correct the shipping address by loading the order and replacing just that value inside a transaction. The service accepts an `Address` rather than six address fragments, and the owner makes the meaning of the change explicit.

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {
    private final EntityManager entityManager;

    public OrderService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void place(Long orderId, Address shipping, Address billing) {
        entityManager.persist(new PurchaseOrder(orderId, shipping, billing));
    }

    @Transactional
    public void correctShipping(Long orderId, Address replacement) {
        PurchaseOrder order = entityManager.find(PurchaseOrder.class, orderId);
        if (order == null) {
            throw new EntityNotFoundException("Order " + orderId + " does not exist");
        }
        order.changeShippingAddress(replacement); // Update the managed owner, not an address record.
    }
}
```

In a Spring Boot application with `spring-boot-starter-data-jpa`, put these classes under the application's component and entity scan paths. Call the service through Spring so `@Transactional` applies. `persist()` makes a new order managed and schedules its insert. `correctShipping()` works with an already managed order, so it needs neither a second call to `persist()` nor a separate save for `Address`.

```mermaid
flowchart LR
    C["Checkout creates two Address values"] --> P["OrderService places order"]
    P --> R["One order row with six address columns"]
    R --> L["OrderService loads order for correction"]
    L --> U["PurchaseOrder replaces shippingAddress"]
    U --> F["Transaction flushes owner update"]
```
1. **Checkout creates two Address values** from the shipping and billing inputs. Their constructors reject invalid component values before the order is made.
2. **OrderService places order** by calling `persist()` on the new **PurchaseOrder** in a transaction.
3. **One order row with six address columns** is written when the insert is flushed. Each address contributes three parameters to the same row.
4. **OrderService loads order for correction** in a later transaction. Hibernate can rebuild the two values from that stored row.
5. **PurchaseOrder replaces shippingAddress** without modifying the billing value or trying to persist an address by itself.
6. **Transaction flushes owner update** as it commits, assuming the replacement changes mapped state. Both roles remain stored on the same row.

Verify the mapping with deliberately different values: for order 42, use shipping city `Portland` and billing city `Boston`, then change shipping to `Salem`. Using the same address for both roles can conceal a swapped mapping. After committing the correction, query the row or reload the entity in a fresh persistence context. Checking only the object that was just edited would not prove that the correct columns were written.

```sql
SELECT id, shipping_city, billing_city
FROM purchase_orders
WHERE id = 42;
```

You should see `Salem` under `shipping_city` and `Boston` under `billing_city`. That result captures the design: the order has one identity and one row; each address is a separate value that can be replaced without becoming a separate record.

**Key points**
- Construct whole values at the input boundary and replace them on the managed owner.
- Verify mapping with different role values, then read back after commit.
- Choose an embeddable when you want grouped Java values and separate columns, not a separate lifecycle.
