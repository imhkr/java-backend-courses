# Composite Primary Keys

Your fulfillment service imports order lines from a warehouse. The warehouse numbers the lines on each order starting at `1`, so line `1` of order `4100` and line `1` of order `4200` are different rows. A lookup by line number alone cannot tell them apart.

You add a generated `id` to the table. Now each row has a distinct identifier, but an import retry can still insert a second copy of line `1` for order `4100`. The generated identifier answers “which database row is this?” It does not answer “have we already imported this warehouse line?”

The pair `(order_id, line_no)` answers both questions if those values never change. You make the pair the table’s primary key, the database constraint that uniquely identifies each row. An adjustment that refers to a line now has to supply both values, too.

In Java, you still need to decide what a caller passes to `EntityManager.find()`, which is JPA’s lookup by identifier. Do you put both values inside one field on the entity, or keep them as two fields? Both mappings can use the same database schema. The difference is how your Java code represents and navigates the identity.

**A composite primary key identifies one row using two or more columns whose values, taken together, are unique and non-null.**

## Make the Pair the Identity

Start with the rule the warehouse promises to keep: within an order, a line number is assigned once and is never reassigned. Under that rule, `(4100, 1)` is a useful identity. If users can reorder lines, store the display position separately. If the warehouse can renumber its line identifiers, do not make that number part of your primary key without first deciding what a renumbering means for existing references.

A foreign key constrains columns to reference a key in the same or another table. Under PostgreSQL’s default `MATCH SIMPLE`, a row with a null in any foreign-key column does not need a matching row. An adjustment belongs to one order line, so its foreign key contains both `order_id` and `line_no`. If the adjustment only named an order, the database could verify the order existed but could not verify which line was adjusted.

```mermaid
flowchart TD
    A["Order line 4100 / 1"]
    B["Order line 4200 / 1"]
    C["Duplicate order line 4100 / 1"]
    D["Adjustment for 4100 / 1"]
    E["Primary key accepts distinct pairs"]
    F["Primary key rejects duplicate pair"]
    A --> E
    B --> E
    C --> F
    D --> A
```

1. `Order line 4100 / 1` goes to `Primary key accepts distinct pairs` because no existing row has both values.
2. `Order line 4200 / 1` goes to the same outcome. Repeating the line number is allowed because the order number differs.
3. A later `Duplicate order line 4100 / 1` goes to `Primary key rejects duplicate pair`. It matches both parts of an existing key.
4. `Adjustment for 4100 / 1` points to `Order line 4100 / 1`. The foreign key checks the pair, so the adjustment cannot accidentally attach to order `4200`.

Use this schema for the examples. Both Java mappings in the next section target `order_line`; run them as alternatives, not as two managed entity types in the same persistence unit. A persistence unit is the set of entity mappings managed together by JPA.

```sql
CREATE TABLE order_line (
    order_id bigint NOT NULL,
    line_no integer NOT NULL CHECK (line_no > 0),
    sku varchar(80) NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    CONSTRAINT order_line_pk PRIMARY KEY (order_id, line_no)
);

CREATE TABLE line_adjustment (
    adjustment_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id bigint NOT NULL,
    line_no integer NOT NULL,
    quantity_delta integer NOT NULL CHECK (quantity_delta <> 0),
    CONSTRAINT line_adjustment_line_fk
        FOREIGN KEY (order_id, line_no)
        REFERENCES order_line (order_id, line_no)
);

CREATE INDEX line_adjustment_line_idx
    ON line_adjustment (order_id, line_no);
```

PostgreSQL backs the primary key with a unique index, a structure the database can use to find rows and enforce uniqueness. It does not automatically create an index on the referencing columns in `line_adjustment`. The explicit index serves lookups of adjustments by line and gives PostgreSQL an efficient way to look for dependent rows when a referenced line is deleted or its key is updated.

The schema also shows that a composite key does not have to spread recursively. An adjustment has a generated identifier of its own and a two-column reference to the line. Choose a row’s identity separately from the shape of the references it needs.

**Key points**
- A composite key makes the whole pair unique, not each column separately.
- A foreign key to `order_line` identifies a line with both columns.
- A key should describe what stays fixed, not what happens to be unique at import time.

## Map the Key in Java

An *embeddable* is a mapped value type with no persistent identity of its own. Here, the embedded key’s fields map to columns in the entity’s row. With `@EmbeddedId`, that value holds the entity’s entire identifier. With `@IdClass`, the identifier fields live directly on the entity, and a separate class represents those same fields when an API needs the whole identifier.

```mermaid
flowchart LR
    A["EmbeddedOrderLine"]
    B["OrderLineId field"]
    C["order_id and line_no"]
    D["FlatOrderLine"]
    E["Two entity identifier fields"]
    F["FlatOrderLineId lookup argument"]
    A --> B
    B --> C
    D --> E
    E --> C
    F --> E
```

1. `EmbeddedOrderLine` declares an `OrderLineId field` as its identifier.
2. The `OrderLineId field` maps its two values to `order_id and line_no` in the owner’s row.
3. `FlatOrderLine` declares `Two entity identifier fields` directly on the entity.
4. Those fields map to the same `order_id and line_no` columns; the relational design is unchanged.
5. The `FlatOrderLineId lookup argument` supplies values for `Two entity identifier fields`. It is not an embedded field on `FlatOrderLine`.

### `@EmbeddedId`: Keep the Pair Together

Use one source file per public type in these examples. The identifier uses field access because it inherits the access type of its owning entity. `EmbeddedOrderLine` puts `@EmbeddedId` on a field, so JPA reads and writes the key's fields rather than calling JavaBean setters. An `@Access` annotation on the key class would be needed to override that. The no-argument constructor lets the provider instantiate the class; application code uses the constructor that takes both parts. The absence of setters keeps ordinary callers from mutating a key after creation.

```java
package com.example.fulfillment;

import jakarta.persistence.Column;
import jakarta.persistence.Embeddable;
import java.io.Serializable;
import java.util.Objects;

@Embeddable
public class OrderLineId implements Serializable {
    private static final long serialVersionUID = 1L;

    @Column(name = "order_id")
    private long orderId;

    @Column(name = "line_no")
    private int lineNo;

    protected OrderLineId() {
    }

    public OrderLineId(long orderId, int lineNo) {
        this.orderId = orderId;
        this.lineNo = lineNo;
    }

    public long orderId() {
        return orderId;
    }

    public int lineNo() {
        return lineNo;
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof OrderLineId that
                && orderId == that.orderId
                && lineNo == that.lineNo;
    }

    @Override
    public int hashCode() {
        return Objects.hash(orderId, lineNo); // Hash the same parts that equals compares.
    }
}
```

```java
package com.example.fulfillment;

import jakarta.persistence.Column;
import jakarta.persistence.EmbeddedId;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import java.util.Objects;

@Entity
@Table(name = "order_line")
public class EmbeddedOrderLine {
    @EmbeddedId
    private OrderLineId id;

    @Column(nullable = false, length = 80)
    private String sku;

    @Column(nullable = false)
    private int quantity;

    protected EmbeddedOrderLine() {
    }

    public EmbeddedOrderLine(OrderLineId id, String sku, int quantity) {
        this.id = Objects.requireNonNull(id);
        this.sku = Objects.requireNonNull(sku);
        this.quantity = quantity;
    }

    public OrderLineId id() {
        return id;
    }

    public int quantity() {
        return quantity;
    }
}
```

This is a good default for a new model when an order-line identifier already means something to callers. They can pass one value through a service boundary rather than pass two numbers in an agreed order. The trade-off is one more segment in JPQL, the query language that names Java entity attributes: use `line.id.orderId` to query by order.

### `@IdClass`: Keep the Entity Fields Flat

Choose `@IdClass` when `orderId` and `lineNo` belong as top-level attributes in the entity model, for example when you have existing queries that use `line.orderId`. For the scalar mapping here, the field names and Java types in the key class must match the entity’s `@Id` fields. The matching is by Java attribute name, not by the SQL column name or constructor argument order.

```java
package com.example.fulfillment;

import java.io.Serializable;
import java.util.Objects;

public class FlatOrderLineId implements Serializable {
    private static final long serialVersionUID = 1L;

    private long orderId;
    private int lineNo;

    protected FlatOrderLineId() {
    }

    public FlatOrderLineId(long orderId, int lineNo) {
        this.orderId = orderId;
        this.lineNo = lineNo;
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof FlatOrderLineId that
                && orderId == that.orderId
                && lineNo == that.lineNo;
    }

    @Override
    public int hashCode() {
        return Objects.hash(orderId, lineNo);
    }
}
```

```java
package com.example.fulfillment;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Table;
import java.util.Objects;

@Entity
@Table(name = "order_line")
@IdClass(FlatOrderLineId.class)
public class FlatOrderLine {
    @Id
    @Column(name = "order_id")
    private long orderId;

    @Id
    @Column(name = "line_no")
    private int lineNo;

    @Column(nullable = false, length = 80)
    private String sku;

    @Column(nullable = false)
    private int quantity;

    protected FlatOrderLine() {
    }

    public FlatOrderLine(long orderId, int lineNo, String sku, int quantity) {
        this.orderId = orderId;
        this.lineNo = lineNo;
        this.sku = Objects.requireNonNull(sku);
        this.quantity = quantity;
    }
}
```

The key class is not the entity with fewer columns. It is the type callers pass to `find(FlatOrderLine.class, new FlatOrderLineId(4100L, 1))`. In contrast, `find(EmbeddedOrderLine.class, new OrderLineId(4100L, 1))` receives the same type the entity stores in its `id` field. Neither mapping makes a one-column lookup by order number into a primary-key lookup.

### Make Java Equality Match Row Identity

Both identifier classes compare just the two identifier fields and compute the hash from those same fields. Equal objects must have equal hash codes; unequal objects may share a hash code. `sku` and `quantity` are row data, not parts of identity. The entity classes deliberately do not implement `equals()` or `hashCode()` here: entity equality is a separate decision from the required identifier value equality.

Here is the failure if your application compares only `orderId`. A Java record supplies field-based equality, so the wrong version below models exactly the error of leaving `lineNo` out of an identifier’s `equals()` and `hashCode()`.

```java
package com.example.fulfillment;

import java.util.HashSet;
import java.util.Set;

public final class IdentifierEqualityExample {
    private record OrderOnly(long orderId) {
    }

    public static void main(String[] args) {
        Set<OrderOnly> wrong = new HashSet<>();
        wrong.add(new OrderOnly(4100L));
        wrong.add(new OrderOnly(4100L)); // Line 2 collapses into line 1.

        Set<OrderLineId> right = new HashSet<>();
        right.add(new OrderLineId(4100L, 1));
        right.add(new OrderLineId(4100L, 2)); // Both lines survive.
        right.add(new OrderLineId(4100L, 1)); // Same pair, already present.

        System.out.println(wrong.size());
        System.out.println(right.size());
    }
}
```

The program prints `1` and then `2`. A database constraint cannot recover a row that an importer drops while building a set. The reverse mismatch is possible too: a Java string comparison might distinguish two values that a database collation, the rules used to compare text, treats as equal. Integer key parts avoid that issue in this example. For text keys, verify equality against the actual column comparison rules.

**Key points**
- `@EmbeddedId` groups key parts in one attribute; `@IdClass` keeps them on the entity.
- Both mappings take a single, typed key object in `EntityManager.find()`.
- Compare every key part and no non-key data in identifier equality.
- Keep key values stable once constructed, especially when used in hash-based collections.

## Under the Hood

The important distinction is between building a mapping and using it. At startup, Hibernate learns how the identifier is represented in Java and which columns it occupies. At runtime, it uses that mapping both to find an already-managed object and to bind SQL parameters. It does not rediscover the primary key from the database on each call.

### Startup: Build the Identifier Mapping

Hibernate’s `SessionFactory` is the long-lived factory for sessions, its implementations of JPA’s `EntityManager`. When the factory is built, Hibernate reads the entity and identifier annotations and creates runtime metadata for each entity. An `EntityPersister` gives Hibernate the operations and mapping information for a given entity type.

For `@EmbeddedId`, the runtime identifier mapping is an `EmbeddedIdentifierMapping`: the id is one Java attribute that Hibernate can break into mapped parts. For `@IdClass`, it is a `NonAggregatedIdentifierMapping`: Hibernate must connect the key-class values used by lookup APIs to the individual identifier attributes stored on the entity. Hibernate validates mapping structure at startup; identifying the wrong business key is not a mapping error it can detect for you.

### Runtime: Resolve Identity Before Reading a Row

A persistence context is the set of managed objects and identity bookkeeping associated with one `EntityManager`. The following trace assumes an active transaction, ordinary `find()` calls without lock options, no usable second-level cache entry, and no prior load of this line. The second call deliberately uses a new Java key object.

```java
package com.example.fulfillment;

import jakarta.persistence.EntityManager;

public final class IdentityLookup {
    private final EntityManager entityManager;

    public IdentityLookup(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public boolean sameManagedInstance() {
        EmbeddedOrderLine first =
                entityManager.find(EmbeddedOrderLine.class, new OrderLineId(4100L, 1));
        EmbeddedOrderLine second =
                entityManager.find(EmbeddedOrderLine.class, new OrderLineId(4100L, 1));
        return first != null && first == second; // Same row and same persistence context.
    }
}
```

```mermaid
sequenceDiagram
    participant App as App
    participant Sess as Session
    participant Ctx as Context
    participant DB as Postgres
    App->>Sess: find 4100 / 1
    Sess->>Ctx: Look up entity key
    Ctx-->>Sess: Miss
    Sess->>DB: Select with two parameters
    DB-->>Sess: Return row
    Sess->>Ctx: Register managed line
    Sess-->>App: Return managed line
    App->>Sess: find 4100 / 1 again
    Sess->>Ctx: Look up entity key
    Ctx-->>Sess: Hit
    Sess-->>App: Return same instance
```

1. `App` calls `find()` on `Session` with `OrderLineId(4100L, 1)`. The entity class tells Hibernate which identifier mapping to use.
2. `Session` looks up the entity key in `Context`. The key accounts for the entity type as well as the identifier values, so an unrelated entity does not collide merely because it uses the same numbers.
3. `Context` reports a miss because it does not yet manage that order line.
4. `Session` selects from `Postgres`. Hibernate breaks the key into its two column values and binds them as separate JDBC parameters; JDBC is Java’s database access interface.
5. `Postgres` returns the row if it exists. Both values must match; one is not a fallback for the other.
6. `Session` registers the managed line in `Context` as part of loading it. Hibernate populates the entity from the result and retains the identity so later work can refer to the same object.
7. `Session` returns the managed line to `App`. If no row is found, this plain `find()` returns `null` instead.
8. `App` calls `find()` again with a distinct `OrderLineId` object that contains the same two values.
9. `Session` looks up the entity key in `Context` again. It is a lookup by identity, not by the memory address of the new id object.
10. `Context` reports a hit because the first call registered that line.
11. `Session` returns the same managed instance to `App` without a second select in this trace.

In Hibernate, `SessionImpl` implements the session operations, and `DefaultLoadEventListener` handles the normal entity-load event. Hibernate uses an `EntityKey` for the persistence-context lookup. `StatefulPersistenceContext` maintains identity bookkeeping keyed by `EntityKey`, which combines the entity mapping’s identity with the identifier. Hibernate can use identifier-type equality and hashing when comparing those keys. Do not assume every internal lookup literally invokes your id class’s `equals()`; implement the value contract anyway for JPA and for your own Java code.

On a miss that needs SQL, Hibernate’s loading machinery builds or uses a select for the entity and binds the key parts through JDBC. This is the equivalent SQL for the example; Hibernate chooses the actual column order and aliases.

```sql
SELECT order_id, line_no, sku, quantity
FROM order_line
WHERE order_id = 4100 AND line_no = 1;
```

PostgreSQL can satisfy this predicate using the primary-key index. It may choose another plan, for example a sequential scan on a tiny table. One identifier object does not mean one JDBC parameter or one serialized column. Hibernate applies the mapping to produce two values the database can compare individually.

The session lookup, SQL execution through JDBC, and materialization happen synchronously on the thread calling `find()`. The database does its own work while that caller waits. A session is not a shared, thread-safe identity map. Two requests with separate sessions may load the same key into different Java objects even though the database still has exactly one row.

### See It Yourself

Apply the schema, map only `EmbeddedOrderLine` and its identifier for the experiment, and insert a fixture:

```sql
INSERT INTO order_line (order_id, line_no, sku, quantity)
VALUES (4100, 1, 'GASKET-80', 3);
```

Enable these log levels in a local `application.yml`:

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Start a new transaction with an empty persistence context, then call `sameManagedInstance()`. Look for one select and two identifier parameter bindings. Set a breakpoint in `DefaultLoadEventListener` to observe the two load attempts, or in `StatefulPersistenceContext.getEntity()` to inspect an `EntityKey` during lookup. Repeat from a fresh persistence context to observe the select again. Turn off bind tracing outside the experiment; values in query parameters can be sensitive, and logging them adds work to every traced query.

**Key points**
- Hibernate builds identifier metadata at startup, not on each lookup.
- The persistence context resolves identity by entity mapping and key value.
- A SQL lookup binds the individual key columns, not a serialized Java id.
- The same Java instance is guaranteed within the persistence context, not across sessions.

## Design for Retries and Load

A retry is where a composite key proves its value. If two imports receive the same line, checking for it before inserting does not make the insert safe. Both transactions can observe “missing” before either commits. The database’s unique constraint is the authority because it coordinates competing writes to the same pair.

```mermaid
sequenceDiagram
    participant A as Import A
    participant B as Import B
    participant DB as Postgres
    A->>DB: Insert 4100 / 1
    DB-->>A: Insert pending commit
    B->>DB: Insert 4100 / 1 with DO NOTHING at Read Committed
    A->>DB: Commit
    DB-->>B: Skip duplicate row
```

1. `Import A` inserts `(4100, 1)` into `Postgres` but does not commit yet.
2. `Postgres` reports that the insert succeeded to `Import A`. Its row is still uncommitted.
3. At Read Committed, `Import B` attempts the same insert with `ON CONFLICT DO NOTHING`. `Postgres` may have to wait for the first transaction to resolve; the rule does not promise a nonblocking write.
4. `Import A` commits. The first copy is now committed.
5. `Postgres` skips the duplicate row for `Import B`. If `Import A` had rolled back instead, `Import B` could insert the row.

Here are the two approaches as separate SQL alternatives. The first read does not reserve a missing pair. The second statement tells PostgreSQL what to do if that specific pair is already present.

```sql
-- Wrong concurrency strategy: a missing result is not a reservation.
SELECT 1 FROM order_line WHERE order_id = 4100 AND line_no = 1;
INSERT INTO order_line (order_id, line_no, sku, quantity)
VALUES (4100, 1, 'GASKET-80', 3);
```

```sql
-- Right for exact replays: leave the committed row unchanged.
INSERT INTO order_line (order_id, line_no, sku, quantity)
VALUES (4100, 1, 'GASKET-80', 3)
ON CONFLICT (order_id, line_no) DO NOTHING;
```

Use `DO NOTHING` only if keeping the first accepted payload is correct. A row with the same key and `quantity = 8` is not necessarily an exact replay of the row with `quantity = 3`. If differing payloads must be rejected or reconciled, check that rule explicitly. Likewise, a JPA `persist()` call is not a conflict rule: the insert can be deferred until flush, when Hibernate sends pending changes to the database. After a PostgreSQL statement error, do not catch the duplicate exception and assume the same transaction is usable. Roll back the failed transaction or use an explicit conflict strategy.

Under load, long import transactions can hold up other writers contending for the same key. Keep transactions short, and if workers routinely touch overlapping sets of keys, process those keys in a consistent order to reduce the chance of deadlocks, where transactions wait on one another in a cycle. A key provides correctness under concurrency; it does not give you unlimited throughput for repeated writes to one row.

### Index for the Queries You Actually Run

Column order does not change which pairs are unique, but it does affect how a B-tree index, an ordered index, serves queries. The primary key `(order_id, line_no)` fits the common request to list lines for one order in line-number order. It is generally a poorer starting point for queries by `line_no` alone. Measure the queries that run in production before adding an index; every secondary index takes storage and work to maintain during writes.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT line_no, sku, quantity
FROM order_line
WHERE order_id = 4100
ORDER BY line_no;
```

`EXPLAIN` shows the plan PostgreSQL selected; `ANALYZE` runs the query, and `BUFFERS` reports buffer activity. Run this against representative data. An index adds little value to a test with one order and three rows, and a sequential scan there is not evidence that the key is in the wrong order.

**Key points**
- A duplicate check before an insert does not make concurrent imports safe.
- A conflict rule must encode what a repeated key means for your data.
- Put a commonly filtered leading column first when the schema and workload allow it.
- Keep hot-key transactions short and measure plans using representative data.

## What a Composite Primary Key Is NOT

```mermaid
flowchart TD
    A["Choose the identity contract"]
    B["Primary key is the stable pair"]
    C["Generated key plus unique pair"]
    D["Display position is ordinary data"]
    A -->|"Pair identifies the row"| B
    A -->|"References need a handle independent of the pair"| C
    A -->|"Position can change"| D
```

1. `Choose the identity contract` asks which values callers can safely use to refer to a row over its lifetime.
2. If `Pair identifies the row`, choose `Primary key is the stable pair`. All foreign keys to it must carry both parts.
3. If `References need a handle independent of the pair`, choose `Generated key plus unique pair`. The generated value identifies the row; the unique constraint still protects the business rule.
4. If `Position can change`, treat it as `Display position is ordinary data`. Changing where a line appears should not invalidate existing references.

### Not the Same as a Unique Constraint

A unique constraint can protect the same pair without making it the row’s primary identifier. A surrogate key is a generated value whose job is to identify the row, independent of business meaning. The following alternative keeps the import rule and gives dependent tables a single-column reference. It is a different entity mapping, not another table required by the composite examples.

```sql
CREATE TABLE order_line_with_handle (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id bigint NOT NULL,
    line_no integer NOT NULL CHECK (line_no > 0),
    sku varchar(80) NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    CONSTRAINT order_line_with_handle_pair_uk UNIQUE (order_id, line_no)
);
```

With this design, primary-key lookup takes `id`; lookup by the warehouse pair is a separate query. You also maintain two unique indexes on the parent table, one for `id` and one for the pair. That cost can be worth paying when many dependent tables would otherwise repeat a wide key or when the business identifier has to be correctable.

### Not a Field You Can Update In Place

Do not mutate the primary key of a managed JPA entity. JPA does not define the result of doing so. Changing the value can leave Hibernate’s identity bookkeeping inconsistent with the entity, and references elsewhere still identify the previous key. A database feature that cascades key updates does not repair a Java persistence context that already holds the old identity.

If a reorder only changes presentation, update a non-key column such as `display_position`. If a correction really changes the business identity, design that operation explicitly. For example, with a surrogate key, changing the business pair can leave references on the same generated identifier while still enforcing uniqueness of the corrected pair.

### Not an Association Mapping

An association is a Java reference from one entity to another. `@EmbeddedId` and `@IdClass` describe identity; neither turns an `orderId` field into an `Order` object, chooses a fetch policy, or adds a database foreign key to an existing schema.

If an order line already has a mapped association to an order and that association supplies `orderId`, JPA’s `@MapsId` can declare that the association and the identifier share that part of the key. That is *derived identity*: part of the dependent entity’s identity comes from another entity’s identifier. Use it only when you need the association in the model. For an import that only needs the warehouse’s numeric order reference, scalar key parts are sufficient.

**Key points**
- A surrogate primary key and a unique business pair can coexist.
- Never change the primary key of a managed entity.
- An identifier mapping does not by itself map an association.

## Putting It All Together

For this warehouse, the pair is stable, two narrow numeric columns are easy to pass around, and callers already know both values. Use `@EmbeddedId` to give that pair a name and make it the repository’s identifier type. Keep the schema constraint even if validation elsewhere already checks the pair. The two checks serve different purposes: application code can explain an invalid request, while the database can enforce uniqueness when requests arrive together.

```java
package com.example.fulfillment;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface OrderLineRepository
        extends JpaRepository<EmbeddedOrderLine, OrderLineId> {

    @Query("""
            select line from EmbeddedOrderLine line
            where line.id.orderId = :orderId
            order by line.id.lineNo
            """)
    List<EmbeddedOrderLine> findAllForOrder(@Param("orderId") long orderId);
}
```

```java
package com.example.fulfillment;

import java.util.List;
import java.util.Optional;
import org.springframework.stereotype.Service;

@Service
public class OrderLineQueries {
    private final OrderLineRepository repository;

    public OrderLineQueries(OrderLineRepository repository) {
        this.repository = repository;
    }

    public Optional<EmbeddedOrderLine> findLine(long orderId, int lineNo) {
        return repository.findById(new OrderLineId(orderId, lineNo));
    }

    public List<EmbeddedOrderLine> listLines(long orderId) {
        return repository.findAllForOrder(orderId);
    }
}
```

```mermaid
flowchart TD
    A["OrderLineQueries"]
    B["findById with OrderLineId"]
    C["findAllForOrder with orderId"]
    D["One line or none"]
    E["Lines sorted by line number"]
    A -->|"Lookup one line"| B
    A -->|"List an order"| C
    B --> D
    C --> E
```

1. `OrderLineQueries` receives a lookup for one line and calls `findById with OrderLineId`. It supplies both parts of the identity.
2. For `List an order`, `OrderLineQueries` calls `findAllForOrder with orderId`. This is a query over part of the key, not a lookup by identity.
3. `findById with OrderLineId` returns `One line or none` as an `Optional` because the pair uniquely identifies a row.
4. `findAllForOrder with orderId` returns `Lines sorted by line number` because the JPQL orders the matches by `line.id.lineNo`. An order with no matches gets an empty list.

Test the design against PostgreSQL with lines `(4100, 1)`, `(4100, 2)`, and `(4200, 1)`. Look up the first and third keys and verify that they retrieve different lines. List order `4100` and verify that it returns only its two lines, in order. Test that an adjustment to `(4100, 3)` fails even though order `4100` has other lines, and flush the write so the test actually exercises the database constraint. Test the chosen replay policy with two transactions, not just two sequential calls to a repository.

If you later decide to use `@IdClass` against the same table, change the repository’s entity and identifier types and query `line.orderId` and `line.lineNo` directly. That change is about how Java expresses identity; it does not require changing the key columns. Evaluate schema changes separately based on business identity, foreign-key requirements, and query workload.

**Key points**
- Use a typed identifier for exact lookup and a separate query for a subset of the key.
- Test exact lookup, partial-key queries, foreign keys, and duplicate handling separately.
- Choose the schema from the business identity rule, then choose the Java mapping that expresses it clearly.
