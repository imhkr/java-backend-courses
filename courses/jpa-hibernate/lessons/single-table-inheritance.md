# Single Table Inheritance

Your payments screen needs to show card payments and bank transfers in one list. Each payment has an ID and an amount, but a card payment has an authorization code, while a bank transfer has a bank reference.

You start with two tables. That keeps the rules for each kind easy to express, but the screen now needs a query that combines both tables, sorts the combined rows, and applies one limit. Every new payment kind changes that query.

You try a single table instead. The screen can read both kinds in one query, but you don't want every caller inspecting nullable fields to decide what kind of payment it got. You want Java to give the caller a `CardPayment` or a `BankTransferPayment`.

The change moves a decision into the mapping: Hibernate uses a stored kind value to choose the Java class. It also moves a responsibility into your schema: the database must reject rows whose fields don't match their kind.

**Single table inheritance maps a hierarchy of Java entities to one database table and uses a discriminator, a stored value that identifies the concrete entity type, to interpret each row.**

## Why One Table Can Work

Start with the identity of the thing you're storing. A card payment and a bank transfer are both payments. If a support ticket refers to payment `101`, the ID alone should identify it. In a single `payment` table, one primary key enforces that rule across all kinds. There cannot be a card payment `101` and a separate bank transfer `101`.

The Java model has a **root entity**, `Payment`, which declares the common fields. Its **concrete entities**, `CardPayment` and `BankTransferPayment`, are the classes you can instantiate and persist. The database has one row per payment. The row holds the common fields, the discriminator, and the fields for that kind. A card row leaves `bank_reference` null; a transfer row leaves `authorization_code` null.

```mermaid
flowchart LR
    Screen["Payments screen"] --> Query["Query Payment"]
    Query --> Table["payment table"]
    Table --> CardRow["CARD row"]
    Table --> TransferRow["TRANSFER row"]
    CardRow --> CardObject["CardPayment object"]
    TransferRow --> TransferObject["BankTransferPayment object"]
```
1. The **Payments screen** uses **Query Payment** because the screen needs both kinds, not two separate lists.
2. **Query Payment** reads the **payment table**, so PostgreSQL can sort and limit the combined rows in one query.
3. The **payment table** can return a **CARD row** and a **TRANSFER row** in the same result. Each row carries its own discriminator value.
4. Hibernate reads `CARD` from the **CARD row** and creates a **CardPayment object** when it needs a new instance.
5. Hibernate reads `TRANSFER` from the **TRANSFER row** and creates a **BankTransferPayment object** when it needs a new instance.

A query declared against a root entity that can return its subtypes is a **polymorphic query**. The caller can work with the result as `List<Payment>` and use common fields without knowing each object's type. Code that specifically needs authorization codes can query `CardPayment` instead and ask the database to skip transfer rows.

This works best when the kinds represent a stable difference in what the payment *is*, the list across kinds is useful, and each kind adds only a modest number of fields. The trade is straightforward: reads across kinds don't need to combine tables, but subtype-specific requirements become conditional rules in one shared schema.

**Key points**
- The primary key identifies a payment; the discriminator tells Hibernate which entity type it is.
- A query against `Payment` can return multiple concrete Java types from one table.
- Fields used only by one subtype need room for nulls on rows of other subtypes.

## Map the Payment Hierarchy

Put `@Inheritance` on the root entity. Declare the discriminator column there, and assign explicit values to the concrete entities. The values `CARD` and `TRANSFER` are persisted data, not Java class names. Keeping them explicit lets you rename a Java class without rewriting its existing rows.

```java
package com.example.payments;

import jakarta.persistence.Column;
import jakarta.persistence.DiscriminatorColumn;
import jakarta.persistence.DiscriminatorType;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Inheritance;
import jakarta.persistence.InheritanceType;
import jakarta.persistence.Table;

@Entity
@Table(name = "payment")
@Inheritance(strategy = InheritanceType.SINGLE_TABLE)
@DiscriminatorColumn(
        name = "payment_type", discriminatorType = DiscriminatorType.STRING, length = 16)
public abstract class Payment {
    @Id
    private Long id;

    @Column(name = "amount_minor", nullable = false)
    private long amountMinor;

    protected Payment() {
    }

    protected Payment(long id, long amountMinor) {
        if (amountMinor <= 0) {
            throw new IllegalArgumentException("Amount must be positive");
        }
        this.id = id;
        this.amountMinor = amountMinor;
    }

    public Long id() {
        return id;
    }

    public long amountMinor() {
        return amountMinor;
    }
}
```

The example supplies IDs explicitly so you can follow `101` from the constructor to the database. It uses a single currency and stores amounts in minor units, such as cents. Because `@Id` is on a field, Hibernate uses **field access**: it reads and writes mapped fields rather than calling setters. The protected no-argument constructors let it create instances when reading rows.

```java
package com.example.payments;

import jakarta.persistence.Column;
import jakarta.persistence.DiscriminatorValue;
import jakarta.persistence.Entity;
import java.util.Objects;

@Entity
@DiscriminatorValue("CARD")
public class CardPayment extends Payment {
    @Column(name = "authorization_code", length = 64)
    private String authorizationCode;

    protected CardPayment() {
    }

    public CardPayment(long id, long amountMinor, String authorizationCode) {
        super(id, amountMinor);
        this.authorizationCode = Objects.requireNonNull(authorizationCode);
    }

    public String authorizationCode() {
        return authorizationCode;
    }
}
```

```java
package com.example.payments;

import jakarta.persistence.Column;
import jakarta.persistence.DiscriminatorValue;
import jakarta.persistence.Entity;
import java.util.Objects;

@Entity
@DiscriminatorValue("TRANSFER")
public class BankTransferPayment extends Payment {
    @Column(name = "bank_reference", length = 64)
    private String bankReference;

    protected BankTransferPayment() {
    }

    public BankTransferPayment(long id, long amountMinor, String bankReference) {
        super(id, amountMinor);
        this.bankReference = Objects.requireNonNull(bankReference);
    }

    public String bankReference() {
        return bankReference;
    }
}
```

```mermaid
flowchart TD
    Root["Payment mapping"] --> Shared["id and amount_minor"]
    Root --> Kind["payment_type"]
    Card["CardPayment mapping"] -->|CARD| Kind
    Card --> Auth["authorization_code"]
    Transfer["BankTransferPayment mapping"] -->|TRANSFER| Kind
    Transfer --> Ref["bank_reference"]
```
1. The **Payment mapping** declares **id and amount_minor**, which both concrete types inherit.
2. The **Payment mapping** also declares **payment_type**, the column Hibernate uses to identify the concrete type. It is not a writable field on `Payment`.
3. The **CardPayment mapping** assigns `CARD` as its value in **payment_type** and maps its extra field to **authorization_code**.
4. The **BankTransferPayment mapping** assigns `TRANSFER` as its value in **payment_type** and maps its extra field to **bank_reference**.

Neither subtype declares a separate table. Neither puts `nullable = false` on its extra column. The constructor rule says a new `CardPayment` needs an authorization code; it doesn't say every row in `payment` needs one. The database rule has to preserve that distinction.

Use the entity name that matches the result you need. JPQL, the Jakarta Persistence query language, names entities and their fields rather than tables and columns. This store takes the caller's `EntityManager`, the JPA interface that manages entity instances and runs queries. The caller owns the transaction and the lifetime of that manager.

```java
package com.example.payments;

import jakarta.persistence.EntityManager;
import java.util.List;

public class PaymentStore {
    private final EntityManager entityManager;

    public PaymentStore(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    public void add(Payment payment) {
        entityManager.persist(payment);
    }

    public List<Payment> list(int maxRows) {
        return entityManager.createQuery(
                        "select payment from Payment payment order by payment.id",
                        Payment.class)
                .setMaxResults(maxRows)
                .getResultList();
    }

    public List<CardPayment> listCards(int maxRows) {
        return entityManager.createQuery(
                        "select card from CardPayment card order by card.id",
                        CardPayment.class)
                .setMaxResults(maxRows)
                .getResultList(); // Filter by subtype in the database.
    }
}
```

Calling `list(10)` and then keeping only the cards in Java is not equivalent to `listCards(10)`. If six of the first ten payments are transfers, the Java filter returns four cards even if more cards exist. The subtype query filters before it limits. If you later add a mapped subtype of `CardPayment`, querying `CardPayment` can include it too. Use the JPQL test `type(payment) = CardPayment` when you need that exact entity type.

**Key points**
- Put `@Inheritance` and `@DiscriminatorColumn` on the root, and explicit `@DiscriminatorValue` values on concrete entities.
- Keep Java constructor requirements separate from constraints that apply to every physical row.
- Query the subtype before applying a limit when the caller wants only that subtype.

## Under the Hood

### Startup: Build the Mapping Once

When Spring Boot starts the JPA application, Hibernate builds the `EntityManagerFactory`. Hibernate's implementation, `SessionFactoryImpl`, holds the mapping model shared by sessions. Hibernate records which Java fields map to which columns, that the hierarchy uses `payment`, and which discriminator value corresponds to each concrete entity. It doesn't discover this by sampling rows.

Hibernate builds a `SingleTableEntityPersister` for each mapped entity in this hierarchy. An **entity persister** is the runtime representation Hibernate uses to read and write an entity type. These persisters know about the shared table and identifier, but they don't all describe the same set of fields. The root query needs enough columns to construct either kind; a card insert needs the common fields and the card field, not the transfer field.

### Write: Turn a Concrete Object Into a Row

The call that matters is `entityManager.persist(payment)`. Even though `PaymentStore.add` accepts `Payment`, the instance passed to it is a `CardPayment`. Hibernate's `SessionImpl`, the implementation handling the `EntityManager` work here, uses the concrete mapping. It tracks the instance in the **persistence context**, the session's collection of managed entities, and schedules an insert.

```mermaid
sequenceDiagram
    participant App as Code
    participant ORM as Session
    participant Work as Queue
    participant Driver as JDBC
    participant Db as Postgres
    App->>ORM: Persist CardPayment
    ORM->>Work: Queue card insert
    App->>ORM: Flush
    ORM->>Work: Run pending inserts
    Work->>Driver: Bind and execute insert
    Driver->>Db: Send insert
    Db-->>Driver: Report statement success or error
    Driver-->>Work: Return result or error
    Work-->>ORM: Complete queued work or propagate error
    ORM-->>App: Return or throw
```
1. **Code** calls `persist` on **Session**. The instance is a `CardPayment`, so the card mapping applies even though the method parameter is `Payment`.
2. **Session** tracks the managed instance and puts an `EntityInsertAction` in **Queue**, Hibernate's `ActionQueue`. With the assigned ID in this example, it doesn't need an insert to obtain an identifier.
3. **Code** calls `flush` on **Session**. A **flush** sends pending database changes without committing the transaction.
4. **Session** tells **Queue** to run the pending inserts. The card action uses the card persister, which supplies `CARD` as the discriminator.
5. **Queue**, through the insert action and persister, uses **JDBC**, Java's database API, to bind the field values and execute the insert. There is no insert into a second table.
6. **JDBC** sends the insert to **Postgres**, which checks the proposed row against the table constraints.
7. **Postgres** reports success or an error to **JDBC**. On success, the inserted row remains uncommitted. If PostgreSQL rejects the insert, no row is inserted.
8. **JDBC** returns the result or reports an error to the work driven by **Queue**.
9. **Queue** completes the work for **Session** on success. On failure, the error propagates instead.
10. **Session** returns control to **Code** or throws an exception. A successful flush does not prevent **Code** from rolling back later.

An explicit flush makes the timing easy to observe. Hibernate can also flush before commit or before a query that needs pending changes to be visible. If you insert a row that violates a database check, the error can therefore surface at the query or at commit rather than at `persist`.

The inserts have this shape. The `?` markers represent values supplied through JDBC; column order and literal rendering can differ in the actual log.

```sql
insert into payment (amount_minor, authorization_code, payment_type, id)
values (?, ?, 'CARD', ?);

insert into payment (amount_minor, bank_reference, payment_type, id)
values (?, ?, 'TRANSFER', ?);
```

### Read: Turn Each Row Into the Right Object

For `list(10)`, Hibernate interprets the JPQL as a **semantic query model**, a representation in terms of entities and their fields. It translates that model using the entity mappings into a SQL representation, then renders SQL for PostgreSQL. Hibernate can reuse eligible query plans on later executions; reusing a plan doesn't reuse the rows from a previous execution.

```mermaid
sequenceDiagram
    participant App as Code
    participant ORM as Session
    participant Driver as JDBC
    participant Db as Postgres
    participant Init as Loader
    App->>ORM: Run JPQL query with FROM Payment
    ORM->>Driver: Execute select
    Driver->>Db: Request payment rows
    Db-->>Driver: Return row data
    Driver-->>ORM: Expose result set
    ORM->>Init: Process each row
    Init-->>ORM: Resolve concrete entity
    ORM-->>App: Return payment list
```
1. **Code** runs the JPQL query through **Session**. The `from Payment` clause makes the query polymorphic over the payment hierarchy, so it can return either kind. `Payment.class` declares the expected Java result type; it does not widen the query.
2. **Session** uses **JDBC** to execute a select. The query for this mapping selects the discriminator and the state needed by both concrete types.
3. **JDBC** sends the select to **Postgres**. The database applies the ordering and limit while working with rows, not Java objects.
4. **Postgres** returns row data to **JDBC**. Each row carries the kind value that Hibernate needs.
5. **JDBC** exposes a `ResultSet` to **Session**, giving Hibernate access to the returned column values.
6. **Session** processes each row through **Loader**. For entity results, Hibernate's `EntityInitializerImpl` reads the identifier and resolves the concrete mapping using the discriminator.
7. **Loader** resolves the entity for **Session**. Hibernate uses an `EntityKey` based on the hierarchy's root entity name and identifier to find an existing managed instance. If none exists, Hibernate creates the concrete instance and fills its mapped state.
8. **Session** returns the list to **Code**. Its declared element type is `Payment`; an element for a `CARD` row is a `CardPayment`.

The **root query** doesn't need a join between payment kinds. The **card query** still reads `payment`, but Hibernate adds a discriminator restriction. Here are equivalent PostgreSQL selects for the two methods with a limit of ten, not exact copies of generated SQL:

```sql
select id, payment_type, amount_minor, authorization_code, bank_reference
from payment
order by id
limit 10;

select id, amount_minor, authorization_code
from payment
where payment_type = 'CARD'
order by id
limit 10;
```

The same application thread runs the store method, drives synchronous JDBC, and assembles the result objects. PostgreSQL does the database work. Hibernate doesn't start a thread for each subtype or issue a follow-up query to find out which class to instantiate. The factory's mappings are shared; the session's persistence context is not. Don't share one `EntityManager` across request threads.

### See It Yourself

Add these logger levels to your local `application.yml` and run the integration test in the final section. `org.hibernate.SQL` shows the statements, and `org.hibernate.orm.jdbc.bind` shows values bound through JDBC. Look for the two inserts at flush, then compare the root and card selects. If the discriminator appears as a SQL literal, it won't appear as a separate binding. Keep bind tracing off in production: it can expose payment references and other application data.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

**Key points**
- Hibernate builds the discriminator mapping at startup; it applies that mapping to individual objects and rows at runtime.
- An insert uses the concrete object's mapping; a root query resolves the concrete mapping from the row.
- A flush executes pending changes but does not commit them.
- A lookup in a populated persistence context does not by itself prove that Hibernate reconstructed an entity from a row.

## Protect the Table in Production

The most common schema mistake is to take a rule about one Java subtype and enforce it on the whole table. This change rejects valid transfers because they have no authorization code. If transfers already exist, the migration itself can fail.

```sql
alter table payment
    alter column authorization_code set not null; -- Wrong: this also applies to TRANSFER rows.
```

Instead, leave the subtype columns nullable and add a **check constraint**, a database rule that tests the proposed row. Require the right field and forbid the sibling field. The second half matters: a card row carrying a bank reference is ambiguous data, even if Hibernate would ignore that field when constructing the card entity.

```mermaid
flowchart TD
    Proposed["Proposed payment row"] --> Common["Shared column rules"]
    Common -->|Fails| Reject["Reject row"]
    Common -->|Passes| Shape["Type and field check"]
    Shape -->|CARD shape| Accept["Row passes these rules"]
    Shape -->|TRANSFER shape| Accept
    Shape -->|Neither shape| Reject
```
1. A **Proposed payment row** must satisfy the **Shared column rules**, including an ID, a non-null discriminator, and a positive amount.
2. If the row **Fails** a shared rule, **Reject row** is the outcome. If it **Passes**, the **Type and field check** must also hold. The picture shows logical requirements, not a promised evaluation order in PostgreSQL.
3. A **CARD shape** reaches **Row passes these rules** only when the authorization code is present and the bank reference is null.
4. A **TRANSFER shape** reaches **Row passes these rules** only when the bank reference is present and the authorization code is null.
5. **Neither shape** leads to **Reject row**. This includes unsupported discriminator values and rows with the wrong combination of fields.

Use this as the initial schema in `db/payment.sql`:

```sql
create table payment (
    id bigint primary key,
    payment_type varchar(16) not null,
    amount_minor bigint not null check (amount_minor > 0),
    authorization_code varchar(64),
    bank_reference varchar(64),
    constraint payment_kind_check check (
        -- Right: require the fields that match this row's discriminator.
        (payment_type = 'CARD' and authorization_code is not null and bank_reference is null)
        or
        (payment_type = 'TRANSFER' and bank_reference is not null and authorization_code is null)
    )
);
```

The separate `NOT NULL` on `payment_type` matters. In PostgreSQL, a check rejects a row when its expression is false, not when it evaluates to unknown. Comparisons against a null discriminator can produce unknown. The column constraint closes that gap. To verify the shape rule independently of Java, try this statement on its own in a development database. PostgreSQL rejects it because a card needs an authorization code.

```sql
insert into payment (id, payment_type, amount_minor)
values (999, 'CARD', 4500); -- Rejected by payment_kind_check.
```

### Watch Real Queries, Not the Number of Tables

One table eliminates joins between subtype tables, but it doesn't make a root entity query cheap. The root select can read state for all mapped kinds, and a large result leaves more managed objects in the persistence context. Null columns don't take the same space as populated values in PostgreSQL. Measure how wide the actual rows and results are rather than using the number of declared columns as a proxy.

For a busy card-only screen, test an index on `(payment_type, id)` with representative data. The first column supports the equality test; the second supports ordered retrieval within that kind. If cards make up most rows, PostgreSQL may prefer another plan. The index also adds work to writes. Use the actual plan to decide whether to keep it.

```sql
create index payment_type_id_idx on payment (payment_type, id);

explain (analyze, buffers)
select id, amount_minor, authorization_code
from payment
where payment_type = 'CARD'
order by id
limit 10;
```

`EXPLAIN ANALYZE` executes the query. Compare plans and buffer usage on representative data before adding the index to a migration. For a live table, plan how to build the index without making the normal write workload wait on a regular index build.

### Deploy New Types Before Writing Them

Adding a subtype changes both the schema and what a reader can understand. First add the nullable columns and extend the row check to accept the new shape while still enforcing the old ones. Then deploy readers that recognize the new discriminator. Only after those readers are in place should writers start emitting it.

That ordering matters because an old process can run the root query and receive a discriminator it can't map. Include background workers and rollback versions in the rollout plan. A schema that accepts a new value doesn't make old Java code able to read it.

**Key points**
- Enforce subtype requirements with discriminator-aware checks, not unconditional `NOT NULL` constraints.
- Measure the actual root and subtype queries before making indexing decisions.
- Treat discriminator values as a compatibility contract between the database and every reader.

## What Single Table Inheritance Is NOT

### Not a Mapped Superclass

A **mapped superclass** supplies field mappings to entities that extend it. The superclass itself isn't an entity you can query. If the only shared concept is that otherwise unrelated entities have an ID and timestamps, you may need reusable mappings, not a common entity type. Here, `Payment` is a query target on purpose.

### Not a Mutable Type Field

The discriminator identifies the mapped class of the row. It isn't a business status such as `PENDING` or `SETTLED`. If you update `payment_type` directly, an instance already managed as `CardPayment` doesn't become a `BankTransferPayment`. Model a value that changes during a payment's lifetime as a separate field. If a payment's kind itself regularly changes, reconsider whether it belongs in the class hierarchy.

### Not Joined Inheritance

**Joined inheritance** stores the common fields in a root table and the extra fields in subtype tables linked by the same identifier. That lets a subtype table require its own fields with `NOT NULL`, but reading a complete subtype instance generally requires a join. Consider it when subtype-owned columns and constraints matter more than keeping the hierarchy in one table.

```mermaid
flowchart TD
    Reuse["Only reusing field mappings"] -->|Yes| Super["Consider a mapped superclass"]
    Reuse -->|No| Fixed["Does the type stay fixed"]
    Fixed -->|No| State["Model changing state as data"]
    Fixed -->|Yes| Own["Need subtype-owned tables"]
    Own -->|Yes| Joined["Consider joined inheritance"]
    Own -->|No| Single["Consider single table inheritance"]
```
1. Start at **Only reusing field mappings**. If **Yes**, **Consider a mapped superclass** because shared field mappings don't require a queryable common entity. If **No**, go to **Does the type stay fixed**.
2. At **Does the type stay fixed**, a **No** leads to **Model changing state as data**. A **Yes** leads to **Need subtype-owned tables**, because a stable type can be a candidate for entity inheritance.
3. At **Need subtype-owned tables**, **Yes** leads to **Consider joined inheritance**, where each subtype can own its field constraints. **No** leads to **Consider single table inheritance**, where all kinds share a table and conditional constraints enforce row shape.

**Key points**
- A mapped superclass shares mapping declarations without providing a polymorphic query target.
- Use a discriminator for a stable entity type, not a changeable business status.
- Choose single table over joined inheritance for a reason, not because it saves annotations.

## Putting It All Together

Verify the mapping against PostgreSQL. The important test isn't that `new CardPayment(...)` creates a card object. It's that Hibernate can insert both kinds, discard the original instances, and reconstruct the right classes from rows in the shared table.

In a Java 25 Spring Boot 4.2.0 Maven project, use `spring-boot-starter-data-jpa`, the PostgreSQL JDBC driver `org.postgresql:postgresql`, and the test-scoped `spring-boot-starter-test`. Put the application class in `com.example.payments` alongside the entities so Boot discovers them.

```java
package com.example.payments;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class PaymentApplication {
    public static void main(String[] args) {
        SpringApplication.run(PaymentApplication.class, args);
    }
}
```

Point `application.yml` at an empty, dedicated test database. `ddl-auto: validate` asks Hibernate to check its mapping against the existing schema instead of creating it. It doesn't verify that your check constraints enforce the business rules you intended; apply the SQL explicitly and test those rules as database behavior.

```yaml
spring:
  datasource:
    url: "${PAYMENTS_DB_URL:jdbc:postgresql://localhost:5432/payments}"
    username: "${PAYMENTS_DB_USER:payments}"
    password: "${PAYMENTS_DB_PASSWORD}"
  jpa:
    hibernate:
      ddl-auto: validate
```

With the database and role already created, apply the schema and run the test. Set `PAYMENTS_DB_PASSWORD` for the application; provide the same database credentials to `psql` through its password prompt or password file.

```bash
psql -v ON_ERROR_STOP=1 -h localhost -U payments -d payments -f db/payment.sql
mvn -Dtest=PaymentMappingTest test
```

```mermaid
flowchart LR
    Schema["Apply schema"] --> Write["Persist both types"]
    Write --> Clear["Flush and clear"]
    Clear --> Root["Query Payment"]
    Root --> Sub["Query CardPayment"]
    Sub --> Rollback["Roll back test rows"]
```
1. **Apply schema** creates the table and its constraints before the application validates the mapping.
2. **Persist both types** gives Hibernate a card and a transfer to insert, with distinct IDs and kind-specific values.
3. **Flush and clear** writes the pending inserts and empties the persistence context. The rows are still visible inside the test transaction, but Hibernate no longer holds the original objects there.
4. **Query Payment** reads both rows and proves that the root query reconstructs two different concrete classes.
5. **Query CardPayment** checks that the subtype filter excludes transfers. The returned card is the same managed instance that the preceding query loaded.
6. **Roll back test rows** discards the test inserts so the next run can use the same IDs.

```java
package com.example.payments;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import jakarta.persistence.EntityTransaction;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertSame;

@SpringBootTest
class PaymentMappingTest {
    private final EntityManagerFactory factory;

    @Autowired
    PaymentMappingTest(EntityManagerFactory factory) {
        this.factory = factory;
    }

    @Test
    void reloadsEachConcretePaymentFromTheTable() {
        try (EntityManager entityManager = factory.createEntityManager()) {
            EntityTransaction transaction = entityManager.getTransaction();
            transaction.begin();
            try {
                PaymentStore store = new PaymentStore(entityManager);
                CardPayment originalCard = new CardPayment(101L, 4_500L, "auth-101");
                store.add(originalCard);
                store.add(new BankTransferPayment(102L, 8_200L, "bank-102"));

                assertSame(originalCard, entityManager.find(Payment.class, 101L)); // Not a read-back check.
                entityManager.flush();
                entityManager.clear(); // Force the queries below to load fresh instances.

                List<Payment> payments = store.list(10);
                assertEquals(2, payments.size());
                CardPayment card = assertInstanceOf(CardPayment.class, payments.get(0));
                BankTransferPayment transfer =
                        assertInstanceOf(BankTransferPayment.class, payments.get(1));

                assertNotSame(originalCard, card);
                assertEquals("auth-101", card.authorizationCode());
                assertEquals("bank-102", transfer.bankReference());

                List<CardPayment> cards = store.listCards(10);
                assertEquals(1, cards.size());
                assertSame(card, cards.getFirst());
            } finally {
                if (transaction.isActive()) {
                    transaction.rollback();
                }
            }
        }
    }
}
```

The two `assertSame` calls establish different facts. Before `clear`, `find` can return the object supplied to `persist`; that check alone could pass without reading the table. After `clear`, the root query has to rebuild the card. The following subtype query finds the same row and resolves it to that newly managed instance. Together, the checks distinguish reconstructing a type from reusing an object's identity.

**Key points**
- Test with at least one row of every concrete type and a query against the root entity.
- Flush and clear before asserting that Hibernate reconstructs the right types from stored rows.
- Use single table inheritance when cross-type reads matter and one table can express each subtype's data rules clearly.
