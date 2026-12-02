# @MappedSuperclass and Auditing Fields

Your order table has a `created_at` column, but the shipment table does not. Both tables answer customer-support questions, and both need to tell you when a row first appeared and when the application last changed it. You add the missing columns, then discover that each Java class sets them differently.

You move the fields into a plain Java parent class. The getters now look the same, but Hibernate, the library that maps your Java objects to database rows, still does not write either field. Java inheritance lets a child class use its parent's state and behavior; it does not tell Hibernate how to store that state.

Making the parent an entity would solve a different problem. An entity is a Java type that Hibernate manages as persistent data and that you can use as a query target. Orders and shipments are separate entities with separate identities. You do not need a new type that queries across both.

Instead, you mark the parent with `@MappedSuperclass` and put Hibernate's timestamp annotations on its fields. `PurchaseOrder` and `Shipment` each keep their own table. Both acquire the same column mappings and timestamp-generation rules, without declaring those rules twice.

**A mapped superclass is a non-entity parent class whose persistent field or property mappings are inherited by its entity subclasses.**

## Share the Mapping, Not the Entity

A mapping tells Hibernate which part of a Java object corresponds to which part of a database row. A mapped superclass shares those instructions. It does not share rows: order `42` and shipment `42` can both exist because each identifier belongs to a different entity.

Start with two precise meanings. `createdAt` records the time Hibernate generated for the insert. `updatedAt` records the time Hibernate generated for the insert or the most recent entity update. Setting both on insert gives every new row a non-null `updated_at` and avoids a special case for rows that have never changed.

```mermaid
flowchart TD
    Base["AuditFields mappings"] --> Order["PurchaseOrder entity"]
    Base --> Shipment["Shipment entity"]
    Order --> Orders["purchase_orders table"]
    Shipment --> Shipments["shipments table"]
```
1. `AuditFields mappings` supplies the Java fields and the instructions for storing them. It is not a table or an entity.
2. `PurchaseOrder entity` inherits those instructions. Its own identifier and status mapping still belong to `PurchaseOrder`.
3. `Shipment entity` independently inherits the same instructions. It defines its own identifier and tracking number.
4. `purchase_orders table` holds each order's own timestamp values alongside its order-specific columns.
5. `shipments table` holds each shipment's own timestamp values. No join to `purchase_orders` or to a parent table is needed to read them.

The useful distinction is between a shared **mapping policy** and a shared **business type**. These two entities agree on how row timestamps work. They do not agree on what the rows mean or what operations you can perform on them. A mapped superclass lets you share the former without implying the latter.

That convenience is also a commitment. Adding a field to the parent changes the mapping of every entity that inherits it. Before moving a field up, ask whether every child should use the same clock, column semantics, and write rules. If only orders should track when a customer approved them, `approvedAt` belongs on `PurchaseOrder`, not on `AuditFields`.

**Key points**
- A mapped superclass shares mapping instructions, not rows or query targets.
- The inherited columns live in each entity's own table in this design.
- Put a field in the parent only when its meaning and write rules are shared.

## Map and Write the Timestamps

The narrow example uses Spring Boot's `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver, `org.postgresql:postgresql`. Put the Java files in `com.example.audit` under your application's component and entity scan. The imports make the portability boundary visible: the mapping annotations come from Jakarta Persistence, while the timestamp generators come from Hibernate.

```java
package com.example.audit;

import java.time.Instant;

import jakarta.persistence.Access;
import jakarta.persistence.AccessType;
import jakarta.persistence.Column;
import jakarta.persistence.MappedSuperclass;
import org.hibernate.annotations.CreationTimestamp;
import org.hibernate.annotations.UpdateTimestamp;

@MappedSuperclass
@Access(AccessType.FIELD)
public abstract class AuditFields {

    @CreationTimestamp
    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @UpdateTimestamp
    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    protected AuditFields() {
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    public Instant getUpdatedAt() {
        return updatedAt;
    }
}
```

`@Access(AccessType.FIELD)` tells Hibernate to read and write the fields directly. That is why the timestamps can be private and do not need setters. `Instant` represents a point on the timeline rather than a local date and time whose meaning depends on a time zone.

`@CreationTimestamp` generates a value for the insert. `@UpdateTimestamp` generates a value for the insert **and** for entity updates. Both use the Java virtual machine's clock by default. Neither annotation makes a Java getter recompute the value when you call it.

`updatable = false` excludes `created_at` from the `SET` list in Hibernate-generated entity updates. It does not exclude it from the insert. The creation generator and the column setting have different jobs: one supplies the insert value; the other prevents ordinary ORM updates from writing that column. `nullable = false` declares the mapping's nullability; enforce the same rule with `NOT NULL` in the actual schema.

```java
package com.example.audit;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder extends AuditFields {

    @Id
    private Long id;

    @Column(nullable = false, length = 32)
    private String status;

    protected PurchaseOrder() {
    }

    public PurchaseOrder(long id) {
        this.id = id;
        this.status = "PENDING";
    }

    public void confirm() {
        if (!"PENDING".equals(status)) {
            throw new IllegalStateException("Only a pending order can be confirmed");
        }
        status = "CONFIRMED";
    }
}
```

```java
package com.example.audit;

import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "shipments")
public class Shipment extends AuditFields {

    @Id
    private Long id;

    @Column(name = "tracking_number", nullable = false, length = 64)
    private String trackingNumber;

    protected Shipment() {
    }

    public Shipment(long id, String trackingNumber) {
        this.id = id;
        this.trackingNumber = Objects.requireNonNull(trackingNumber);
    }
}
```

Both entities use assigned identifiers to keep the example focused on timestamps. The following PostgreSQL schema is enough for the mappings. There are deliberately no timestamp defaults: in this version Hibernate supplies both values. Apply the schema before starting the application.

```sql
create table purchase_orders (
    id bigint primary key,
    status varchar(32) not null,
    created_at timestamp with time zone not null,
    updated_at timestamp with time zone not null
);

create table shipments (
    id bigint primary key,
    tracking_number varchar(64) not null,
    created_at timestamp with time zone not null,
    updated_at timestamp with time zone not null
);
```

Use validation so a missing inherited column fails at startup rather than on the next write. Validation checks the mapping against the schema; it does not apply a migration or prove that your backfill is correct.

```yaml
spring:
  jpa:
    hibernate:
      ddl-auto: validate
```

A persistence context is Hibernate's set of managed objects for a unit of work. A managed object is one Hibernate tracks for changes. The `EntityManager` is the Jakarta Persistence interface you use to put objects into that context or load them from it. This service returns timestamps only after an explicit **flush**, which sends pending changes to the database without committing the transaction.

```java
package com.example.audit;

import java.time.Instant;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderWrites {

    private final EntityManager entityManager;

    public OrderWrites(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public RowTimes create(long orderId) {
        PurchaseOrder order = new PurchaseOrder(orderId);
        entityManager.persist(order);
        entityManager.flush(); // Generate and bind the insert timestamps.
        return timesOf(order);
    }

    @Transactional
    public RowTimes confirm(long orderId) {
        PurchaseOrder order = entityManager.find(PurchaseOrder.class, orderId);
        if (order == null) {
            throw new IllegalArgumentException("Unknown order: " + orderId);
        }
        order.confirm();
        entityManager.flush(); // Send the entity update before reading its timestamp.
        return timesOf(order);
    }

    private static RowTimes timesOf(PurchaseOrder order) {
        return new RowTimes(order.getCreatedAt(), order.getUpdatedAt());
    }

    public record RowTimes(Instant createdAt, Instant updatedAt) {
    }
}
```

Call these methods through the Spring-managed service so the transaction advice runs. The explicit flushes make the return-value timing visible. If a write method does not need its timestamps or a database result before returning, normally omit the explicit flush and let Hibernate flush before transaction commit. A flush can process other pending changes in the same context, not just this order.

```mermaid
flowchart LR
    Create["OrderWrites.create"] --> Persist["Persist new order"]
    Persist --> Insert["Flush insert with both times"]
    Confirm["OrderWrites.confirm"] --> Change["Load and change order"]
    Change --> Update["Flush update with updated_at"]
```
1. `OrderWrites.create` constructs a pending order inside a transaction.
2. `Persist new order` registers it as managed and schedules an insert. With these assigned identifiers, the service need not send that insert to obtain an identifier.
3. `Flush insert with both times` executes the pending insert. Hibernate supplies both timestamps, so the service can return the generated values from the object.
4. `OrderWrites.confirm` starts the separate update path for an existing order.
5. `Load and change order` obtains a managed object and changes its state from `PENDING` to `CONFIRMED`. There is no need to call `persist()` again.
6. `Flush update with updated_at` sends the changed status and the generated update timestamp. The statement does not assign `created_at`.

**Key points**
- `@CreationTimestamp` generates on insert; `@UpdateTimestamp` generates on insert and entity update.
- `updatable = false` changes generated update SQL; it does not make a column immutable.
- Read the generated value after the write has run, not immediately after changing a business field.

## Under the Hood

The annotations do work at two different times. At startup Hibernate builds reusable descriptions of what it can write. At runtime it uses those descriptions to decide what to write for a particular object. Keeping those phases separate explains why the two entity types share generation rules while each row stores its own timestamps. Independently generated timestamps can still be equal.

At startup, Spring's `LocalContainerEntityManagerFactoryBean` bootstraps the Jakarta Persistence `EntityManagerFactory`. Hibernate builds mapping metadata for the persistence unit, the collection of entity mappings managed by that factory. For `PurchaseOrder`, it includes the fields inherited from `AuditFields`, assigns the inherited columns to `purchase_orders`, and records that `created_at` can be inserted but not updated. It builds the corresponding mapping for `Shipment` with `shipments` as the table. No entity descriptor for querying `AuditFields` is created.

Hibernate represents an entity's runtime mapping with an `EntityPersister`. For both timestamp annotations Hibernate uses `CurrentTimestampGeneration`, which records when generation should occur and, for the default VM source, generates the value in Java before the SQL statement executes. Startup prepares those rules; it does not generate a timestamp to reuse for future orders.

```mermaid
sequenceDiagram
    participant App as Service
    participant Order as Managed order
    participant Ctx as Session
    participant Queue as ActionQueue
    participant Action as Queued entity action
    participant Write as Entity mutation machinery
    participant Gen as CurrentTimestampGeneration
    participant DB as PostgreSQL
    App->>Ctx: persist order
    Ctx->>Queue: Schedule insert action
    App->>Ctx: flush
    Ctx->>Queue: Run queued actions
    Queue->>Action: Execute insert action
    Action->>Write: Delegate insert
    Write->>Gen: Generate createdAt and updatedAt
    Write->>DB: Execute INSERT with bound values via JDBC
    Ctx-->>App: Flush returns
    Note over App,DB: Confirmation runs in a separate transaction
    App->>Ctx: find order by ID
    Ctx-->>App: Return managed order
    App->>Order: confirm() changes status in memory
    App->>Ctx: flush
    Ctx->>Ctx: Dirty-check the managed order
    Ctx->>Queue: Schedule update action
    Ctx->>Queue: Run queued actions
    Queue->>Action: Execute update action
    Action->>Write: Delegate update
    Write->>Gen: Generate updatedAt
    Write->>DB: Execute UPDATE without created_at in SET via JDBC
```
1. `Service` calls `persist` through `EntityManager`. Hibernate's `Session` tracks the new order and associates it with its entity type and identifier.
2. `Session` puts the insert action in `ActionQueue`, so Hibernate can order SQL work at flush.
3. `Service` calls `flush` so the generated values are available before it constructs its return value.
4. `Session` tells `ActionQueue` to run the pending actions. The insert action delegates the write to Hibernate's entity mutation machinery.
5. The insert machinery invokes `CurrentTimestampGeneration` for both timestamp fields and puts the generated values into the state it is writing and into the Java object.
6. The mutation machinery binds the values as JDBC parameters and executes the `INSERT` against PostgreSQL.
7. In the next transaction, `Service` calls `find` through `Session`, which loads the order if it is not already managed. The subsequent Java call to `confirm()` changes the managed object's status, not the database row.
8. `Service` calls `flush` again. Hibernate examines the managed entity for changes.
9. `Session` detects the changed status, then schedules and executes the update through `ActionQueue`. An unchanged order would not need this update just because it has a timestamp field.
10. The update machinery calls `CurrentTimestampGeneration` for `updatedAt`. Generation for `createdAt` does not run on update.
11. The update reaches `PostgreSQL` with `status` and `updated_at` in the `SET` list. The insert-only mapping keeps `created_at` out of that list.

In the update path, `DefaultFlushEntityEventListener` participates in deciding whether to schedule an entity update. In the ordinary snapshot-based path, Hibernate compares the current mapped values with the loaded state kept for the entity in an `EntityEntry`. That comparison is **dirty checking**: determining which persistent state changed. In this example, changing `status` is the reason to issue the update. `@UpdateTimestamp` participates once an update is due; it is not a clock ticking in the persistence context.

With the default VM source, the timestamp is generated on the application thread performing the write. In this blocking Spring service, that is the thread running the transactional method. There is no timestamp worker or scheduled database job. PostgreSQL receives a value, not a request to choose one, and it does not know the value came from an annotation. The future transaction commit is a separate operation: a successful flush can still be followed by rollback.

### See It Yourself

Add these logger levels to `application.yml` in a local environment. SQL logging shows the statement shape; bind logging shows the timestamp values sent to PostgreSQL. Bind logs can expose business data, so do not leave them enabled on a production workload.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Call `create(42)` and then `confirm(42)` in separate committed transactions against a fresh schema. Set a breakpoint in `CurrentTimestampGeneration.generate` to see VM generation in the write path, or in `EntityInsertAction.execute` and `EntityUpdateAction.execute` to distinguish the queued actions. In the insert log, look for both timestamp columns. In the update log, look for `updated_at` and the absence of `created_at` in `SET`. Do not depend on a particular parameter order.

```sql
select id, status, created_at, updated_at
from purchase_orders
where id = 42;
```

Run the query after each commit. Compare the persisted `created_at` before and after confirmation; it should be unchanged. Do not require `updated_at` to be strictly larger in a test that performs adjacent writes with an uncontrolled clock. Timestamp resolution and database storage precision can cause distinct writes to store equal values.

**Key points**
- The factory builds inherited mapping and generation rules at startup; the session applies them to individual objects at runtime.
- The persistence context tracks state, dirty checking decides whether to update, and `ActionQueue` orders pending writes.
- SQL and bind logs distinguish omitted columns, application-generated values, and database expressions.
- Flush executes SQL; commit determines whether the write survives.

## Choose Who Owns the Clock

Decide which writer is responsible for timestamping the row. If every write goes through managed Hibernate entities, the VM default keeps the SQL straightforward: the timestamp is another bound parameter. But VM time comes from the application host. Two hosts with different clocks can write values that disagree with the order in which their transactions commit.

A database-generated timestamp uses the database's clock instead. For an entity mapping, Hibernate supports this through `source = SourceType.DB`. That changes where Hibernate's entity write gets the value; it does not add a schema default or install a trigger, which is a database action that runs in response to a row operation. Here is an alternative parent mapping, not an extra parent for the existing entities:

```java
package com.example.audit;

import java.time.Instant;

import jakarta.persistence.Access;
import jakarta.persistence.AccessType;
import jakarta.persistence.Column;
import jakarta.persistence.MappedSuperclass;
import org.hibernate.annotations.CreationTimestamp;
import org.hibernate.annotations.SourceType;
import org.hibernate.annotations.UpdateTimestamp;

@MappedSuperclass
@Access(AccessType.FIELD)
public abstract class DatabaseAuditFields {

    @CreationTimestamp(source = SourceType.DB)
    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @UpdateTimestamp(source = SourceType.DB) // Use the database clock for entity writes.
    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    protected DatabaseAuditFields() {
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    public Instant getUpdatedAt() {
        return updatedAt;
    }
}
```

With this mapping, Hibernate uses a database current-timestamp expression in the mutation instead of binding a Java-generated time. It then obtains the generated values for the managed entity. Inspect the SQL for the retrieval strategy rather than assuming an extra select for every write or assuming it is always free. If your database write path changes, measure it with the same driver and batching settings you use in production.

PostgreSQL's `CURRENT_TIMESTAMP` represents the start of the current transaction, not the wall-clock time when each statement runs. A long transaction can therefore write a timestamp earlier than one written by a shorter transaction that already committed. A single database clock removes disagreement between application hosts; it does not turn row timestamps into a commit sequence.

```mermaid
flowchart TD
    Writers["Who can write the row"] --> Entity["All writes use Hibernate entity timestamp generation"]
    Writers --> Bypass["At least one write bypasses entity timestamp generation"]
    Entity --> Clock["Choose VM or database clock"]
    Bypass --> Contract["Enforce one policy in the database"]
```
1. `Who can write the row` is the inventory you need before choosing a generation strategy. Include scheduled jobs, administrative scripts, and any other service with write access.
2. `All writes use Hibernate entity timestamp generation` means the annotations can cover every insert and update you intend to track, even if those writes come from several services or jobs.
3. `At least one write bypasses entity timestamp generation` applies even if a direct SQL job is the only writer. Changing the clock source in a Hibernate annotation does not cover that write.
4. `Choose VM or database clock` is the decision for managed writes: bind a Java value or use a database expression and retrieve the result.
5. `Enforce one policy in the database` is the usual choice when all writers must obey the rule. Use database defaults for omitted insert values and triggers or appropriate write restrictions for update and immutability rules. Align the ORM mapping with that ownership rather than maintaining two independent generators.

A common bypass is a **bulk update**, a statement that updates a set of rows directly rather than loading and changing each entity. The first statement below changes only the status. It will not run `@UpdateTimestamp`. The second explicitly makes timestamping part of this SQL writer's contract. Run only the statement for the behavior you intend.

```sql
-- Wrong: this direct update leaves updated_at untouched.
update purchase_orders
set status = 'EXPIRED'
where status = 'PENDING' and created_at < current_timestamp - interval '30 days';

-- Right for a direct writer that owns its timestamp assignment.
update purchase_orders
set status = 'EXPIRED', updated_at = current_timestamp
where status = 'PENDING' and created_at < current_timestamp - interval '30 days';
```

Bulk Jakarta Persistence Query Language (JPQL) updates have the same bypass: they do not run the per-entity generation path. If you run one while matching entities are already managed, the objects can still have their old values. Use a separate persistence context for bulk work where practical. If you must clear the current context to discard stale objects, flush work you need to keep first; clearing also discards pending changes that have not been flushed.

Plan schema changes for every inheriting table. On a large live table, adding a required column and backfilling every row in one maintenance transaction can make normal writes wait on locks and create a spike in replication traffic. Add the columns in a compatible migration, arrange for active writers to populate them, backfill in bounded batches, and apply the non-null requirement after checking coverage. A backfill date is an estimate if no original creation time exists; document what it means.

Also resist indexing `updated_at` by default. An index on a frequently changed column has to be maintained on every such write. Add it for a measured query need, and do not use `updated_at > :lastSeen` alone as a lossless change feed. Equal timestamps and transactions committing out of timestamp order can both cause consumers to skip rows.

**Key points**
- VM generation is local to the application host; database generation is not commit-order tracking.
- Bulk JPQL and direct SQL bypass `@UpdateTimestamp`; give those writers an explicit policy.
- Coordinate the migration across all inheriting tables and every active writer.
- Index mutable timestamps for a query you actually run, not because the field exists.

## What Timestamp Auditing Is NOT

The word *auditing* can suggest guarantees these mappings do not provide. They record two values on the current row. Three boundaries are worth making explicit before other parts of the system start to rely on those values.

```mermaid
flowchart TD
    Times["Row timestamps"] --> Query["Not a parent query target"]
    Times --> Guard["Not a database write guard"]
    Times --> History["Not a change history"]
```
1. `Row timestamps` are the two current values stored in each entity's row.
2. `Not a parent query target` means that sharing the fields does not make `AuditFields` a type you can query across entity tables.
3. `Not a database write guard` means that the column setting limits Hibernate's generated entity updates, not every client that can issue SQL.
4. `Not a change history` means that an update replaces the previous `updated_at`; it does not preserve the previous row or who changed it.

### Not a Polymorphic Entity Hierarchy

A polymorphic entity query targets an entity root and can return its entity subtypes. A mapped superclass is not an entity root. In JPQL, `select a from AuditFields a` is invalid because `AuditFields` does not name an entity. Query a concrete entity and use the inherited property name, as in `select p from PurchaseOrder p order by p.createdAt`. If you only need an occasional cross-table report, an explicit SQL projection can serve that need without changing the entity model.

### Not Database-Enforced Immutability

The SQL below is a valid attempt against the example schema. A database role with sufficient write access can update the column. The operation also leaves `updated_at` alone because it bypasses the Hibernate generator.

```sql
-- A direct writer can change created_at despite updatable = false.
update purchase_orders
set created_at = current_timestamp - interval '1 day'
where id = 42;
```

If creation time must be immutable across writers, enforce that where the writes meet. For example, a database trigger can reject an update that changes `created_at`, including one issued by a job that has never heard of `AuditFields`. Restricting application roles to updating only permitted columns is another option when their responsibilities are narrow. In either case, plan a separate authorized path for correcting bad historical data.

### Not a Record of Who Changed What

`updatedAt` answers “What time did the current row get for its latest tracked write?” It cannot answer “Who confirmed this order?” or “What status did the order have at 10:15?” There is no actor or previous value in the mapping, and a deleted row cannot show its timestamps at all. Spring Data auditing can populate actor metadata, but fields on the current row still do not form a history. If the history is required, store separate change records with the actor and relevant state, and define how they are written and retained.

**Key points**
- Query the entity, not its mapped superclass.
- `updatable = false` governs ORM-generated entity updates, not PostgreSQL permissions.
- Two timestamps are current-row metadata, not an actor record or a change log.

## Putting It All Together

Keep the example's division of responsibility explicit: `AuditFields` owns the shared mapping, `PurchaseOrder` and `Shipment` own the business state, and Hibernate owns timestamp generation for managed writes. The database holds the resulting values and enforces nullability. If another writer is introduced, revisit the policy before giving that writer access.

```mermaid
flowchart LR
    Map["Shared timestamp mapping"] --> Schema["Columns on both tables"]
    Schema --> Insert["Insert sets both times"]
    Insert --> Update["Changed order keeps created_at"]
    Update --> Verify["Verify committed row"]
```
1. `Shared timestamp mapping` is declared once on `AuditFields`; the child classes keep their own identifiers and operations.
2. `Columns on both tables` are created by schema changes, with `NOT NULL` matching the example's insert policy.
3. `Insert sets both times` exercises both generator annotations.
4. `Changed order keeps created_at` exercises an actual update through `OrderWrites.confirm`, with `updated_at` generated and the creation column excluded.
5. `Verify committed row` means reading the database state after the transaction ends, not inferring what persisted from the Java object alone.

For an integration test, write through the Spring-managed service and re-read in a new transaction. A read from the same persistence context can return the object already held in memory, which proves less than loading the committed row. Compare the original and final `created_at` values as stored by PostgreSQL, rather than comparing a Java value with finer precision to the rounded or truncated stored value.

Verify the SQL contract as well as the data: insert includes both columns; a status change updates `updated_at` but not `created_at`; a flush with no changes does not issue a timestamp-only update. If the application has a bulk expiry job or a direct SQL writer, test that path separately. A passing managed-entity test says nothing about whether the other writer keeps timestamps current.

**Key points**
- Verify timestamp behavior on committed rows and inspect SQL when testing write rules.
- Test inserts, real updates, unchanged entities, and any bulk or external write path you support.
- Keep the parent small enough that a change to it is a policy decision for every child.
