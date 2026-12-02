# Enums, Dates, and Converters

An order that was already paid comes back from PostgreSQL as `AWAITING_PAYMENT`. The row still contains the number `1`. A developer inserted `AWAITING_PAYMENT` immediately before `PAID` in the Java enum, so ordinal `1` now names a different constant. The database had been storing positions, not names: a stored position keeps its meaning only while it refers to the same state in every application version that uses it.

The same team has two fields it calls “dates.” `placedAt` records when an order arrived. `promisedOn` records the calendar day the customer was promised. An order placed at `00:15 UTC` can still be placed on the previous day in California. That does not move the promised delivery day back by one.

Returns expose a third problem. A warehouse system expects `D` for a damaged item, but the Java code wants `DAMAGED_ITEM`. Storing the Java name would make the database depend on a spelling the warehouse never asked for. Storing the code as a plain `String` in the entity would let callers supply values the warehouse does not recognize.

After the fix, a row says `PAID`, stores the placement moment and delivery day separately, and uses `D` as the agreed return code. Each value has a meaning you can explain without opening the Java source, and the team can now say which edits require a database migration.

**A basic attribute mapping is the rule that translates one Java entity field to and from one database column.**

## Choose What the Row Means

An entity is a Java object that Jakarta Persistence, commonly called JPA, maps to database data. An attribute is one piece of that object, such as its `status` field. Hibernate is the JPA provider in this lesson: it reads your mapping and performs the work of saving and loading the field. The question to ask first is not “Which annotation do I need?” It is “What should this column mean when I read it without Java?”

```mermaid
flowchart TD
    A["Meaning of the field"] --> B["Closed list of states"]
    A --> C["Calendar day"]
    A --> D["Moment on the timeline"]
    A --> E["Agreed external code"]
    B --> F["OrderStatus as a name"]
    C --> G["LocalDate"]
    D --> H["Instant"]
    E --> I["ReturnReason through a converter"]
```
1. Start with **Meaning of the field**. Decide what must survive a save and a reload before choosing a Java or SQL type.
2. **Closed list of states** leads to **OrderStatus as a name**. Values such as `PAID` belong to a fixed list, and a readable name is a useful storage contract if the team can keep it stable.
3. **Calendar day** leads to **LocalDate**. `2026-12-03` is a year, month, and day, with no clock time or time zone attached.
4. **Moment on the timeline** leads to **Instant**. `2026-12-01T00:15:00Z` identifies the same event no matter where someone views it.
5. **Agreed external code** leads to **ReturnReason through a converter**. A converter is a JPA component with one method for writing the storage value and another for reconstructing the Java value.

An enum is a Java type with a fixed set of named constants. For an ordinary enum with no explicitly declared mapping or custom value, JPA defaults to ordinal storage. An ordinal is the constant’s zero-based position. With the following order, `PAID` is `1`. Insert a constant before `PAID` and old rows containing `1` now decode as the new constant. Delete enough constants and a stored position may no longer be valid at all.

```java
package com.example.ordermapping;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;

enum FragileStatus {
    PLACED,
    PAID,
    SHIPPED
}

@Entity
public class OrdinalOrder {
    @Id
    private Long id;

    private FragileStatus status; // Wrong here: the row stores a position.

    protected OrdinalOrder() {
    }
}
```

Use the example above to recognize the mistake, not as a second entity to include in the runnable example. For the real order, use `@Enumerated(EnumType.STRING)` on an ordinary enum. That stores the constant’s Java name, not the result of `toString()`. Reordering or inserting constants no longer changes the meaning of existing rows. Renaming `PAID` to `PAYMENT_RECEIVED` still does: an old row contains `PAID`, and the new enum no longer has a constant by that name.

Pick a date type by asking whether the value identifies a day or an event. Use `LocalDate` for a promised delivery day and PostgreSQL `date` for its column. Use `Instant` for when an order was placed and PostgreSQL `timestamp with time zone` for its column in this example. Despite the SQL type’s name, PostgreSQL does not preserve the originally supplied time zone or offset in that column. It preserves the moment and renders it using the SQL session’s time zone. Two displays with different offsets can show the same stored value.

`LocalDateTime` is a date and clock reading without an offset or zone. It fits a wall-clock value when that absence is intentional. It does not fit an event timestamp just because the current service runs in UTC. Once you store `2026-12-01T00:15` without its context, another service cannot know which moment you meant. If an appointment must keep both the chosen local time and the location’s time-zone rules, model that information separately rather than expecting an `Instant` to carry it.

**Key points**
- For an ordinary enum, write `@Enumerated(EnumType.STRING)` instead of relying on positional storage.
- Use `LocalDate` for a calendar day and `Instant` for an event that already happened.
- Treat each stored name or code as a contract shared by application versions and database readers.

## Map an Order

The `PurchaseOrder` entity uses one mapping for order status, two built-in date and time mappings, and one converter for the warehouse’s codes. The database schema is explicit. A schema is the set of definitions for tables, columns, and rules that the database enforces. Seeing those definitions next to the Java code makes it easier to detect a mismatch before deployment.

```mermaid
flowchart LR
    A["PurchaseOrder"] --> B["status to status"]
    A --> C["promisedOn to promised_on"]
    A --> D["placedAt to placed_at"]
    A --> E["returnReason to return_reason"]
    E --> F["ReturnReasonConverter"]
```
1. **PurchaseOrder** maps to one row. Each arrow identifies a Java field and the database column that holds its value.
2. **status to status** uses the name mapping. `OrderStatus.PAID` is stored as `PAID`.
3. **promisedOn to promised_on** maps a `LocalDate` to a SQL `date`. The mapping adds no time of day.
4. **placedAt to placed_at** maps an `Instant` to a SQL `timestamp with time zone`. The mapping preserves the location of the event on the timeline, not its original display offset.
5. **returnReason to return_reason** delegates the Java-to-column value conversion to **ReturnReasonConverter**. It writes `D` for `DAMAGED_ITEM` and reconstructs `DAMAGED_ITEM` when it reads `D`.

Put each public type in its own file under `com.example.ordermapping`. Use Spring Boot’s `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. JDBC, short for Java Database Connectivity, is the API through which Hibernate passes typed values to the driver and reads them back. The order identifier is assigned by the caller here so that the example stays focused on attribute mapping.

```java
package com.example.ordermapping;

public enum OrderStatus {
    PLACED,
    PAID,
    SHIPPED
}
```

```java
package com.example.ordermapping;

public enum ReturnReason {
    DAMAGED_ITEM("D"),
    WRONG_ITEM("W");

    private final String code;

    ReturnReason(String code) {
        this.code = code;
    }

    public String code() {
        return code;
    }

    public static ReturnReason fromCode(String code) {
        return switch (code) {
            case "D" -> DAMAGED_ITEM;
            case "W" -> WRONG_ITEM;
            default -> throw new IllegalArgumentException(
                    "Unknown return reason code: " + code);
        };
    }
}
```

The first type argument in `AttributeConverter<ReturnReason, String>` is the Java attribute type. The second is the Java type Hibernate hands to the ordinary JDBC mapping. It is `String`, not a declaration of a particular SQL type or column width. The methods below deliberately preserve `null` in either direction: a missing return reason is not an unknown return reason. An unrecognized non-null code is rejected rather than replaced with a plausible but incorrect reason.

```java
package com.example.ordermapping;

import jakarta.persistence.AttributeConverter;
import jakarta.persistence.Converter;

@Converter(autoApply = false)
public class ReturnReasonConverter
        implements AttributeConverter<ReturnReason, String> {

    @Override
    public String convertToDatabaseColumn(ReturnReason reason) {
        return reason == null ? null : reason.code();
    }

    @Override
    public ReturnReason convertToEntityAttribute(String code) {
        return code == null ? null : ReturnReason.fromCode(code);
    }
}
```

`autoApply = false` makes this an explicit choice at the field. Do not put `@Enumerated` alongside `@Convert` on `returnReason`. An explicitly enumerated attribute is not a portable target for an attribute converter. The two annotations in this entity are on different fields because those fields have different storage contracts. `@Temporal`, the annotation used to select a temporal form for legacy date types, is not needed on either `java.time` field.

```java
package com.example.ordermapping;

import java.time.Instant;
import java.time.LocalDate;
import java.util.Objects;

import jakarta.persistence.Column;
import jakarta.persistence.Convert;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {
    @Id
    private Long id;

    @Enumerated(EnumType.STRING) // Store the name, not the position.
    @Column(name = "status", nullable = false, length = 16)
    private OrderStatus status;

    @Column(name = "promised_on", nullable = false)
    private LocalDate promisedOn;

    @Column(name = "placed_at", nullable = false)
    private Instant placedAt;

    @Convert(converter = ReturnReasonConverter.class) // Store D or W.
    @Column(name = "return_reason", length = 1)
    private ReturnReason returnReason;

    protected PurchaseOrder() {
    }

    public PurchaseOrder(long id, OrderStatus status, LocalDate promisedOn,
                         Instant placedAt, ReturnReason returnReason) {
        this.id = id;
        this.status = Objects.requireNonNull(status);
        this.promisedOn = Objects.requireNonNull(promisedOn);
        this.placedAt = Objects.requireNonNull(placedAt);
        this.returnReason = returnReason;
    }

    public OrderStatus status() {
        return status;
    }

    public LocalDate promisedOn() {
        return promisedOn;
    }

    public Instant placedAt() {
        return placedAt;
    }

    public ReturnReason returnReason() {
        return returnReason;
    }
}
```

Run this SQL against an empty PostgreSQL database before starting the application. A `CHECK` constraint is a rule the database evaluates when a row is written. Unlike a check in a Java constructor, it also applies to another application writing directly to the table. The `return_reason` column is nullable; PostgreSQL allows `NULL` here because the check does not evaluate to false for a null value.

```sql
CREATE TABLE purchase_order (
    id bigint PRIMARY KEY,
    status varchar(16) NOT NULL,
    promised_on date NOT NULL,
    placed_at timestamp with time zone NOT NULL,
    return_reason varchar(1),
    CONSTRAINT purchase_order_status_check
        CHECK (status IN ('PLACED', 'PAID', 'SHIPPED')),
    CONSTRAINT purchase_order_return_reason_check
        CHECK (return_reason IN ('D', 'W'))
);
```

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: ${DB_USER}
    password: ${DB_PASSWORD}
  jpa:
    hibernate:
      ddl-auto: validate
```

Place this in `application.yml`, set `DB_USER` and `DB_PASSWORD`, and point the URL at the database where you created the table. `validate` asks Hibernate to check that the schema is compatible with its mappings at startup instead of asking it to create or alter the table. It does not prove that your `CHECK` constraints reflect the enum constants or that every existing row contains a value the application can read.

**Key points**
- Keep Java field types and SQL column definitions visible together when designing a mapping.
- Apply `@Enumerated` or `@Convert` to a field, not both.
- Preserve absence as `null`; do not disguise an unknown stored code as a valid value.
- Use database constraints to protect writes that bypass the Java application.

## Under the Hood

Hibernate does not inspect `@Convert` every time it saves a return reason. It works out the mapping when it builds the `SessionFactory`, the long-lived object that holds Hibernate’s shared mapping model and creates sessions. A session is Hibernate’s unit of interaction with the database. In JPA application code you normally interact with it through `EntityManager`.

At startup, Hibernate sees `@Id` on a field and uses field access for this entity. Field access means the mapped values come from the fields themselves, not from calls to `status()` or `returnReason()`. Hibernate builds a mapping for each basic attribute. A `BasicAttributeMapping` represents a basic field in the runtime model; the `EntityPersister` for `PurchaseOrder` is Hibernate’s entity-specific component for operations such as reading and writing rows.

The mapping distinguishes two jobs. A `JavaType` describes a Java value and how Hibernate handles it. A `JdbcType` describes how Hibernate binds a value into a JDBC statement and extracts it from a result. The explicit converter adds a translation between the entity value (`ReturnReason`) and the Java value expected by the column mapping (`String`). Hibernate adapts the JPA converter to its own `BasicValueConverter` contract. The name mapping for `OrderStatus`, in contrast, uses Hibernate’s enum type handling. There is no call to `ReturnReasonConverter` when `status` is written.

At run time, a transaction is a group of database operations that commit or roll back as a unit. A persistence context is the set of entity instances and their tracked state associated with the current unit of work. A flush is the step that sends pending changes to the database. The following trace starts with an assigned identifier and an explicit flush, then makes the read go back to the database by clearing the persistence context first.

```mermaid
sequenceDiagram
    participant App
    participant PC as Hibernate
    participant Conv as Converter
    participant SQL as JDBC
    participant DB as PostgreSQL
    App->>PC: persist order
    App->>PC: flush
    PC->>Conv: convert reason to D
    Conv-->>PC: D
    PC->>SQL: bind values and execute insert
    SQL->>DB: insert row
    App->>PC: clear then find order
    PC->>SQL: execute select by id
    SQL->>DB: select row
    DB-->>SQL: row with D
    SQL-->>PC: extract D as String
    PC->>Conv: convert D to reason
    Conv-->>PC: DAMAGED_ITEM
    PC-->>App: loaded order
```
1. **App** calls `persist` and then `flush` on **Hibernate** through `EntityManager`. With this order’s assigned identifier, `persist` makes the entity managed and schedules an insert; `flush` processes that pending write.
2. **Hibernate** obtains the order’s field values and applies the mappings built at startup. For `returnReason`, it calls **Converter**, which returns `D`. Hibernate also obtains the enum name for `status` and prepares the typed date and timestamp values.
3. **Hibernate** passes those values to **JDBC** to bind and execute the insert. Binding is supplying a typed value for a statement placeholder, not pasting text into the SQL. **JDBC** sends the write to **PostgreSQL**, which checks and stores the row within the current transaction.
4. **App** clears the persistence context, then asks **Hibernate** for the order by identifier. Clearing matters because otherwise Hibernate can return the object it already tracks without reading the row or converting `D` back.
5. **Hibernate** asks **JDBC** to run a select by identifier. **JDBC** sends it to **PostgreSQL**, which can read the row written earlier in the same transaction and returns it with `D` in `return_reason`.
6. **JDBC** exposes the selected values as a result set. **Hibernate** extracts `D` from it as a `String`, asks **Converter** to decode it, and receives `DAMAGED_ITEM`.
7. **Hibernate** assembles the loaded entity with the decoded reason and the other mapped values, tracks that instance in the persistence context, and returns it to **App**.

The pending insert is represented by an action in Hibernate’s `ActionQueue`. For this explicit `flush()` call, Hibernate’s `DefaultFlushEventListener` handles the flush and drives execution of pending actions. When the insert runs, Hibernate binds the column values through the JDBC mapping and a `PreparedStatement`, the JDBC object for SQL with parameters. The exact SQL column order is not part of the mapping contract. The mapping’s job is to put each value in the correct parameter slot for the statement Hibernate generated.

On the database read, the complementary JDBC operation extracts values from a `ResultSet`, the JDBC interface for reading selected rows. Hibernate reconstructs a Java enum from the stored name, produces the date and instant values from the typed columns, and invokes `convertToEntityAttribute` for the return reason. If the converter rejects a code, loading the entity fails. A non-null column does not guarantee that a row can be turned into a valid Java object.

These operations run on the thread that calls `EntityManager` in this synchronous example. Hibernate does not start a worker to translate each field. Connection and database I/O are part of the time the caller waits. Conversion itself is ordinary Java work repeated for the values Hibernate actually writes or loads. That is why a short code lookup belongs here, but a warehouse network request does not. A converter should not hold per-request mutable state or assume that every transaction gets a private converter instance.

### See It Yourself

Add these settings to `application.yml` for a local run. Put breakpoints in the two methods of `ReturnReasonConverter`. The write breakpoint should show `DAMAGED_ITEM` being converted to `D`; the read breakpoint should show the reverse after `clear()`. SQL logging shows the insert and select. Parameter binding and result extraction logs help you match the values to those statements. These logs can expose real data, so disable them after investigating.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
    org.hibernate.orm.jdbc.extract: TRACE
```

After running the example in the final section and committing it, inspect the row with the following SQL. This projection renders `placed_at` as a UTC clock reading for inspection; it does not change the stored value or its column type. The expected values are `PAID`, `2026-12-03`, a UTC clock reading of `2026-12-01 00:15:00`, and `D`.

```sql
SELECT status,
       promised_on,
       placed_at AT TIME ZONE 'UTC' AS placed_at_utc,
       return_reason
FROM purchase_order
WHERE id = 1001;
```

**Key points**
- Hibernate builds field mappings at startup and applies them to actual values at run time.
- For this assigned-id insert, `persist()` schedules the write and `flush()` executes it; the transaction still has to commit.
- To observe conversion on read, clear the persistence context before reloading the entity.
- Use parameter and extraction logging selectively because it can reveal application data.

## Change Mappings Without Breaking Old Rows

A rolling deployment replaces application instances gradually, so old and new code use the same database for part of the rollout. Under steady traffic, storage compatibility matters in both directions: new code must read old rows, and any old code still serving requests must be able to read rows the new code writes. Passing a test against a fresh database proves neither.

```mermaid
flowchart TD
    A["Proposed storage change"] --> B{"Can both versions read it?"}
    B -->|Yes| C["Check database rules"]
    B -->|No| D["Deploy compatible readers"]
    D --> C
    C --> E["Enable new writes"]
    E --> F["Migrate old rows if needed"]
    F --> G["Retire old representation"]
```
1. Start at **Proposed storage change** when you add a code, rename a stored name, or change a column’s interpretation.
2. At **Can both versions read it?**, test against old and new values. A **Yes** goes to **Check database rules**. A **No** goes to **Deploy compatible readers**: ship code that accepts the required values while writes still use the old representation.
3. From **Deploy compatible readers**, move to **Check database rules** once all active readers can decode the new representation. Verify that column widths and constraints allow what the application is about to write.
4. At **Enable new writes**, start emitting the new value only after readers and database rules are ready. This avoids creating rows that an instance still in service cannot load.
5. At **Migrate old rows if needed**, rewrite legacy values if the change calls for it. You do not need to rewrite old rows just to add a new code. If you do rewrite them, finish or fence off old writers that can reintroduce the legacy value.
6. At **Retire old representation**, remove support for the old value only after the database and all remaining writers no longer depend on it. Keep the necessary reader compatibility if rollback to an older release is still an option.

Suppose the warehouse changes the wrong-item code from `W` to `I`. A compatibility release can read both codes while continuing to write `W`. Only after that release is everywhere and the database allows `I` should a writer switch to `I`. After old writers are gone, you can move old rows and later remove `W` from both the reader and the constraint. The following is the decoding feature of that compatibility release, shown as a separate converter. It is an alternative to `ReturnReasonConverter`, not an additional mapping on the same field.

```java
package com.example.ordermapping;

import jakarta.persistence.AttributeConverter;
import jakarta.persistence.Converter;

@Converter(autoApply = false)
public class CompatibleReturnReasonConverter
        implements AttributeConverter<ReturnReason, String> {

    @Override
    public String convertToDatabaseColumn(ReturnReason reason) {
        return reason == null ? null : reason.code(); // Keep writing W for now.
    }

    @Override
    public ReturnReason convertToEntityAttribute(String code) {
        if (code == null) {
            return null;
        }
        return switch (code) {
            case "D" -> ReturnReason.DAMAGED_ITEM;
            case "W", "I" -> ReturnReason.WRONG_ITEM;
            default -> throw new IllegalArgumentException(
                    "Unknown return reason code: " + code);
        };
    }
}
```

Accepting two codes when loading an entity does not make SQL equality match both. A filter that binds `WRONG_ITEM` using a converter that still writes `W` supplies one value, not two. If `W` and `I` coexist and a report must include both, its SQL condition must account for that explicitly, for example `WHERE return_reason IN ('W', 'I')`. Check filters and reports as well as entity loads before enabling new writes.

Do not migrate ordinals using the order of whatever enum happens to be in the current build. Recover the list that wrote the data and translate the integers using that list. If versions with different enum orderings wrote to the same column, an integer by itself may no longer tell you the intended state. You need independent evidence, such as a payment event, to recover the meaning. Without it, a bulk update can turn ambiguous data into confidently wrong data.

A timestamp precision mismatch is another source of failures that can hide until production. Java `Instant` can express nanoseconds; PostgreSQL timestamps have at most microsecond precision. If you need exact equality after a reload, use values representable by the column. The sample uses a whole-second instant. If you instead choose to discard sub-microsecond digits deliberately, normalize them in Java at the boundary rather than relying on how a particular driver and database round the value.

```java
package com.example.ordermapping;

import java.time.Instant;
import java.time.temporal.ChronoUnit;

public final class PlacementTime {
    private PlacementTime() {
    }

    public static Instant normalize(Instant value) {
        return value.truncatedTo(ChronoUnit.MICROS); // For a microsecond column.
    }
}
```

Under load, a bad mapping often shows up as failed requests rather than a startup error. One unreadable code can fail a request that loads a page of orders containing that row. A large rewrite of stored codes can also compete with live traffic for locks and generate extra database writes. Validate representative old rows and query behavior before rollout, and split a large data rewrite into bounded batches rather than holding one transaction open for the entire table.

**Key points**
- During a rolling deployment, update readers and database rules before enabling new values.
- A converter that accepts two stored codes does not make one query parameter match both.
- Recover the historical enum order before replacing stored ordinals.
- Test timestamp equality at the precision your database column actually stores.

## What Basic Attribute Mapping Is NOT

```mermaid
flowchart TD
    A["Basic attribute mapping"] --> B["Not a schema migration"]
    A --> C["Not time-zone policy"]
    A --> D["Not business validation"]
```
1. **Basic attribute mapping** tells Hibernate how to translate a value between an entity field and a column.
2. **Not a schema migration** means a new mapping does not, by itself, rewrite the values already in the column.
3. **Not time-zone policy** means storing a day or moment does not decide which location’s calendar applies to a customer.
4. **Not business validation** means decoding a field does not decide whether the operation that supplied it is allowed.

### Not a Schema Migration

A migration is an explicit change to a database schema or its data. Adding `@Enumerated(EnumType.STRING)` to a field previously stored as an integer changes what Hibernate expects to bind and read. It does not turn `1` into `PAID` in a production row. Similarly, adding a new constant to Java does not expand the table’s `CHECK` constraint. Plan either change in the database as well as in the application.

### Not Time-Zone Policy

A time-zone policy answers questions such as “Which location determines the order’s business date?” Converting an event to a day requires a zone. At `00:15 UTC` on December 1, 2026, the Los Angeles calendar still says November 30. Derive that business day with an explicit zone at the point where you make the decision. Do not base it on the server’s default zone, which can differ between your laptop and a container.

```java
package com.example.ordermapping;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;

public final class OrderBusinessDay {
    private OrderBusinessDay() {
    }

    public static LocalDate serverDay(Instant placedAt) {
        return placedAt.atZone(ZoneId.systemDefault()).toLocalDate(); // Wrong policy.
    }

    public static LocalDate warehouseDay(Instant placedAt, ZoneId warehouseZone) {
        return placedAt.atZone(warehouseZone).toLocalDate(); // Explicit policy.
    }
}
```

Neither method should be used to invent `promisedOn` from `placedAt`. The promised day is a separate business decision. The methods show how to derive a business day for an event when the caller actually needs one.

### Not Business Validation

Business validation decides whether an operation is legal in its context. `ReturnReasonConverter` can tell whether `D` is a recognized code. It cannot decide whether the order is eligible for a return, whether this user can register it, or whether a refund was already issued. Keep those decisions in application code with the necessary context. Also keep exceptions for unknown non-null codes visible: mapping an unknown code to `null` would make corrupt or incompatible data look like an order with no return reason.

**Key points**
- A mapping changes how values are interpreted; a migration changes the schema or rows.
- Supply the business time zone when deriving a day from an instant.
- Keep converters focused on translating values, not authorizing or performing operations.

## Putting It All Together

Use one round trip to verify all four choices. The probe below writes a known row, forces SQL execution, clears the tracked objects, and loads the order again. It tests the ordinary enum name, date, instant, and converter mappings together. The SQL query in **Under the Hood** is the second check: it tells you what the database actually held, not just whether the Java object looked right after reload.

```mermaid
flowchart LR
    A["Known order values"] --> B["Persist and flush"]
    B --> C["Clear and reload"]
    C --> D["Compare Java values"]
    D --> E["Commit and inspect row"]
```
1. Start with **Known order values**: order `1001`, status `PAID`, promised day `2026-12-03`, placement instant `2026-12-01T00:15:00Z`, and reason `DAMAGED_ITEM`.
2. **Persist and flush** makes the order managed and executes the insert within the transaction. A rejected write fails here rather than being mistaken for a successful save.
3. **Clear and reload** removes the tracked instance, then asks for order `1001` again. The call reads the saved values instead of returning the in-memory order just passed to `persist()`.
4. **Compare Java values** verifies that loading reconstructs the same four values. This catches conversions and precision mismatches that a write-only check cannot see.
5. **Commit and inspect row** lets a separate SQL session see the committed write. Check that `return_reason` is `D`, `status` is `PAID`, and the two date and time columns express different facts.

Register the probe as a Spring service under your application’s component and entity scanning. Call `verifyRoundTrip()` from another Spring-managed component so Spring can open the transaction before invoking it. Run against a fresh example database, or choose an unused ID; this method inserts a row and is not meant to be run repeatedly with the same primary key.

```java
package com.example.ordermapping;

import java.time.Instant;
import java.time.LocalDate;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderMappingProbe {
    private final EntityManager entityManager;

    public OrderMappingProbe(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void verifyRoundTrip() {
        long orderId = 1001L;
        LocalDate promisedOn = LocalDate.of(2026, 12, 3);
        Instant placedAt = Instant.parse("2026-12-01T00:15:00Z");

        entityManager.persist(new PurchaseOrder(
                orderId, OrderStatus.PAID, promisedOn, placedAt,
                ReturnReason.DAMAGED_ITEM));
        entityManager.flush();
        entityManager.clear(); // Reload the row, not the tracked object.

        PurchaseOrder loaded = entityManager.find(PurchaseOrder.class, orderId);
        if (loaded == null
                || loaded.status() != OrderStatus.PAID
                || !promisedOn.equals(loaded.promisedOn())
                || !placedAt.equals(loaded.placedAt())
                || loaded.returnReason() != ReturnReason.DAMAGED_ITEM) {
            throw new IllegalStateException("Order mapping did not round-trip");
        }
    }
}
```

The last check is a design question you can ask in a code review: if the Java names, server time zone, or application version change, does the row still mean the same thing? For this order, reordering statuses is safe, renaming a stored status is not, showing the placement instant in a different zone does not change the event, and the warehouse sees `D` regardless of how Java spells the reason. Those are four distinct promises, and each is visible in a field, a column, and a round trip.

**Key points**
- Test a save and a real reload, then inspect the raw columns.
- Test the meaning of a stored value, not just that the insert succeeds.
- Make storage compatibility an explicit decision whenever a name, code, or temporal type changes.
