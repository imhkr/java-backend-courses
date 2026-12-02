# Basic Types and Column Mapping

You add a price and a stock count to the catalog service. A new product costs `19.90`, has zero units in stock, and has not been reviewed. The Java object looks right. Then you inspect the database and find that a fractional price was rounded and that two products share the same SKU, the code your warehouse uses to identify an item.

The problem is not how to write an `INSERT`. It is deciding which values mean something to the business, how Java represents them, and which rules the database must enforce even when a different application writes to the same table.

Jakarta Persistence, or JPA, gives you annotations to describe that agreement. Hibernate is the JPA provider in this application: it reads the annotations, turns entity operations into SQL, and uses JDBC, Java's database access API, to exchange values with PostgreSQL.

After the change, prices use exact decimal arithmetic, zero stock means a known empty shelf, and PostgreSQL rejects duplicate SKUs. Unknown stock counts are not supported by this mapping. You can point to the Java field, the SQL column, and the rule that connects them.

**A basic mapping tells JPA how to store and retrieve one entity attribute as a value in a database column.**

## Start With the Values

An entity is a Java object whose identity and persistent state are managed by JPA. Here, one `CatalogItem` represents one row in `catalog_item`. An attribute is a piece of that object's state, such as `unitPrice`. A basic attribute carries a value rather than a reference to another entity. For this lesson, each persistent attribute maps to one column.

Start with what the value means. `sku` is text even if a warehouse issues codes made up entirely of digits: `00042` is not the same code as `42`. `unitPrice` is a decimal amount in the catalog's single currency, so use `BigDecimal`. `stockQuantity` is a whole number; zero means the count is known and the shelf is empty. `reviewed` is a `Boolean` because the catalog distinguishes `true` for approved, `false` for declined, and `null` for not yet reviewed.

```mermaid
flowchart LR
    Item["CatalogItem"]
    Sku["sku: String → varchar(40)"]
    Price["unitPrice: BigDecimal → numeric(12,2)"]
    Stock["stockQuantity: int → integer"]
    Review["reviewed: Boolean → boolean"]
    Label["Display label: computed only"]
    Item --> Sku
    Item --> Price
    Item --> Stock
    Item --> Review
    Item --> Label
```
1. `CatalogItem` holds the values the catalog reads and writes together.
2. `sku: String → varchar(40)` stores the warehouse code as text, keeping any leading zeros.
3. `unitPrice: BigDecimal → numeric(12,2)` stores the price as a decimal with two places after the decimal point.
4. `stockQuantity: int → integer` stores a whole-number count. The application does not model unknown stock.
5. `reviewed: Boolean → boolean` stores either Boolean value or SQL `NULL`, preserving all three meanings.
6. `Display label: computed only` combines values already on the object. It does not need another column to keep in sync.

For `numeric(12,2)`, **precision** is the total number of digits and **scale** is the number of digits after the decimal point. That leaves ten places before the decimal point. The largest positive value that fits is `9999999999.99`. A declaration like this is a business decision: if someone offers the catalog a price of `19.999`, do you reject it or round it? The SQL type alone does not express your answer.

A Java primitive such as `int` cannot represent `null`. Its wrapper type, `Integer`, can. That distinction matters on both reads and writes. If an existing nullable column can contain `NULL`, mapping it to `int` does not turn those rows into zeros. Hibernate cannot assign a database null to the primitive. Conversely, mapping a required count to `Integer` lets Java represent `null`. Reject it in Java for earlier feedback, and use `NOT NULL` to enforce the requirement for every database writer.

Make important column names explicit. `@Column(name = "unit_price")` lets the Java name follow Java conventions and the database name stay stable when you rename a field. You can omit `@Column` for a straightforward attribute, but then the naming conventions configured for the application determine the resulting SQL name.

**Key points**
- Choose the Java type for the meaning of the value, not just its appearance.
- A primitive cannot carry SQL `NULL`; a wrapper can.
- Precision limits total digits, while scale specifies fractional digits.
- Explicit column names keep Java refactoring separate from schema changes.

## Map the Entity and Own the Schema

The mapping and the database schema are two separate parts of the agreement. The mapping tells Hibernate which values to read and write. The schema, the database's definition of tables and constraints, tells PostgreSQL what it can store and what it must reject. Write both so you can review them together.

```mermaid
flowchart LR
    Java["CatalogItem.java"]
    Mapping["Hibernate mapping"]
    Sql["Versioned SQL"]
    Table["catalog_item table"]
    Validation["Startup schema validation"]
    Java --> Mapping
    Sql --> Table
    Mapping --> Validation
    Table --> Validation
```
1. `CatalogItem.java` names the table and columns and supplies the Java types and mapping annotations.
2. `Hibernate mapping` is Hibernate's interpretation of that class, which it uses to generate SQL and move values.
3. `Versioned SQL` records how the database schema is created or changed. Apply it before starting an application that requires the change.
4. `catalog_item table` is what PostgreSQL actually stores and enforces, regardless of who issues the SQL.
5. `Startup schema validation` compares parts of the Hibernate mapping with the existing database schema. It catches some mismatches early, but it is not proof that every business constraint exists.

Put this class in `CatalogItem.java`. The identifier is assigned by the caller to keep the example focused on column mapping.

```java
package com.example.catalog;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.Objects;

import jakarta.persistence.Access;
import jakarta.persistence.AccessType;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "catalog_item")
@Access(AccessType.FIELD)
public class CatalogItem {

    @Id
    @Column(name = "id")
    private Long id;

    @Column(name = "sku", nullable = false, length = 40)
    private String sku;

    @Column(name = "unit_price", nullable = false, precision = 12, scale = 2)
    private BigDecimal unitPrice;

    @Column(name = "stock_quantity", nullable = false)
    private int stockQuantity;

    @Column(name = "reviewed")
    private Boolean reviewed;

    protected CatalogItem() {
    }

    public CatalogItem(long id, String sku, BigDecimal unitPrice, int stockQuantity) {
        this.id = id;
        Objects.requireNonNull(sku, "sku");
        if (sku.isEmpty() || sku.codePointCount(0, sku.length()) > 40) {
            throw new IllegalArgumentException("SKU must contain 1 to 40 characters");
        }
        this.sku = sku;
        changePrice(unitPrice);
        if (stockQuantity < 0) {
            throw new IllegalArgumentException("Stock quantity must not be negative");
        }
        this.stockQuantity = stockQuantity;
    }

    public void changePrice(BigDecimal price) {
        Objects.requireNonNull(price, "price");
        if (price.signum() < 0) {
            throw new IllegalArgumentException("Price must not be negative");
        }
        BigDecimal exactPrice = price.setScale(2, RoundingMode.UNNECESSARY);
        if (exactPrice.precision() > 12) {
            throw new IllegalArgumentException("Price does not fit numeric(12,2)");
        }
        this.unitPrice = exactPrice;
    }

    public void recordReview(boolean approved) {
        this.reviewed = approved;
    }

    public String displayLabel() {
        return sku + " at " + unitPrice.toPlainString();
    }
}
```

**Field access** means Hibernate uses the fields for persistent state rather than calling getters and setters. The explicit `@Access(AccessType.FIELD)` makes the choice visible; with these annotations placed on the fields, it also matches the access strategy JPA would infer from the field-level `@Id`. `displayLabel()` is a method, not a field, so it is not mapped. If you add an instance field for a derived value, mark that field with `jakarta.persistence.Transient` to exclude it from the mapping.

The public constructor and `changePrice()` guard the values written through this API. `RoundingMode.UNNECESSARY` permits `19.900`, which can become `19.90` exactly, but throws `ArithmeticException` for `19.999`. Hibernate uses the protected no-argument constructor when loading a normal entity instance. It then sets mapped state directly, so the public constructor and `changePrice()` are not read-time validators.

Use this SQL as the initial migration, meaning a reviewed, versioned change to the database. For a local database, the same file can be applied directly.

```sql
create table catalog_item (
    id bigint primary key,
    sku varchar(40) not null,
    unit_price numeric(12, 2) not null,
    stock_quantity integer not null,
    reviewed boolean,
    constraint uq_catalog_item_sku unique (sku),
    constraint ck_catalog_item_sku_nonempty check (sku <> ''),
    constraint ck_catalog_item_price_nonnegative
        check (unit_price >= 0 and unit_price <> 'NaN'::numeric),
    constraint ck_catalog_item_stock_nonnegative check (stock_quantity >= 0)
);
```

The migration owns uniqueness and the nonnegative checks. There's no need to repeat uniqueness as `@Column(unique = true)` just to make Hibernate read or write the column. The explicit `NaN` check excludes PostgreSQL's special numeric value for “not a number,” which `BigDecimal` cannot represent. Declaring `numeric(12,2)` also makes PostgreSQL round input to the declared scale before it checks the stored value; the migration does not enforce the Java API's reject-instead-of-round rule for incoming prices.

Configure the application to validate rather than create or update the table. This example assumes a Spring Boot application with `spring-boot-starter-data-jpa`, the PostgreSQL JDBC driver, and the entity package in its scan scope.

```yaml
spring:
  datasource:
    url: "${CATALOG_JDBC_URL}"
    username: "${CATALOG_DB_USER}"
    password: "${CATALOG_DB_PASSWORD}"
  jpa:
    hibernate:
      ddl-auto: validate
```

`ddl-auto: validate` is a check, not a migration runner. Apply the migration first. In particular, do not infer that the unique and check constraints are present just because the application starts.

**Key points**
- Place mapping annotations consistently on fields when you choose field access.
- `@Column` describes the mapping; applied SQL defines what PostgreSQL enforces.
- Java guards give callers early feedback, but loading with field access bypasses them.
- Run migrations before deploying code that needs the new schema.

## Under the Hood

Follow one value, `new BigDecimal("19.90")`, from the field declaration to a database write and back. The work splits into two parts: Hibernate builds a reusable mapping at startup, then uses it for individual transactions at runtime.

### Startup: From Annotations to a Runtime Mapping

Spring Boot supplies the entity classes to the JPA provider when it builds the `EntityManagerFactory`. An `EntityManagerFactory` is the long-lived object that creates `EntityManager` instances. An `EntityManager` provides access to a persistence context, which tracks the entity instances managed by that context. Hibernate's factory implementation is `SessionFactoryImpl`.

Hibernate's annotation processing turns the class into mapping metadata: a structured description of its table, identifier, and persistent attributes. `@Entity` makes `CatalogItem` a mapped entity, `@Table` names its table, and field access tells Hibernate where to read and write values. The `@Column` attributes supply details such as the explicit logical column name, length, precision, scale, and nullability. Hibernate applies its physical naming strategy to resolve the SQL column name. With validation enabled, Hibernate also inspects the existing schema during startup.

The runtime mapping separates the Java representation from the database transport. Hibernate uses `BasicAttributeMapping` for ordinary basic attributes such as `unitPrice`. Its `JavaType` describes the Java-side value, such as how to compare it. Its `JdbcType` describes the JDBC-side value, including how to bind it to a statement and extract it from a result. For `unitPrice` in this example, the Java representation is `BigDecimal`, and the SQL representation is a decimal number.

This separation is useful because a SQL column declaration is not a Java setter. `scale = 2` does not modify the `BigDecimal` in your object, and using `BigDecimal` does not guarantee that an already deployed table has a decimal column. Hibernate knows how to transport your value; PostgreSQL applies the rules of the column it receives the value into.

### Runtime: From a Field to a Parameter and Back

In the example below, an application thread runs an ordinary synchronous JDBC transaction. To **flush** is to send pending changes to the database, not necessarily to commit them. The sequence shows a new item, an explicit flush, and a later read in a fresh persistence context. It leaves out transaction begin and commit to focus on value mapping.

```mermaid
sequenceDiagram
    participant App as App
    participant EM as EntityManager
    participant Hibernate as Hibernate
    participant JDBC as JDBC
    participant PG as PostgreSQL
    App->>EM: Persist CatalogItem
    EM->>Hibernate: Manage item and queue insert
    App->>EM: Flush pending changes
    EM->>Hibernate: Execute pending insert
    Hibernate->>JDBC: Bind values and execute
    JDBC->>PG: Send insert and values
    PG-->>JDBC: Report insert result
    JDBC-->>Hibernate: Return update count
    App->>EM: Find item in fresh context
    EM->>Hibernate: Load item by id
    Hibernate->>JDBC: Bind id and execute query
    JDBC->>PG: Send select and id
    PG-->>JDBC: Return matching row
    JDBC-->>Hibernate: Expose row as ResultSet
    Hibernate-->>EM: Provide populated item
    EM-->>App: Return managed item
```
1. `App` calls `EntityManager.persist()` with a `CatalogItem` that already has an assigned identifier.
2. `EntityManager` passes the operation to `Hibernate`, which manages the instance and queues its insert. A pending insert is not yet a stored row.
3. `App` calls `EntityManager.flush()` so this example sends the SQL at a known point.
4. `EntityManager` asks `Hibernate` to execute the pending insert using the table and column mapping built at startup.
5. `Hibernate` binds mapped values to a `JDBC` prepared statement, a SQL statement with parameter placeholders. The decimal price is bound as a decimal value.
6. `JDBC` sends the insert and its parameters to `PostgreSQL`. The database applies the target column types and checks the table's constraints.
7. `PostgreSQL` reports the insert result to `JDBC`. In this successful path, one row was inserted in the current transaction.
8. `JDBC` returns the update count to `Hibernate`, which finishes the insert operation. This is not a commit.
9. After the write commits, `App` calls `EntityManager.find()` in a fresh persistence context so the read cannot return the original managed instance.
10. `EntityManager` asks `Hibernate` to load the item by its identifier. For this example, no second-level cache is configured.
11. `Hibernate` binds the identifier and asks `JDBC` to execute the select.
12. `JDBC` sends the select and identifier to `PostgreSQL`, which looks up the row by its primary key.
13. `PostgreSQL` returns the matching row to `JDBC`, including the stored decimal price and SQL `NULL` for `reviewed`.
14. `JDBC` exposes the row to `Hibernate` as a `ResultSet`, the JDBC interface for reading query results.
15. `Hibernate` extracts the values, populates a `CatalogItem`, and provides the managed instance to `EntityManager`.
16. `EntityManager` returns the managed item to `App`. Its `unitPrice` came from the row, not from a call to `changePrice()`.

On the write path, Hibernate's `SessionImpl` handles the persistence operation. Its persistence context tracks identity so that the same entity key does not acquire two managed instances in that context. The key pairs the entity's identity mapping with its identifier value. An `ActionQueue` holds pending work such as the `EntityInsertAction` for this item. Hibernate can therefore track a new object immediately without sending a separate SQL statement each time application code changes a field.

For the insert, Hibernate uses the mapped JDBC value binder to supply the price to the `PreparedStatement`. The usual `BigDecimal` binding calls `PreparedStatement.setBigDecimal()`. This sends a parameter value, not decimal text interpolated into the SQL. The same mapping controls the reverse direction: the extractor reads the value using `ResultSet.getBigDecimal()`, and Hibernate puts the resulting `BigDecimal` into the entity field.

The thread calling `flush()` waits for the synchronous JDBC operation. PostgreSQL executes the SQL on the server; Hibernate does not put the insert on an application background thread. If the server waits for a conflicting write to resolve, your application thread and its checked-out connection can remain occupied. Moving the flush call changes where you wait, not whether the database must do the work.

### See It Yourself

Add these logging levels to the local `application.yml`, then persist and read back an item with ID `101`, SKU `BOLT-M8`, and price `19.90`. Make the read a separate transaction with a fresh persistence context.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
    org.hibernate.orm.jdbc.extract: TRACE
```

Look for the insert with placeholders, the decimal parameter in the bind logs, and the extracted decimal in the read. Do not assume the order of columns from the field declaration. To check what PostgreSQL actually stored after commit, query the table directly:

```sql
select sku, unit_price, pg_typeof(unit_price) as price_type,
       scale(unit_price) as stored_scale, reviewed is null as unreviewed
from catalog_item
where id = 101;
```

For this item, `price_type` is `numeric`, `stored_scale` is `2`, and `unreviewed` is true. The bind log tells you what Hibernate sent; the query tells you what the database kept. Disable value-level tracing after the experiment. It can expose data and generate substantial log volume on a busy service.

**Key points**
- Hibernate builds the mapping once and uses it for each operation.
- `JavaType` and `JdbcType` describe different sides of a mapped value.
- A flush executes pending SQL; a commit makes the transaction's changes durable.
- Inspect both JDBC parameters and stored values when diagnosing a mapping.

## Design for Bad Inputs and Concurrent Writes

A mapping that works for one insert can still fail on a busy system. Two requests may race to claim the same SKU. An import job may bypass the entity constructor. An older service may still write rows as you add a constraint. Decide which layer rejects each failure and what the caller experiences when it does.

```mermaid
flowchart TD
    Input["Incoming price and SKU"] --> Check["Java value checks"]
    Check -->|Invalid value| Reject["Reject before SQL"]
    Check -->|Valid value| Insert["Insert into PostgreSQL"]
    Insert --> Decision["Database constraint checks"]
    Decision -->|Constraint satisfied| Commit["Commit transaction"]
    Decision -->|Constraint violated| Rollback["Roll back transaction"]
```
1. `Incoming price and SKU` contains values from a caller, which may be a user request or an import.
2. `Java value checks` apply the rules the API can decide without looking at shared database state, such as whether the price needs rounding.
3. `Reject before SQL` returns an error for an invalid value without attempting the write.
4. `Insert into PostgreSQL` sends validly shaped values to the database. Another writer may already be inserting the same SKU.
5. `Database constraint checks` enforce the table's constraints, including uniqueness across writers.
6. `Commit transaction` makes the successful write final if no later operation fails.
7. `Roll back transaction` abandons the failed write. Translate a known SKU violation at the application boundary rather than continuing in the failed transaction.

### Do Not Start With a Binary Fraction

The following class compiles and runs. The first method is wrong for a catalog price because the input has already been represented as a binary floating-point approximation. The second constructs the decimal directly from the exact input text.

```java
package com.example.catalog;

import java.math.BigDecimal;

public final class PriceInputs {

    public static BigDecimal fromApproximateInput() {
        return new BigDecimal(19.90); // Wrong: captures the binary double approximation.
    }

    public static BigDecimal fromDecimalText() {
        return new BigDecimal("19.90"); // Right: preserves the exact decimal input.
    }

    public static void main(String[] args) {
        System.out.println(fromApproximateInput().equals(fromDecimalText()));
        System.out.println(fromDecimalText().toPlainString());
    }
}
```

This prints `false` and `19.90`, on separate lines. If a pricing calculation or input parser gives you a `double`, converting at the entity boundary does not recover information already lost upstream. Carry `BigDecimal` or exact decimal text from the boundary if the contract is decimal.

### Do Not Use a Read as a Uniqueness Guarantee

The following query is useful for early feedback, but a result of `false` can become stale before an insert. In particular, two writers can both see `false`. It does not reserve `BOLT-M8`.

```sql
-- Wrong as a guarantee: a concurrent writer can insert after this query.
select exists (
    select 1 from catalog_item where sku = 'BOLT-M8'
);
```

The right approach is the named `uq_catalog_item_sku` constraint in the migration. PostgreSQL uses a unique index to enforce it. If two transactions insert the same SKU, one can wait for the other to finish before it can tell whether the key is available. If the other transaction commits its insert, the conflicting insert fails. If it rolls back, the waiting insert can proceed provided no other rule is violated.

That wait matters under load. A batch that holds a transaction open while it calls another service can tie up other writers and their database connections. Keep the write transaction short. If your API reports that a SKU is already taken, base that response on the specific constraint violation, not on every database error. Retrying an unchanged request after a confirmed duplicate does not fix it.

### Plan for Old Rows and Old Writers

A required column is easy to add to an empty table. On a live table, a new stock requirement can mean checking existing rows and changing every writer, including jobs that do not use Hibernate. For example, inspect missing counts before a migration makes a previously nullable column required:

```sql
select count(*) as rows_without_stock
from catalog_item
where stock_quantity is null;
```

Run this against the old schema as a diagnostic, not as a gate that proves no future writer can insert `NULL`. On a large table it can itself take work. Define a backfill rule before adding the constraint: if a missing count means “not counted,” replacing it with zero makes the application lie. Coordinate the rollout so compatible writers populate the value, repair existing data in manageable batches, and then add the constraint. Consider the database work and locks involved before changing a busy table.

**Key points**
- Preserve exact decimal input before it reaches the entity.
- Validate local value rules in Java and enforce shared invariants in PostgreSQL.
- A uniqueness lookup cannot replace a unique constraint under concurrency.
- Backfill according to business meaning, not just what makes a migration pass.

## What Basic Column Mapping Is NOT

The field declaration, the Java method that sets it, and the SQL definition are easy to mistake for three copies of the same rule. They are three different boundaries.

```mermaid
flowchart LR
    Rule["Question about a value"]
    Mapping["Mapping: where it goes"]
    Domain["Java rules: what callers may set"]
    Database["Database rules: what may be stored"]
    Rule --> Mapping
    Rule --> Domain
    Rule --> Database
```
1. `Question about a value` is where you start: are you trying to locate the value, reject a caller's input, or prevent an invalid row?
2. `Mapping: where it goes` names the column and describes how Hibernate represents the value on its way to and from JDBC.
3. `Java rules: what callers may set` reject values through the application API, such as a price that needs rounding.
4. `Database rules: what may be stored` apply to all writers, including SQL scripts and older services.

### Not a Schema Migration

Adding `length = 40` to `@Column` does not resize a deployed column in the validation-only setup. Conversely, a database migration can add a constraint without changing how Hibernate reads or binds that column. Treat a production column change as a database deployment, with a compatibility check for old and new application versions.

### Not Input Validation

`nullable = false` declares that the mapped column is not nullable. It does not make assignment of `null` illegal in Java, and `length = 40` does not truncate a `String` or implement a friendly length check for an API. The constructor supplies that check in this example. The applied `NOT NULL` and `varchar(40)` declarations define the storage rules for all writers. Keep the two in agreement, and test where you expect a failure to surface.

### Not a Relationship or a Value Object Mapping

A basic `Long` can hold a number that happens to match a row in another table. That does not give Hibernate an association, meaning a mapped reference to another entity. Likewise, a price and a currency code are two pieces of information. If the catalog becomes multi-currency and needs to manage the pair as a unit, revisit the model rather than cramming both values into one text column.

**Key points**
- Mapping metadata does not deploy a database change.
- Column annotations are not a substitute for caller-facing validation.
- A scalar value does not become an association merely because it contains an ID.

## Putting It All Together

Test the agreement in both directions. A test that calls a constructor only checks Java. A test that persists and immediately calls `find()` in the same persistence context may get the instance it already has in memory. To check the column mapping, make Hibernate write the row, commit, and then load from a fresh context.

```mermaid
flowchart LR
    Schema["Apply catalog migration"] --> Start["Start with validation"]
    Start --> Write["Write and commit item 101"]
    Write -->|Start the read without a pre-bound EntityManager| Read["Read in a fresh context"]
    Read --> Inspect["Inspect stored columns"]
    Inspect --> Duplicate["Try duplicate in a new transaction"]
```
1. `Apply catalog migration` creates the table, column types, and constraints against which the example runs.
2. `Start with validation` lets Hibernate compare the mapped entity with the existing schema before you exercise writes.
3. `Write and commit item 101` creates the baseline row and completes the transaction.
4. `Read in a fresh context` forces the uncached example to load the mapped fields from PostgreSQL.
5. `Inspect stored columns` checks the actual price, stock, and review state independently of the entity.
6. `Try duplicate in a new transaction` tests the database rule without affecting the committed baseline row.

Run this component against a disposable database with the migration applied. Put the component in the application's scan scope and call its methods through the Spring-managed bean from a nontransactional caller with no thread-bound `EntityManager`, such as a startup runner. If you run both calls in one servlet request, disable Boot's Open EntityManager in View for this demo with `spring.jpa.open-in-view=false`. Each call then gets its own transaction and persistence context. The explicit `flush()` fixes the point where the insert is sent.

```java
package com.example.catalog;

import java.math.BigDecimal;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CatalogMappingExample {

    private final EntityManager entityManager;

    public CatalogMappingExample(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void writeExample() {
        CatalogItem item = new CatalogItem(
                101L, "BOLT-M8", new BigDecimal("19.90"), 0);
        entityManager.persist(item);
        entityManager.flush();
    }

    @Transactional(readOnly = true)
    public String readExample() {
        CatalogItem item = entityManager.find(CatalogItem.class, 101L);
        if (item == null) {
            throw new IllegalStateException("Catalog item 101 was not found");
        }
        return item.displayLabel();
    }
}
```

Call `writeExample()` once, then `readExample()`. The second call returns `BOLT-M8 at 19.90`. Check the database independently: item `101` should have `stock_quantity = 0` and `reviewed IS NULL`. Those values tell different stories. The count is known; the review decision has not been made.

Finally, run this negative check in a new `psql` session after the baseline write commits:

```sql
begin;

-- Same SKU, different primary key: the SKU constraint must reject this row.
insert into catalog_item (id, sku, unit_price, stock_quantity)
values (102, 'BOLT-M8', 19.90, 1);

rollback;
```

Expect a violation of `uq_catalog_item_sku`, not a primary-key violation. The different identifier isolates the rule you are testing. Roll back the failed transaction before issuing more work in that session. The original item remains committed. Together, the round trip and the failed insert show that Hibernate can move the values correctly and that PostgreSQL protects the rule independently.

**Key points**
- Prove a write with a commit and a read from a fresh persistence context.
- Inspect stored values directly when the SQL type or null semantics matter.
- Test a database constraint with an otherwise valid row that violates only that rule.
