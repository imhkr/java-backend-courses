# Joined and Table-per-Class

The payments team stores card payments and wire transfers in one table. Every payment has an amount and a creation time. Card payments also have a processor reference, and wire transfers have a bank reference. The table lets either reference be null, so a migration accidentally inserts a wire transfer without the reference that reconciliation needs.

You can fix the validation without changing the table. But the team also wants the database to reject invalid rows, and it wants an operations screen that lists the newest payments without asking the reader to pick a payment type first.

One design puts the shared fields in a `payment` table and makes each type's reference mandatory in a separate table. The other gives cards and wires complete tables of their own. Both let the Java application treat cards and wires as payments. They make the database do different work to support that view.

That difference matters when the screen reads across all payments, when another table needs to reference any payment, and when a new payment type arrives. Start with those operations rather than the shape of the Java classes.

**An inheritance mapping tells Jakarta Persistence how to store a family of entity classes and read them through their shared parent type. With `JOINED`, a subclass instance has a row in its own table and in each entity ancestor’s table. With `TABLE_PER_CLASS`, the concrete class’s table includes the inherited fields.**

## Start With the Reads and Constraints

A *root entity* is the topmost entity in an inheritance hierarchy. A *concrete entity* is one you can instantiate. In this lesson, the root `Payment` is abstract: every payment is either a `CardPayment` or a `WirePayment`, but other code can still query `Payment`. A query that includes instances of the requested entity and its subtypes is *polymorphic*.

With `JOINED`, saving card payment `42` writes `payment(id=42)` and `card_payment(id=42)`. The subtype's identifier is both its primary key, which identifies a row, and a foreign key, which requires a matching parent row. These are not two separate entities in Java. They are two rows representing one entity.

With `TABLE_PER_CLASS`, saving card payment `42` writes only `card_payment_flat(id=42)`. That row includes the amount and creation time as well as the processor reference. The wire table declares its own amount and creation-time columns. There is no table for the abstract `FlatPayment` root.

```mermaid
flowchart LR
    J["JOINED card 42"] --> P["payment 42: shared fields"]
    J --> C["card_payment 42: card fields"]
    C -->|Foreign key| P
    T["TABLE_PER_CLASS card 42"] --> F["card_payment_flat 42: all fields"]
```
1. `JOINED card 42` gets its shared values from `payment 42: shared fields`. That row provides an identifier other tables can reference without knowing the payment type.
2. `JOINED card 42` gets its processor reference from `card_payment 42: card fields`. The `Foreign key` from that row to `payment 42: shared fields` prevents the card row from existing without its parent.
3. `TABLE_PER_CLASS card 42` gets every value from `card_payment_flat 42: all fields`. Reading this card needs no parent row, and there is no common payment table for a foreign key to target.

The usual read that separates the designs is “give me the newest 20 payments, including their type-specific details.” To build entities for that query, Hibernate can join the `JOINED` tables sideways by identifier, or stack the `TABLE_PER_CLASS` tables vertically with `UNION ALL`. A join combines columns from related rows; `UNION ALL` appends result rows without removing duplicates.

The choice is not “joins are slow” versus “one table is fast.” It is whether you want one common identity table and the cost of assembling full entities, or independent storage with the cost of combining rows when you ask a question about the whole hierarchy.

**Key points**
- `JOINED` stores shared state once and gives the hierarchy a common foreign-key target.
- `TABLE_PER_CLASS` puts inherited fields in each concrete table and removes the parent-table lookup for a leaf query.
- Choose using the queries and constraints you need, not just the fields the Java types share.

## Map the Same Payments Both Ways

The examples use different Java packages and table names so both models can run in the same Spring Boot application. Put the application class in `com.example` so Boot's default entity scanning covers both packages. Use `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. Application code imports only `jakarta.persistence` for the mapping.

The `JOINED` root owns the identifier, amount, and creation time. `@Inheritance` belongs on the root. The protected no-argument constructor gives the persistence provider a way to instantiate the entity; the other constructor is for application code. Field annotations tell Hibernate to read and write the mapped fields directly.

```java
package com.example.joined;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Inheritance;
import jakarta.persistence.InheritanceType;
import jakarta.persistence.SequenceGenerator;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.time.Instant;

@Entity
@Table(name = "payment")
@Inheritance(strategy = InheritanceType.JOINED)
public abstract class Payment {
    @Id
    @GeneratedValue(strategy = GenerationType.SEQUENCE, generator = "payment_ids")
    @SequenceGenerator(name = "payment_ids", sequenceName = "payment_seq", allocationSize = 1)
    private Long id;

    @Column(nullable = false, precision = 19, scale = 2)
    private BigDecimal amount;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt;

    protected Payment() {
    }

    protected Payment(BigDecimal amount, Instant createdAt) {
        this.amount = amount;
        this.createdAt = createdAt;
    }

    public Long getId() {
        return id;
    }
}
```

`@PrimaryKeyJoinColumn` names the child column that joins back to the inherited identifier. The subtype does not declare or generate another `@Id`. Its `nullable = false` mapping describes a database constraint when Hibernate generates the schema; when you manage the schema with migrations, put `NOT NULL` in the migration too.

```java
package com.example.joined;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.PrimaryKeyJoinColumn;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.time.Instant;

@Entity
@Table(name = "card_payment")
@PrimaryKeyJoinColumn(name = "id")
public class CardPayment extends Payment {
    @Column(name = "processor_reference", nullable = false)
    private String processorReference;

    protected CardPayment() {
    }

    public CardPayment(BigDecimal amount, Instant createdAt, String processorReference) {
        super(amount, createdAt);
        this.processorReference = processorReference;
    }
}
```

```java
package com.example.joined;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.PrimaryKeyJoinColumn;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.time.Instant;

@Entity
@Table(name = "wire_payment")
@PrimaryKeyJoinColumn(name = "id")
public class WirePayment extends Payment {
    @Column(name = "bank_reference", nullable = false)
    private String bankReference;

    protected WirePayment() {
    }

    public WirePayment(BigDecimal amount, Instant createdAt, String bankReference) {
        super(amount, createdAt);
        this.bankReference = bankReference;
    }
}
```

The second model uses `TABLE_PER_CLASS`. The abstract root still declares the identifier mapping, including a *sequence*: a database object that issues numbers. Both concrete entities use the same sequence. `allocationSize = 1` keeps this example easy to trace: watch for an identifier allocation when persisting a new object. Tuning how many IDs Hibernate allocates at once is a separate decision.

```java
package com.example.flat;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Inheritance;
import jakarta.persistence.InheritanceType;
import jakarta.persistence.SequenceGenerator;
import java.math.BigDecimal;
import java.time.Instant;

@Entity
@Inheritance(strategy = InheritanceType.TABLE_PER_CLASS)
public abstract class FlatPayment {
    @Id
    @GeneratedValue(strategy = GenerationType.SEQUENCE, generator = "flat_payment_ids")
    @SequenceGenerator(name = "flat_payment_ids", sequenceName = "flat_payment_seq", allocationSize = 1)
    private Long id;

    @Column(nullable = false, precision = 19, scale = 2)
    private BigDecimal amount;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt;

    protected FlatPayment() {
    }

    protected FlatPayment(BigDecimal amount, Instant createdAt) {
        this.amount = amount;
        this.createdAt = createdAt;
    }

    public Long getId() {
        return id;
    }
}
```

```java
package com.example.flat;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.time.Instant;

@Entity
@Table(name = "card_payment_flat")
public class FlatCardPayment extends FlatPayment {
    @Column(name = "processor_reference", nullable = false)
    private String processorReference;

    protected FlatCardPayment() {
    }

    public FlatCardPayment(BigDecimal amount, Instant createdAt, String processorReference) {
        super(amount, createdAt);
        this.processorReference = processorReference;
    }
}
```

```java
package com.example.flat;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.time.Instant;

@Entity
@Table(name = "wire_payment_flat")
public class FlatWirePayment extends FlatPayment {
    @Column(name = "bank_reference", nullable = false)
    private String bankReference;

    protected FlatWirePayment() {
    }

    public FlatWirePayment(BigDecimal amount, Instant createdAt, String bankReference) {
        super(amount, createdAt);
        this.bankReference = bankReference;
    }
}
```

Use the same workload for both models. `@Transactional` gives each public service call a database transaction when another Spring bean calls it through the Spring proxy. The injected `EntityManager` is the Jakarta Persistence interface for writing entities and running queries. The JPQL strings name entity classes and Java attributes, not tables and columns. The identifier breaks ties when two payments have the same timestamp.

```java
package com.example.payments;

import com.example.flat.FlatCardPayment;
import com.example.flat.FlatPayment;
import com.example.flat.FlatWirePayment;
import com.example.joined.CardPayment;
import com.example.joined.Payment;
import com.example.joined.WirePayment;
import jakarta.persistence.EntityManager;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PaymentWorkload {
    private final EntityManager entityManager;

    public PaymentWorkload(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void seed() {
        Instant cardTime = Instant.parse("2026-11-20T10:00:00Z");
        Instant wireTime = Instant.parse("2026-11-20T10:01:00Z");
        BigDecimal cardAmount = new BigDecimal("18.50");
        BigDecimal wireAmount = new BigDecimal("125.00");

        entityManager.persist(new CardPayment(cardAmount, cardTime, "card-001"));
        entityManager.persist(new WirePayment(wireAmount, wireTime, "wire-001"));
        entityManager.persist(new FlatCardPayment(cardAmount, cardTime, "card-001"));
        entityManager.persist(new FlatWirePayment(wireAmount, wireTime, "wire-001"));
    }

    @Transactional(readOnly = true)
    public List<Payment> newestJoined() {
        return entityManager.createQuery("""
                select payment from Payment payment
                order by payment.createdAt desc, payment.id desc
                """, Payment.class)
                .setMaxResults(20)
                .getResultList();
    }

    @Transactional(readOnly = true)
    public List<FlatPayment> newestFlat() {
        return entityManager.createQuery("""
                select payment from FlatPayment payment
                order by payment.createdAt desc, payment.id desc
                """, FlatPayment.class)
                .setMaxResults(20)
                .getResultList();
    }
}
```

```mermaid
flowchart TD
    S["seed"] --> J["CardPayment and WirePayment"]
    S --> F["FlatCardPayment and FlatWirePayment"]
    J --> R["payment plus subtype rows"]
    F --> T["one row per concrete payment"]
    R --> Q["newestJoined"]
    T --> U["newestFlat"]
```
1. `seed` creates `CardPayment and WirePayment` with fixed values so the two models can be compared against the same data.
2. `seed` also creates `FlatCardPayment and FlatWirePayment` with those values. The `Flat` prefix keeps the two sets of entity names distinct.
3. `CardPayment and WirePayment` produce `payment plus subtype rows`. The database holds two sets of columns for each logical entity, linked by the same ID.
4. `FlatCardPayment and FlatWirePayment` produce `one row per concrete payment`. Each such row includes the inherited fields.
5. `newestJoined` reads `payment plus subtype rows` as `Payment` entities. The query returns the wire first when run against the two seeded payments.
6. `newestFlat` reads `one row per concrete payment` as `FlatPayment` entities. It returns the wire first for the same reason: the query orders by creation time before using the ID to break ties.

**Key points**
- Put the strategy and identifier on the root; do not redeclare the identifier on a subclass.
- In `JOINED`, reuse the root ID as the subtype table's primary key and foreign key.
- In `TABLE_PER_CLASS`, use one ID source for all concrete types in the hierarchy.

## Under the Hood

At startup, Boot builds the Jakarta Persistence `EntityManagerFactory`, backed by Hibernate's `SessionFactory`. Hibernate processes the entity classes and builds its runtime mapping model. An *entity persister* is the part of that model that knows how an entity maps to tables and how Hibernate reads and writes it. Hibernate uses `JoinedSubclassEntityPersister` for `JOINED` and `UnionSubclassEntityPersister` for `TABLE_PER_CLASS`. The model records such things as the inherited identifier, which table contains each attribute, and which concrete types a root query can return. Hibernate builds that metadata once per factory, not once per request.

At runtime, the Spring transaction interceptor establishes the transaction around the service call. The injected `EntityManager` delegates to the transaction's Hibernate session, which implements `EntityManager`. The session's *persistence context* tracks managed entity instances by identity, so the same database identity does not become two independently managed copies in one session. On this synchronous path, the service call, Hibernate work, and blocking JDBC calls run on the calling Java thread. The shared factory is designed to be reused across calls; an individual session is not for concurrent use by several threads.

On a `persist` call, Hibernate assigns the sequence-generated ID if it needs one and makes the entity managed. It schedules entity insertion in its `ActionQueue`, which holds pending database work. At *flush*—the point when Hibernate sends pending changes to the database—an `EntityInsertAction` delegates the insert to the entity's mapping machinery. For a joined card, Hibernate inserts the parent row before the child row so the child's foreign key can pass. A flat card needs just its concrete-table insert. In this workload, `seed` normally flushes at transaction commit; an earlier flush can also send the inserts. Flush sends changes, but commit is what makes the transaction durable and visible to other transactions according to the database's isolation rules.

```mermaid
sequenceDiagram
    participant App as Service
    participant EM as Session via EntityManager
    participant HQL as JPQL interpretation
    participant Q as Typed query
    participant Plan as Select query plan
    participant Exec as JDBC execution and result processing
    participant DB as PostgreSQL
    App->>EM: createQuery(JPQL, resultClass)
    EM->>HQL: Resolve or reuse the JPQL interpretation
    HQL-->>EM: Return interpretation containing the SQM
    EM-->>App: Return typed query
    App->>Q: setMaxResults(20)
    App->>Q: getResultList()
    Q->>Plan: Resolve or reuse the select plan and execute it
    Plan->>Plan: Translate the SQM or reuse a suitable SQL translation
    Plan->>Exec: Delegate execution of the limited select
    Exec->>DB: Execute SQL through JDBC
    DB-->>Exec: Return rows with subtype markers
    Exec->>Exec: Resolve and hydrate entities as needed
    Exec-->>Plan: Return entity results
    Plan-->>Q: Return results
    Q-->>App: Return typed list
```
1. `Service` calls `createQuery` on the injected `EntityManager`, which delegates to `Session`. The JPQL supplies the entity name and sort attributes; the separate class argument supplies the expected Java result type.
2. Hibernate resolves or reuses the `JPQL interpretation`. Its Semantic Query Model (SQM) represents the mapped entity and attributes, including `createdAt` and `id`. The session returns a `Typed query` without executing the select.
3. `Service` sets the maximum and calls `getResultList()` on the `Typed query`, not on the session.
4. Hibernate resolves the `Select query plan`. It translates the SQM into an executable SQL form or reuses a suitable translation.
5. The plan delegates to `JDBC execution and result processing`, which executes the SQL with the limit. `PostgreSQL` chooses its own execution plan for scanning, joining, combining, and sorting rows.
6. `PostgreSQL` returns rows with the selected subtype markers.
7. Hibernate's result processing uses the markers and identifiers to resolve the concrete entities in the session's persistence context. It reuses managed instances or hydrates them as needed.
8. The `Typed query` returns the list to `Service`. The declared element type is the abstract root; the entities represent concrete subtypes.

More precisely, Hibernate interprets JPQL as a *Semantic Query Model*, a tree whose nodes refer to mapped entities, attributes, and expressions. For the queries shown here, it translates that model to a SQL abstract syntax tree, a structured representation of the tables, joins, selections, and predicates. Hibernate's PostgreSQL SQL AST translator then renders the tree as SQL using PostgreSQL dialect rules. Hibernate executes the read through JDBC and consumes the returned `ResultSet`. It does not issue a second query per row just to discover whether the row is a card or a wire.

For the joined model shown here there is no explicitly mapped discriminator column. A *discriminator* is a value that identifies the concrete entity type. Hibernate can derive one with a `CASE` expression over the joined subtype rows. The outer joins keep a card in the result even though it has no row in the wire table, and vice versa. This SQL illustrates the shape; aliases, selected-column order, and the exact limit syntax are not part of the mapping contract.

```sql
select payment.id, payment.amount, payment.created_at,
       card.processor_reference, wire.bank_reference,
       case when card.id is not null then 1
            when wire.id is not null then 2
       end as payment_kind
from payment
left join card_payment card on card.id = payment.id
left join wire_payment wire on wire.id = payment.id
order by payment.created_at desc, payment.id desc
fetch first 20 rows only;
```

For the flat model, each branch returns the same columns in the same order. A branch uses a typed null for a field it does not have and supplies a type marker for every row it contributes. `UNION ALL` preserves the rows from every branch. The outer sort and limit apply to the combined result, not separately to 20 cards and 20 wires.

```sql
select all_payments.id, all_payments.amount, all_payments.created_at,
       all_payments.processor_reference, all_payments.bank_reference,
       all_payments.payment_kind
from (
    select id, amount, created_at, processor_reference,
           cast(null as varchar(255)) as bank_reference, 1 as payment_kind
    from card_payment_flat
    union all
    select id, amount, created_at, cast(null as varchar(255)),
           bank_reference, 2
    from wire_payment_flat
) all_payments
order by all_payments.created_at desc, all_payments.id desc
fetch first 20 rows only;
```

### See It Yourself

For a disposable local PostgreSQL database, add this `application.yml`. Point `PAYMENTS_DB_URL`, `PAYMENTS_DB_USER`, and `PAYMENTS_DB_PASSWORD` at that database. `create-drop` is destructive: do not point it at a database you want to keep. SQL logging shows statements, and bind logging shows parameter values; keep that second setting off in production, where those values may include payment data.

```yaml
spring:
  datasource:
    url: "${PAYMENTS_DB_URL}"
    username: "${PAYMENTS_DB_USER}"
    password: "${PAYMENTS_DB_PASSWORD}"
  jpa:
    hibernate:
      ddl-auto: create-drop
logging:
  level:
    "org.hibernate.SQL": DEBUG
    "org.hibernate.orm.jdbc.bind": TRACE
```

Call `seed`, `newestJoined`, and `newestFlat` from another Spring bean so each call crosses the transaction boundary. Look for the sequence calls and the different insert shapes first. Then compare the two selects. A breakpoint in `EntityInsertAction.execute` lets you inspect which entity Hibernate is flushing and check the SQL log for the order of that entity's inserts.

**Key points**
- Hibernate builds the mapping model at startup; each session uses it to track and execute work at runtime.
- A joined root entity query can infer the subtype from matching child rows; a flat root query gets a type marker from each union branch.
- A single SQL statement avoids per-entity type lookups, but it can still do substantial database work.

## Design for Production Failure Modes

Start with identifiers. The following PostgreSQL DDL shows the wrong model for a flat hierarchy: each table has an independent identity counter, a number generator attached to a column. This is a schema example of what not to build, not a supported Hibernate `TABLE_PER_CLASS` generator configuration.

```sql
create table bad_card_payment_ids (
    id bigint generated always as identity primary key -- Independent counter.
);

create table bad_wire_payment_ids (
    id bigint generated always as identity primary key -- Can issue the same ID.
);
```

Each primary key is unique within its own table, but both tables can issue the same ID. Hibernate expects a unique identity across the hierarchy; it does not treat a root ID as a pair of subtype and number. Use the shared `@SequenceGenerator` in `FlatPayment` instead. The matching migration creates one sequence both types can use.

```sql
create sequence flat_payment_seq as bigint increment by 1; -- One source for both leaf tables.
```

A shared sequence prevents collisions for IDs obtained from it. It is not a cross-table unique constraint. A manual import that inserts explicit IDs can still violate the rule or leave the sequence behind the imported IDs. Include the import path in your design, not just the Hibernate path.

`JOINED` has a different integrity gap. The child foreign keys ensure that no card or wire row points at a missing payment. They do not ensure that every payment has a child or that the same payment ID cannot appear in both child tables. The following audit detects both cases for this two-subtype schema. Run it as a migration check or after an import if anything writes outside Hibernate.

```sql
select payment.id
from payment
left join card_payment card on card.id = payment.id
left join wire_payment wire on wire.id = payment.id
where (card.id is null and wire.id is null)
   or (card.id is not null and wire.id is not null);
```

If a `refund_request` must reference any valid payment, a foreign key to `payment(id)` is a strong reason to choose `JOINED`. It checks that the common row exists; the subtype integrity rule still needs its own protection. Under `TABLE_PER_CLASS`, declaring two foreign keys on `payment_id` would require the same ID to exist in *both* concrete tables, not either one. If that reference is central to the model, prefer a real common identity table over an application convention.

```mermaid
flowchart TD
    Q["Does another table reference any payment?"]
    Q -->|Yes| J["Start with JOINED"]
    Q -->|No| L["Are most reads for one concrete type?"]
    L -->|Yes| T["Evaluate TABLE_PER_CLASS"]
    L -->|No| R["Measure the root query"]
    J --> M["Test with production-shaped data"]
    T --> M
    R --> M
```
1. `Does another table reference any payment?` asks whether the database must check references without being given a payment type.
2. `Yes` leads to `Start with JOINED` because the `payment` primary key is a natural target for that foreign key.
3. `No` leads to `Are most reads for one concrete type?` because the dominant read can now have more weight in the choice.
4. `Yes` leads to `Evaluate TABLE_PER_CLASS` because a query for a concrete leaf can read its complete rows from one table.
5. `No` leads to `Measure the root query` because the cost of joined or combined results is part of the ordinary workload, not an exception.
6. `Start with JOINED`, `Evaluate TABLE_PER_CLASS`, and `Measure the root query` all lead to `Test with production-shaped data`. Include realistic subtype proportions, timestamps, and filters. A handful of equally distributed rows does not tell you which plan behaves well under load.

Use SQL from the log to compare plans. `EXPLAIN (ANALYZE, BUFFERS)` executes the query and reports observed work, including buffer accesses. Start on a staging copy. In this example the `JOINED` root has an obvious candidate index for the ordering. In the flat design, each branch needs its own index if you want the planner to have the option of reading that branch in order. Verify the actual plan; the presence of these indexes does not promise a particular plan shape.

```sql
create index payment_newest_idx on payment (created_at desc, id desc);
create index card_payment_flat_newest_idx on card_payment_flat (created_at desc, id desc);
create index wire_payment_flat_newest_idx on wire_payment_flat (created_at desc, id desc);

explain (analyze, buffers)
select payment.id, payment.amount, card.processor_reference, wire.bank_reference
from payment
left join card_payment card on card.id = payment.id
left join wire_payment wire on wire.id = payment.id
order by payment.created_at desc, payment.id desc
fetch first 20 rows only;
```

A top-20 page can still touch far more than 20 rows if the plan cannot emit them in the right order early. Look for additional scans, explicit sorts, and sorts that spill to disk. More joined subtypes can add table probes and widen rows. More flat subtypes can add scans to the union. Under concurrent traffic, extra database work holds connections longer; callers then wait for a free connection even when the Java service spends little CPU on each request. For a report that needs only amount and creation time, measure a projection—a query that selects just the required fields—instead of assuming the full entity query is necessary.

A new concrete subtype needs a new table in either design. A new shared column changes one table under `JOINED`, but changes every concrete table under `TABLE_PER_CLASS`. Make that distinction part of the deployment plan: apply the needed database changes before releasing application code that selects or writes the new column. Keep the disposable `create-drop` configuration out of production and use reviewed migrations there.

**Key points**
- A flat hierarchy needs a shared ID policy across all writers, not just a primary key in each table.
- A joined foreign key guarantees a parent row, not exactly one valid subtype row.
- Measure the SQL for the actual query and data distribution; page size alone does not bound database work.

## What Joined and Table-per-Class Is NOT

```mermaid
flowchart LR
    I["Entity inheritance"] --> R["Queryable root"]
    I --> O["One entity identity"]
    I --> S["SQL depends on requested type"]
```
1. `Entity inheritance` provides a `Queryable root`: `Payment` and `FlatPayment` can appear in queries despite being abstract.
2. `Entity inheritance` gives each payment `One entity identity`: the joined parent and child rows are not separate managed entities.
3. `Entity inheritance` means `SQL depends on requested type`: a root entity read and a leaf entity read can touch different sets of tables.

### Not a Mapped Superclass

A `@MappedSuperclass` shares mapping declarations without making the superclass an entity. That is appropriate if two unrelated entities need the same timestamp fields but nobody should query them as one family. `FlatPayment` is different: its abstract declaration has no table, but `select payment from FlatPayment payment` is valid because `FlatPayment` is an entity.

### Not a One-to-One Association

A one-to-one association links two entities. Either side can have its own lifecycle rules and appear independently in application code. A `CardPayment` does not have a `Payment` association to navigate or cascade over: it *is* a `Payment`. Even though the schema has a primary-key-to-primary-key join, removing the entity means removing its mapped rows, not asking Hibernate to cascade across a relationship.

### Not a Promise About Every Query

A root query is right for a screen that needs both types. It is the wrong starting point for card reconciliation. The anti-pattern here is choosing the root because it is familiar, then filtering the Java list. On a large hierarchy this reads unnecessary rows. Adding a limit to that root query would not fix it: the newest 20 payments might include no cards at all.

```java
package com.example.flat;

import jakarta.persistence.EntityManager;
import java.util.List;

public class CardReconciliationQueries {
    private final EntityManager entityManager;

    public CardReconciliationQueries(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public List<FlatCardPayment> readCardsAfterLoadingAllPayments() {
        return entityManager.createQuery(
                        "select payment from FlatPayment payment", FlatPayment.class) // Reads both types.
                .getResultList()
                .stream()
                .filter(FlatCardPayment.class::isInstance)
                .map(FlatCardPayment.class::cast)
                .toList();
    }

    public List<FlatCardPayment> newestCards() {
        return entityManager.createQuery("""
                        select card from FlatCardPayment card
                        order by card.createdAt desc, card.id desc
                        """, FlatCardPayment.class) // Targets the concrete leaf.
                .setMaxResults(20)
                .getResultList();
    }
}
```

The second method lets PostgreSQL filter by the table it reads and limit the result before sending rows to the application. With `JOINED`, targeting `CardPayment` still requires the shared fields from `payment`, but avoids loading wires just to discard them. In either model, query the narrowest type that matches the question.

**Key points**
- An abstract entity root remains queryable; a mapped superclass does not.
- A joined row pair represents one entity, not two related entities.
- Choose the query's entity type deliberately; narrowing a list in Java is not the same as narrowing the database query.

## Putting It All Together

For the payments team, start with `JOINED` if the operations feed is a regular feature and refunds must safely reference any payment. Keep the common row, give each subtype its mandatory columns, and measure the root query before assuming the joins are a bottleneck. Audit subtype integrity if an importer or a manual repair can bypass entity writes.

Favor `TABLE_PER_CLASS` when the card and wire paths are mostly independent, almost all reads target a concrete leaf, and no outside table needs a single foreign key to either type. In exchange for one-table leaf reads, take responsibility for shared IDs, repeated schema changes, and the union on cross-type reads.

```mermaid
flowchart LR
    W["Write down real queries"] --> C["Choose schema constraints"]
    C --> M["Run both candidate mappings"]
    M --> P["Inspect SQL and plans"]
    P --> D["Keep the design you can operate"]
```
1. `Write down real queries` means listing the latest-payment feed, the card-only reconciliation query, and any lookups by ID rather than optimizing a generic “read.”
2. `Choose schema constraints` means deciding which invalid states PostgreSQL itself must reject, including missing subtype references and refund references to nonexistent payments.
3. `Run both candidate mappings` means seeding the same logical data and checking that each query returns the intended concrete types in the intended order.
4. `Inspect SQL and plans` means comparing inserts and reads, then checking the work PostgreSQL actually does on data shaped like production.
5. `Keep the design you can operate` means choosing the acceptable costs for writes, cross-type reads, integrity checks, and migrations—not the design with the shortest entity classes.

The deciding question is where you want to pay for a shared type. With `JOINED`, you pay on writes and on reads that need to assemble the full entity, and you gain a real common row. With `TABLE_PER_CLASS`, the leaf row is already complete; you pay when you combine the hierarchy or evolve the schema across its tables.

**Key points**
- Prefer `JOINED` when a common database identity is a requirement, not merely a Java convenience.
- Consider `TABLE_PER_CLASS` when leaf reads dominate and cross-type integrity does not require a shared table.
- Verify both correctness and database work with the same queries you intend to run in production.
