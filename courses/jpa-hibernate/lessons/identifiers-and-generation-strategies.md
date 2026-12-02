# Identifiers and Generation Strategies

The checkout team used the customer's purchase reference as the order's database key. It worked until a customer corrected `PO-1042` to `PO-1402`. What looked like a one-field edit also meant changing the value that order lines used to point to their order.

The team gave each order a separate number that never changed. The database assigned it when the order was inserted. Corrections became simple updates, and the checkout endpoint, which usually wrote one order at a time, worked well.

Then the team added an overnight import. It asked Hibernate to send inserts in groups, but Hibernate still inserted each order separately: it needed the number returned by each insert before it could finish registering that order.

The team switched the import mapping to a PostgreSQL sequence, a database object that hands out numbers independently of inserting rows. Hibernate could get numbers first and send the inserts together later. The team also learned not to report success merely because the Java objects already had numbers: the database could still reject the writes.

**An entity identifier is the stable value that identifies a stored entity, and a generation strategy is the rule that decides who supplies that value and when.**

## Give Each Order a Stable Key

A primary key is a database constraint that requires a value to be unique and non-null for every row in a table. In Jakarta Persistence, often called JPA, an *entity* is a Java object mapped to stored data. `@Entity` marks the mapped class, and `@Id` marks the field or property that represents its identifier. In the mappings in this lesson, `@Id` sits on a field, so Hibernate reads and writes the fields directly.

```mermaid
flowchart LR
    Order["Purchase order"] --> Id["Internal ID"]
    Id --> Key["Primary key constraint"]
    Order --> Ref["Customer reference"]
    Line["Order line"] --> Id
```
1. **Purchase order** has an **Internal ID** that stays the same when the order's details change.
2. **Primary key constraint** makes the **Internal ID** non-null and unique in the order table.
3. **Purchase order** also has a **Customer reference**. A correction changes this field, not the **Internal ID**.
4. **Order line** points to the **Internal ID** through a foreign key, a database constraint that requires the referenced order to exist. Correcting the **Customer reference** does not change that link.

`@Id` does not ask Hibernate to invent a value. For example, suppose one partner sends orders with identifiers that it guarantees are permanent and unique within its feed. A separate table for that feed can use those identifiers directly. This is an *assigned identifier*: the caller supplies it before saving the entity.

`PartnerOrder.java` is a standalone mapping example:

```java
package com.example.idvariants;

import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "partner_order")
public class PartnerOrder {
    @Id
    @Column(name = "partner_order_id", length = 50)
    private String id;

    protected PartnerOrder() {}

    public PartnerOrder(String partnerOrderId) {
        this.id = Objects.requireNonNull(partnerOrderId); // Assigned by the caller.
    }
}
```

If a second partner starts sending its own `1042`, the premise no longer holds. You can give the table an internal identifier and enforce a separate uniqueness rule for the combination of partner and partner order ID. That is a better fit than treating a correctable or only locally unique value as the primary key.

For the generated numeric identifiers below, use `Long` rather than `long`. A new entity can then have `null` to express “no identifier assigned yet,” without giving `0` a special meaning. Once an entity has been made persistent, don't change its identifier. Change the fields that describe the order instead.

**Key points**
- `@Id` identifies the key; it does not generate it.
- Use an assigned identifier only when the caller already has a stable key with the right uniqueness scope.
- Leave a generated `Long` unset on new instances and keep it unchanged after assignment.

## Map the Generation Strategy

Add `@GeneratedValue` when you want the persistence provider, Hibernate in this lesson, to arrange identifier generation. The choice that matters most for inserts is whether Hibernate has the value **before** sending the insert or has to get it **from** the insert.

```mermaid
flowchart TD
    Mapping["Generated ID mapping"] --> Auto["AUTO"]
    Mapping --> Explicit["Explicit strategy"]
    Auto --> Resolved["Effective strategy"]
    Explicit --> Resolved
    Resolved --> Before["ID before INSERT"]
    Resolved --> During["ID from INSERT"]
```
1. **Generated ID mapping** can declare **AUTO**, which asks Hibernate to choose.
2. **Generated ID mapping** can instead name an **Explicit strategy**.
3. With **AUTO**, Hibernate uses the identifier type and its knowledge of the database to select an **Effective strategy**.
4. With an **Explicit strategy**, Hibernate builds the **Effective strategy** for the option you named.
5. An **Effective strategy** such as sequence, table, or UUID generation supplies the **ID before INSERT**.
6. An **Effective strategy** based on a database identity column gets the **ID from INSERT**.

### AUTO: Let Hibernate Choose

`@GeneratedValue` with no arguments means `GenerationType.AUTO`. For this `Long` mapping on PostgreSQL, Hibernate uses sequence-style generation. `AUTO` does not mean “use an identity column” or “whatever default the existing column has.” It is convenient for a prototype, but if you maintain the database schema yourself, an explicit strategy makes the expected database objects and insert timing easier to review.

```java
package com.example.idvariants;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "auto_order")
public class AutoOrder {
    @Id
    @GeneratedValue
    private Long id;

    public AutoOrder() {}
}
```

### IDENTITY: Let the Insert Produce the Number

An identity column is a database column that generates a value as part of inserting a row. `IDENTITY` fits an existing schema that uses identity columns and a workload that writes one order at a time. It is the wrong choice for this import **if the goal is Hibernate JDBC insert batching**. JDBC is Java's database access API; a JDBC batch lets Hibernate submit multiple executions of the same prepared SQL statement together. Hibernate does not batch inserts for these identity-generated entities.

```java
package com.example.identifiers;

import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "identity_order")
public class IdentityOrder {
    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY) // Needs the INSERT to get the ID.
    private Long id;

    @Column(name = "customer_reference", length = 80, nullable = false)
    private String customerReference;

    protected IdentityOrder() {}

    public IdentityOrder(String customerReference) {
        this.customerReference = Objects.requireNonNull(customerReference);
    }

    public Long id() {
        return id;
    }
}
```

### SEQUENCE: Get the Number Before the Insert

On PostgreSQL, `SEQUENCE` is the better fit for this numeric-key import. Hibernate can obtain identifiers ahead of inserts. It can also reserve a block and assign values from that block in memory rather than asking PostgreSQL for each new order.

```java
package com.example.identifiers;

import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.SequenceGenerator;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {
    @Id
    @SequenceGenerator(
            name = "purchase_order_ids",
            sequenceName = "purchase_order_seq",
            allocationSize = 50)
    @GeneratedValue(strategy = GenerationType.SEQUENCE, generator = "purchase_order_ids")
    private Long id;

    @Column(name = "customer_reference", length = 80, nullable = false)
    private String customerReference;

    protected PurchaseOrder() {}

    public PurchaseOrder(String customerReference) {
        this.customerReference = Objects.requireNonNull(customerReference);
    }

    public Long id() {
        return id;
    }
}
```

`purchase_order_ids` is the logical name that links the two annotations. `purchase_order_seq` is the actual database object. `allocationSize = 50` asks for allocation in blocks; it does not set the JDBC batch size. In the lab, the PostgreSQL sequence also has `INCREMENT BY 50`, matching the way Hibernate's default pooled optimizer interprets the values it fetches.

### TABLE: Store the Allocation State in a Row

`TABLE` uses a regular database table to track number allocation. One row can track the state for orders, and another can track it for a different entity type. Use it when you need numeric identifiers before insert but cannot use a database sequence. On PostgreSQL, don't add a table allocator without a reason: updating its allocation row adds work and creates a point of contention.

```java
package com.example.idvariants;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.TableGenerator;

@Entity
@Table(name = "table_order")
public class TableOrder {
    @Id
    @TableGenerator(
            name = "table_order_ids",
            table = "id_allocator",
            pkColumnName = "segment_name",
            valueColumnName = "segment_value",
            pkColumnValue = "table_order",
            allocationSize = 50)
    @GeneratedValue(strategy = GenerationType.TABLE, generator = "table_order_ids")
    private Long id;

    public TableOrder() {}
}
```

Here, `table_order` in `pkColumnValue` is the value identifying the allocator row. It happens to match the entity's table name, but those are two different things.

### UUID: Generate Without a Database Allocator

A UUID is a 128-bit identifier. With `GenerationType.UUID`, Hibernate generates the value in Java before inserting the row; its default is a random version 4 UUID. This avoids a database call to allocate each ID or block. If an offline client must know the identifier before Hibernate ever sees the order, have the client generate the UUID and map it as an *assigned* identifier instead.

```java
package com.example.idvariants;

import java.util.UUID;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "uuid_order")
public class UuidOrder {
    @Id
    @GeneratedValue(strategy = GenerationType.UUID)
    private UUID id;

    public UuidOrder() {}
}
```

### Custom: Generate a Value to Meet a Specific Contract

Suppose an existing integration requires the stored identifier to look like `ord_` followed by a UUID. Hibernate's `@IdGeneratorType` associates your annotation with a generator implementation. This is Hibernate-specific, not a portable JPA mapping. If the prefix is only for display, keep the ordinary UUID key and add the prefix when formatting it instead.

`PrefixedOrderId.java` defines the mapping annotation:

```java
package com.example.idvariants;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

import org.hibernate.annotations.IdGeneratorType;

@IdGeneratorType(PrefixedOrderIdGenerator.class)
@Retention(RetentionPolicy.RUNTIME)
@Target({ElementType.FIELD, ElementType.METHOD})
public @interface PrefixedOrderId {}
```

`PrefixedOrderIdGenerator.java` implements `BeforeExecutionGenerator`, the Hibernate contract for supplying a value before the corresponding SQL executes. It declares that it runs only for inserts.

```java
package com.example.idvariants;

import java.util.EnumSet;
import java.util.UUID;

import org.hibernate.engine.spi.SharedSessionContractImplementor;
import org.hibernate.generator.BeforeExecutionGenerator;
import org.hibernate.generator.EventType;

public class PrefixedOrderIdGenerator implements BeforeExecutionGenerator {
    @Override
    public String generate(
            SharedSessionContractImplementor session,
            Object owner,
            Object currentValue,
            EventType eventType) {
        return "ord_" + UUID.randomUUID();
    }

    @Override
    public EnumSet<EventType> getEventTypes() {
        return EnumSet.of(EventType.INSERT);
    }
}
```

`CustomOrder.java` applies the annotation directly to the identifier. No `@GeneratedValue` is needed. The column allows 40 characters: four for `ord_` and 36 for the UUID text.

```java
package com.example.idvariants;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "custom_order")
public class CustomOrder {
    @Id
    @PrefixedOrderId
    @Column(length = 40)
    private String id;

    public CustomOrder() {}
}
```

Don't write a custom generator that queries `MAX(id) + 1`. Two transactions can read the same maximum before either inserts. Use a database sequence for shared numeric allocation or a built-in UUID strategy when a numeric key isn't required. Even with random UUIDs, the database primary key is the final uniqueness check.

**Key points**
- `AUTO` delegates the choice; it is not another name for `IDENTITY`.
- `SEQUENCE`, `TABLE`, and `UUID` can supply identifiers before insert; `IDENTITY` gets them from the insert.
- Use a custom generator for a real storage contract, not for formatting or to replace a database sequence.

## Under the Hood

### What Hibernate Builds at Startup

Hibernate's `SessionFactory`, which implements JPA's `EntityManagerFactory`, is built once for the lab application. Hibernate reads the mappings and builds an `EntityPersister` for each entity type. A persister holds the metadata Hibernate needs to read and write instances of that type, including how to obtain and set its identifier. The mapping also determines the generator Hibernate will use. For `PurchaseOrder`, that is `SequenceStyleGenerator` configured with the sequence and an optimizer that keeps track of the current allocation.

At runtime, the injected `EntityManager` delegates to the Hibernate session associated with the transaction. A session holds a *persistence context*, which tracks managed entities, and an `ActionQueue`, which holds pending database work. Factory metadata is shared; the session and its pending work are not. In this example, generation, calls to JDBC, and flushing all run on the thread performing the transaction. Hibernate doesn't start an identifier worker to fill the pool in the background.

### SEQUENCE: Assign, Queue, Then Flush

A *flush* is when Hibernate executes pending SQL to bring the database into line with the changes tracked by the session. It's not a commit. The diagram shows an explicit `flush()` so you can see where the inserts move from queued work to SQL. In normal transaction settings, Hibernate also flushes pending work at commit.

```mermaid
sequenceDiagram
    participant Writer as Order writer
    participant Session as Session
    participant Gen as Sequence generator
    participant Queue as Action queue
    participant DB as PostgreSQL
    Writer->>Session: Persist order
    Session->>Gen: Generate ID
    opt Pool needs a refill
        Gen->>DB: Request next sequence value
        DB-->>Gen: Return source value
    end
    Gen-->>Session: Return order ID
    Session->>Queue: Queue insert
    Session-->>Writer: Return from persist
    Writer->>Session: Flush
    Session->>Queue: Execute pending inserts
    Queue->>DB: Insert rows with IDs
```
1. **Order writer** calls `EntityManager.persist(order)`. Hibernate's `SessionImpl` dispatches a persist event to `DefaultPersistEventListener`, which handles the new instance.
2. **Session** reaches the save logic in `AbstractSaveEventListener`. It sees a generator that runs before SQL execution and asks **Sequence generator**, the `SequenceStyleGenerator`, for an ID.
3. If the pool needs a refill, **Sequence generator** gets a source value from **PostgreSQL** using `nextval`. **PostgreSQL** returns the source value, and the optimizer uses it to establish a range. If there are still values in the pool, both database arrows are skipped.
4. **Sequence generator** returns an order ID to **Session**. Hibernate writes it to the entity's `id` field and associates the managed instance with a key in the persistence context. Hibernate represents that lookup key with `EntityKey`: it distinguishes an entity identity by its root mapped entity name and identifier, not by the numeric value alone.
5. **Session** puts an `EntityInsertAction` in **Action queue**. The ID is already known, so this simple insert can wait.
6. **Session** returns control to **Order writer**. `persist` returns `void`; `order.id()` reads the assigned value from the instance.
7. **Order writer** calls `flush()` on **Session**. `DefaultFlushEventListener` drives the flush, and **Session** executes the pending work in **Action queue**.
8. **Action queue** drives the inserts against **PostgreSQL**. The insert statements carry the IDs Hibernate already assigned. Compatible inserts can use a JDBC batch when batching is enabled.

An application restart can discard the unused part of an allocation. Another instance can reserve a different range while the first is still using its own. Neither case requires Hibernate to look at existing order rows to find the next ID.

### IDENTITY: Execute the Insert to Get the ID

An identity-generated identifier is an *on-execution* value: Hibernate needs the database operation to obtain it. The next trace is for an ordinary `persist` call with an active transaction, as in the lab.

```mermaid
sequenceDiagram
    participant Writer as Order writer
    participant Session as Session
    participant Insert as Identity insert
    participant DB as PostgreSQL
    Writer->>Session: Persist order in transaction
    Session->>Insert: Execute early insert
    Insert->>DB: Insert without supplied ID
    DB-->>Insert: Return generated ID
    Insert-->>Session: Register assigned ID
    Session-->>Writer: Return from persist
```
1. **Order writer** calls `persist` on **Session**. The listener sees that the database, not a before-execution generator, supplies the ID.
2. **Session** uses the action queue's early-insert path to execute **Identity insert**, an `EntityIdentityInsertAction`, rather than waiting for the writer's explicit flush.
3. **Identity insert** sends the row to **PostgreSQL** without an application-supplied ID. **PostgreSQL** generates it from the identity column and returns it through Hibernate's generated-value retrieval path. Getting the value does not inherently require a separate `SELECT`; that depends on the dialect and JDBC retrieval mechanism.
4. **Identity insert** writes the value onto the entity and registers the identity with **Session**. Hibernate now has the actual key it needs to track the order.
5. **Session** returns to **Order writer**. The ID is readable and the insert has run, but the transaction can still roll back.

This explains why simply reading `order.id()` after `persist` does not distinguish the two mappings. Both calls give the writer an ID in this lab. One has queued the insert; the other has already executed it.

For `TABLE`, Hibernate's `org.hibernate.id.enhanced.TableGenerator` obtains a block by reading and updating an allocator row. On PostgreSQL, the locking read serializes competing refills for the same row. Hibernate does the allocation in isolated work so that rolling back an order transaction does not undo a block reservation. With local JDBC transactions, this can need a separate connection while the order transaction already holds one. For the UUID and custom mappings, no allocator is called: the before-execution generator returns a value computed in Java.

### See It Yourself

Run the lab in the last section with `org.hibernate.SQL` at `DEBUG`. On the sequence path, look for a `nextval` query when the pool needs a source value. Set breakpoints in `org.hibernate.id.enhanced.SequenceStyleGenerator.generate` and at the writer's `flush()` call. At the second breakpoint, inspect the collected IDs: the Java values are already present before the flush sends the inserts.

For the identity path, set a breakpoint in `org.hibernate.action.internal.EntityIdentityInsertAction.execute`. The lab stops there inside `persist`, before reaching the writer's flush. To check actual JDBC batching, observe the driver's `executeBatch` calls in the sequence run. The number of SQL log lines is not a reliable count of JDBC batch submissions or network trips.

**Key points**
- Hibernate configures generators at startup and uses them when entity instances are persisted.
- A sequence-generated entity can have a real ID while its insert is still queued.
- In the active-transaction identity path, Hibernate executes the insert early to obtain the ID.

## Plan for Production Load

The cost of generating identifiers becomes visible when multiple imports run at once. Ask what the application must wait for: each order's insert, a sequence refill, or another transaction holding a lock on the table allocator.

```mermaid
flowchart LR
    Load["Concurrent order writers"] --> Identity["IDENTITY"]
    Load --> Sequence["Pooled SEQUENCE"]
    Load --> Table["TABLE"]
    Identity --> Insert["Each insert returns an ID"]
    Sequence --> Refill["Sequence call on refill"]
    Table --> Lock["Allocator row locked on refill"]
```
1. **Concurrent order writers** using **IDENTITY** take the **Each insert returns an ID** path. Each Hibernate insert needs its own generated result, so increasing the JDBC batch setting does not batch these inserts.
2. **Concurrent order writers** using **Pooled SEQUENCE** take the **Sequence call on refill** path. Most assignments can use numbers already reserved in the application, but refills still need the database.
3. **Concurrent order writers** using **TABLE** take the **Allocator row locked on refill** path. Refills for the same allocator row wait for one another. Under load, both lock waits and the extra demand on the connection pool can matter.

Keep three settings separate. `allocationSize` determines how Hibernate allocates sequence-backed IDs. `hibernate.jdbc.batch_size` limits how many compatible statement executions Hibernate groups into a JDBC batch. PostgreSQL's sequence `CACHE` controls database-side caching of sequence values. Raising one is not a substitute for configuring the others.

Match the sequence increment to the mapping in the schema migration. For the `PurchaseOrder` mapping in this lesson, these are alternatives for a **fresh** sequence, not commands to run together:

```sql
-- Wrong for allocationSize = 50 with the default pooled optimizer.
CREATE SEQUENCE purchase_order_seq AS bigint START WITH 1 INCREMENT BY 1;

-- Right for this mapping, in a fresh schema.
CREATE SEQUENCE purchase_order_seq AS bigint START WITH 1 INCREMENT BY 50;
```

A mismatch can fail application startup. Don't suppress the check to get a deployment out: a mismatched allocation rule can let writers use overlapping ranges. To change the increment on a live system, coordinate the database migration with the application rollout and account for values already reserved by running writers. Treat it as a change to a shared contract, not an isolated Java setting.

With random UUID keys, the cost moves elsewhere. PostgreSQL stores a `uuid` value in 16 bytes versus 8 for a `bigint`, before accounting for row or index overhead. That difference carries into tables that reference the key. Random values also spread inserts across the primary-key index instead of tending toward its newest end. If UUIDs solve a real coordination problem, those costs can be worth paying. For an application with one PostgreSQL database and a numeric-key import, a sequence is a simpler starting point.

Finally, bound the size of each import transaction. A JDBC batch size of 50 does not release managed objects from the persistence context every 50 orders. One transaction over the entire file can still retain a large number of entities and incur a large rollback. Let the caller split the file into manageable chunks and invoke a transactional writer once for each chunk. This trades all-or-nothing behavior for a smaller amount of work to retry on failure.

**Key points**
- JDBC batching, Hibernate identifier allocation, and PostgreSQL sequence caching are separate controls.
- Keep the sequence increment and Hibernate's pooled mapping in agreement.
- Bound transaction size as well as JDBC batch size; they solve different problems.

## What Identifier Generation Is NOT

```mermaid
flowchart LR
    Id["Generated order ID"] --> Gap["Not a gapless counter"]
    Id --> Commit["Not a commit receipt"]
    Id --> Retry["Not a retry key"]
```
1. **Generated order ID** is **Not a gapless counter**. The allocator can advance even if no order is ultimately stored for the value it handed out.
2. **Generated order ID** is **Not a commit receipt**. Hibernate can assign it before flush, or PostgreSQL can return it during an insert that still belongs to an uncommitted transaction.
3. **Generated order ID** is **Not a retry key**. A repeated request can create another order with a different, entirely valid identifier.

### Not a Gapless Counter

A rolled-back PostgreSQL transaction does not give a sequence value back. Run this in a disposable schema where `allocation_demo_seq` does not already exist:

```sql
CREATE SEQUENCE allocation_demo_seq START WITH 1;

BEGIN;
SELECT nextval('allocation_demo_seq'); -- Returns 1 for this fresh sequence.
ROLLBACK;

SELECT nextval('allocation_demo_seq'); -- Returns 2, not 1.
```

Unused pooled values can also leave gaps. Concurrent transactions can commit in a different order from the one in which they acquired their IDs. Don't use `MAX(id)` as a row count, or sort by ID and call the result commit order. If the business needs a gapless document number, design that as a separate business process with explicit rules for cancellations and failures.

### Not a Commit Receipt

An ID in a Java object proves only that some component assigned the value. A successful flush proves that the SQL executed so far succeeded, not that the transaction committed. The writer in the lab can read the IDs inside its method, but its caller receives them after commit only when that call starts and owns the transaction. If it joins an outer transaction, the outer transaction can still roll back. Don't send a confirmation from inside the write method merely because `order.id()` is non-null.

### Not a Retry Key

A retry key is a value the caller sends again when repeating the same logical request, for example after a timeout. Two attempts to insert an order can get distinct sequence values, so the primary key on `purchase_order` will accept both. To recognize the retry, enforce uniqueness on the request key itself. For a lab with one checkout system, a separate table could hold that key and the resulting order:

```sql
CREATE TABLE checkout_request (
    request_key uuid PRIMARY KEY, -- The caller reuses this key on retries.
    purchase_order_id bigint NOT NULL REFERENCES purchase_order (id)
);
```

Record the request key and its resulting order in the same transaction. Handle a repeated or competing key by returning the existing result rather than committing a second order. If keys are unique only within a customer or tenant, include that scope in the uniqueness rule.

**Key points**
- Gaps and out-of-order commits are normal with generated identifiers.
- A non-null ID proves assignment, not commit.
- Enforce retry uniqueness on a stable request key, not on a newly generated order ID.

## Putting It All Together

Run the same two orders through both mappings. The sequence writer collects the assigned IDs and flushes once for the chunk. The identity writer uses the same flush boundary, but its inserts have already happened. Keeping everything else the same makes the cost of the identifier choice visible.

```mermaid
flowchart LR
    Writer["Sequence writer"] --> Tx["One transaction"]
    Tx --> IDs["IDs assigned"]
    IDs --> Flush["Flush inserts"]
    Flush --> Commit["Commit transaction"]
    Commit --> Caller["Caller receives IDs"]
```
1. **Sequence writer** is called through the Spring bean that applies the transaction boundary. With no outer transaction, it starts **One transaction** for the chunk.
2. In **One transaction**, the writer persists each order. At **IDs assigned**, the writer can collect the identifiers without having sent their inserts.
3. At **Flush inserts**, Hibernate sends the queued SQL. The lab flushes once so you can put a breakpoint at this boundary.
4. At **Commit transaction**, Spring completes the transaction after the method body returns. A failure at flush or commit prevents a normal return to the caller.
5. **Caller receives IDs** only after successful commit in this lab, because the runner does not start an outer transaction.

Use a Java 25 Spring Boot 4.2.0 Maven application with `org.springframework.boot:spring-boot-starter-data-jpa`, the `org.postgresql:postgresql` runtime dependency, and the Spring Boot Maven plugin. Put `PurchaseOrder`, `IdentityOrder`, and the two classes below in `com.example.identifiers`. The standalone mappings in `com.example.idvariants` are outside the application package and are not scanned by this lab.

Apply `identifiers.sql` once to an empty PostgreSQL lab database:

```sql
CREATE SEQUENCE purchase_order_seq AS bigint
    START WITH 1 INCREMENT BY 50;

CREATE TABLE purchase_order (
    id bigint PRIMARY KEY,
    customer_reference varchar(80) NOT NULL
);

CREATE TABLE identity_order (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_reference varchar(80) NOT NULL
);
```

There is no default on `purchase_order.id`: Hibernate supplies the value explicitly. For `identity_order.id`, PostgreSQL supplies it. Use `application.yml` to validate the mappings against the schema and enable JDBC batching:

```yaml
spring:
  datasource:
    url: "${DB_URL:jdbc:postgresql://localhost:5432/identifier_lab}"
    username: "${DB_USER}"
    password: "${DB_PASSWORD}"
  jpa:
    hibernate:
      ddl-auto: validate
    properties:
      "hibernate.jdbc.batch_size": 50
logging:
  level:
    "org.hibernate.SQL": DEBUG
```

`OrderWriter.java` contains the two transaction boundaries:

```java
package com.example.identifiers;

import java.util.ArrayList;
import java.util.List;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderWriter {
    private final EntityManager entityManager;

    public OrderWriter(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public List<Long> writeSequenceChunk(List<String> references) {
        var ids = new ArrayList<Long>(references.size());
        for (String reference : references) {
            var order = new PurchaseOrder(reference);
            entityManager.persist(order);
            ids.add(order.id()); // The ID is assigned; the INSERT can wait.
        }
        entityManager.flush(); // One flush for the chunk, not one per order.
        return List.copyOf(ids);
    }

    @Transactional
    public List<Long> writeIdentityChunk(List<String> references) {
        var ids = new ArrayList<Long>(references.size());
        for (String reference : references) {
            var order = new IdentityOrder(reference);
            entityManager.persist(order); // This executes the INSERT to get the ID.
            ids.add(order.id());
        }
        entityManager.flush();
        return List.copyOf(ids);
    }
}
```

`IdentifierApplication.java` starts the application and runs both writes. The runner calls a separate Spring bean, so each call passes through the transaction boundary.

```java
package com.example.identifiers;

import java.util.List;

import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.stereotype.Component;

@SpringBootApplication
public class IdentifierApplication {
    public static void main(String[] args) {
        SpringApplication.run(IdentifierApplication.class, args);
    }
}

@Component
class IdentifierDemo implements CommandLineRunner {
    private final OrderWriter writer;

    IdentifierDemo(OrderWriter writer) {
        this.writer = writer;
    }

    @Override
    public void run(String... args) {
        var references = List.of("WEB-1042", "WEB-1043");
        System.out.println("Sequence IDs: " + writer.writeSequenceChunk(references));
        System.out.println("Identity IDs: " + writer.writeIdentityChunk(references));
    }
}
```

With `DB_USER` and `DB_PASSWORD` set for the application and the default local `identifier_lab` database already created, run:

```bash
psql -h localhost -U "$DB_USER" -d identifier_lab -v ON_ERROR_STOP=1 -f identifiers.sql
mvn spring-boot:run
```

Read the trace for *when the inserts run*, not for particular ID values. Then choose the mapping based on the workload you actually have. Keep `IDENTITY` if it fits a single-row write path and the existing schema. Choose a pooled `SEQUENCE` when PostgreSQL-backed imports need Hibernate to group inserts. Reach for UUIDs when writers need to generate identifiers independently, and for a custom generator only when the built-in choices cannot represent the stored key you need.

**Key points**
- Compare strategies using the same rows and transaction boundaries.
- For PostgreSQL numeric-key imports, pair a pooled sequence with a matching migration and explicit JDBC batching.
- Keep identifier assignment, SQL execution, and commit separate when reading a trace.
