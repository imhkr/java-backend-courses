# What is ORM?

At 9:00 a.m., a repair shop receives a shipment of brake pads. Its Java service needs to add 5 units to product `42`, which currently has 12. PostgreSQL stores the quantity in a table: a named collection of rows with a fixed set of columns. Java works with a `StockItem` object that can enforce rules such as “a delivery must contain at least one unit.”

The first implementation uses JDBC, Java’s database access API. It runs a query, copies the returned column values into a `StockItem`, calls `receive(5)`, and sends an update. That is a reasonable amount of code for one operation. By the time the team adds a stock adjustment screen and a returns endpoint, three places need to agree on how to read and write the same data.

The team changes the write path. It tells Hibernate, a Java persistence library, which table and columns correspond to `StockItem`. Persistence means storing data so it survives the process that created it. Now the receive operation loads the item and calls `receive(5)`; Hibernate handles the conversion between Java values and database values and sends the update.

The result is still 17 units in PostgreSQL. The application still needs a transaction, which groups database work into a unit that commits or rolls back together. What changes is who turns the Java operation into SQL, the language used to read and change relational data. To use the shorter version confidently, you need to know when that SQL runs and what it costs.

**Object-relational mapping (ORM) is the practice of describing how Java objects correspond to relational database data so a library can translate between object operations and SQL.**

## The Mapping You Would Otherwise Write

A relational database identifies a row by a **primary key**: a column or combination of columns whose value uniquely identifies that row in its table. In this example, `stock_item.id` is the primary key. Java has a different concept of identity: two separately created objects occupy different places in memory, even if both contain `id = 42`. The mapping gives Hibernate enough information to recognize that either object could represent the same database row.

An **entity** is a Java object whose type is mapped for persistence and whose identifier distinguishes it from other entities of the same type. Here, `StockItem` is the entity type, `42` is the identifier of one instance, and `availableUnits` is an ordinary property of that instance. The identifier tells Hibernate *which row* it represents. The other values tell Hibernate *what that row contains*.

```mermaid
flowchart LR
    Row["stock_item row: id 42, units 12"]
    Mapping["StockItem mapping"]
    Item["StockItem: id 42, units 12"]
    Changed["StockItem: id 42, units 17"]
    Updated["stock_item row: id 42, units 17"]
    Row --> Mapping
    Mapping --> Item
    Item --> Changed
    Changed --> Updated
```

1. PostgreSQL returns the `stock_item row` with identifier `42` and quantity `12`; the result contains column values, not Java objects.
2. The `StockItem mapping` tells Hibernate which column identifies the entity and which columns supply its other values.
3. Hibernate creates a `StockItem` with identifier `42` and quantity `12`, giving the application an object on which to call `receive`.
4. `receive(5)` changes that `StockItem` to quantity `17` in memory. Calling the method alone does not change the row.
5. Hibernate uses the same mapping to send an update for row `42`. PostgreSQL stores `17` when the transaction commits.

Start with the database contract. Run this SQL against a fresh PostgreSQL database before starting the application. It creates one table and one row; no Java code is needed to interpret the rules PostgreSQL enforces here.

```sql
CREATE TABLE stock_item (
    id bigint PRIMARY KEY,
    sku varchar(64) NOT NULL UNIQUE,
    available_units integer NOT NULL CHECK (available_units >= 0)
);

INSERT INTO stock_item (id, sku, available_units)
VALUES (42, 'BRAKE-PAD-A', 12);
```

The primary key prevents two rows from claiming identifier `42`. The unique constraint prevents two rows from using `BRAKE-PAD-A`, and the check constraint prevents any database client from storing a negative quantity. Those rules belong in PostgreSQL even if the Java class also checks its inputs. A script, another service, or an operator running SQL can bypass Java, but it cannot bypass these constraints during an ordinary write.

The mapping is useful because the correspondence is predictable: this class represents this table, this field represents this column, and this identifier picks out this row. You describe those choices once instead of copying them into every single-row read and write. The trade-off is that SQL execution is no longer visible at every call site. You need another way to answer “what ran?” before debugging or tuning the operation.

**Key points**
- A primary key identifies a database row; a Java reference identifies an object in memory.
- A mapping tells Hibernate which table, identifier, and columns an entity uses.
- PostgreSQL constraints protect the data regardless of which client writes it.

## Replace Hand-Written Row Mapping

Use the Spring Boot `spring-boot-starter-data-jpa` dependency and the PostgreSQL JDBC driver. For this example, you do not need a repository interface. The application uses Jakarta Persistence, often called JPA, the standard Java API and mapping annotations for this work. Hibernate supplies the implementation. An `EntityManager` is the JPA interface through which application code asks that implementation to load and manage entities.

Place the Java files in `com.example.inventory`, under the package scanned by your Boot application. Put this configuration in `application.yml`. Create the table first and provide `INVENTORY_DB_PASSWORD` in the environment.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/inventory
    username: inventory_app
    password: ${INVENTORY_DB_PASSWORD}
  jpa:
    hibernate:
      ddl-auto: validate
    open-in-view: false
```

`ddl-auto: validate` asks Hibernate to check that the existing schema is compatible with the mapping at startup, not to create the table. It is not a substitute for testing your database constraints. `open-in-view: false` disables Boot’s option to keep the persistence context open through web response rendering. The examples do their database work within the service transaction instead.

```java
package com.example.inventory;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "stock_item")
public class StockItem {
    @Id
    private Long id;

    @Column(nullable = false, length = 64, unique = true)
    private String sku;

    @Column(name = "available_units", nullable = false)
    private int availableUnits;

    protected StockItem() {
    }

    public StockItem(Long id, String sku, int availableUnits) {
        this.id = id;
        this.sku = sku;
        this.availableUnits = availableUnits;
    }

    public void receive(int units) {
        if (units <= 0) {
            throw new IllegalArgumentException("Received units must be positive");
        }
        availableUnits = Math.addExact(availableUnits, units);
    }

    public int availableUnits() {
        return availableUnits;
    }
}
```

`@Entity` marks the persistent type, `@Table` names the table, and `@Id` names the identifier field. Because `@Id` is on a field, Hibernate uses field access for this mapping: it can read and populate the mapped fields without calling setters. The protected no-argument constructor lets Hibernate instantiate the class. The public constructor lets ordinary Java code create an instance. This example supplies identifiers itself; it does not ask the database to generate them.

Here is the explicit JDBC version, using Spring’s `JdbcTemplate` to handle the repetitive JDBC calls and resource cleanup. The row-to-object conversion and the write statement are still application code. This version and the first ORM version below are suitable for comparing a *single* receipt, not yet for handling two concurrent receipts safely.

```java
package com.example.inventory;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class JdbcReceivingService {
    private final JdbcTemplate jdbc;

    public JdbcReceivingService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void receive(long itemId, int units) {
        StockItem item = jdbc.queryForObject("""
                SELECT id, sku, available_units
                FROM stock_item
                WHERE id = ?
                """, (row, rowNumber) -> new StockItem(
                row.getLong("id"),
                row.getString("sku"),
                row.getInt("available_units")), itemId); // Map the row explicitly.

        item.receive(units);

        jdbc.update("""
                UPDATE stock_item
                SET available_units = ?
                WHERE id = ?
                """, item.availableUnits(), itemId); // Write the changed value.
    }
}
```

The ORM version gives those two jobs to Hibernate. It still owns the business decision: look up an item, reject a missing identifier, and receive the requested number of units.

```java
package com.example.inventory;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrmReceivingService {
    private final EntityManager entities;

    public OrmReceivingService(EntityManager entities) {
        this.entities = entities;
    }

    @Transactional
    public void receive(long itemId, int units) {
        StockItem item = entities.find(StockItem.class, itemId);
        if (item == null) {
            throw new IllegalArgumentException("Unknown stock item: " + itemId);
        }

        item.receive(units); // Changes the object Hibernate is tracking.
    }
}
```

A **persistence context** is the set of entity instances Hibernate currently tracks together, indexed by entity type and identifier. An entity in that set is called **managed**. The instance returned by `find` in this transaction is managed, so Hibernate can detect the change without another persistence API call. By contrast, the `StockItem` that `JdbcReceivingService` creates with `new` is an ordinary object. Adding `@Entity` to its class did not enroll that instance in a persistence context.

```mermaid
flowchart LR
    Receipt["Receipt: add 5"]
    Jdbc["JdbcReceivingService"]
    Orm["OrmReceivingService"]
    App["Application maps and writes"]
    Hibernate["Hibernate maps and writes"]
    Database["PostgreSQL"]
    Receipt --> Jdbc
    Receipt --> Orm
    Jdbc --> App
    Orm --> Hibernate
    App --> Database
    Hibernate --> Database
```

1. `Receipt: add 5` is the same request for either implementation. Choose one path for each receipt; calling both would apply it twice.
2. `JdbcReceivingService` calls the `Application maps and writes` path: its row callback creates the object, and its explicit update sends the new quantity.
3. `OrmReceivingService` calls the `Hibernate maps and writes` path: `find` loads a managed object, and Hibernate later translates the tracked change into SQL.
4. Both paths use SQL against `PostgreSQL`. The difference is who owns the mapping and constructs the update, not whether an update exists.

On the seeded database, invoke one service through its Spring bean with item `42` and quantity `5`. After the call commits, use the following query. If you try the other service, reset the quantity to `12` first so you are comparing the same operation.

```sql
SELECT available_units
FROM stock_item
WHERE id = 42;
```

**Key points**
- `@Entity` defines a mapped type; it does not make every instance managed.
- `EntityManager.find` returns a managed entity when called inside the example’s transaction.
- The ORM version removes explicit mapping and update code, not the database operations.

## Under the Hood

There are two distinct pieces of work: Hibernate prepares shared information about the entity at startup, then uses transaction-specific state to load and track one instance at runtime. Confusing the two leads to a common question: “If the mapping is registered at startup, why does Hibernate need to track anything when I call `receive`?”

### Startup: Build the Mapping Once

With the JPA starter configured, Spring creates the JPA `EntityManagerFactory`, the factory that produces entity managers. Hibernate reads the registered entity classes and turns annotations such as `@Table` and `@Id` into **mapping metadata**: reusable descriptions of tables, columns, identifiers, and how stored values correspond to Java fields. Hibernate’s `SessionFactory` is the provider’s factory for `Session` instances, which are Hibernate’s unit for interacting with managed entities. The factory shares the mapping information; individual sessions do not share their tracked objects.

Spring injects a shared `EntityManager` reference into `OrmReceivingService`. The reference is a **proxy**, an object that forwards calls to the appropriate target. It does not hold onto one Hibernate session and share that session across requests. During this operation it delegates to the entity manager associated with the current transaction. That distinction lets the service be shared while the mutable persistence context stays local to the work being done.

Spring also creates a proxy for the transactional service. An external call through that proxy can start a transaction before executing `receive`. A call from one method of that same service to another through `this` does not cross the proxy and does not trigger that method’s transaction advice. In this example, call `receive` from a different Spring bean or from an integration test that obtains the service bean.

### Runtime: Load, Change, Flush, Commit

The diagram assumes a call that starts a new transaction, an empty persistence context for item `42`, and no second-level cache, which is an optional cache of entity data shared across sessions. It also assumes that no query or explicit call flushes changes before commit. To **flush** is to synchronize pending entity changes with the database by sending SQL; it is not the same as committing the transaction.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Tx as Tx
    participant Service as Service
    participant ORM as Hibernate
    participant DB as PostgreSQL
    Caller->>Tx: receive 42 with 5
    Tx->>ORM: Begin transaction
    Tx->>Service: Invoke receive
    Service->>ORM: Find item 42
    ORM->>DB: SELECT item 42
    DB-->>ORM: Return row with 12
    ORM-->>Service: Return managed item
    Service->>Service: Change quantity to 17
    Service-->>Tx: Return
    Tx->>ORM: Commit transaction
    ORM->>DB: Flush UPDATE for 42
    ORM->>DB: Commit database work
    Tx-->>Caller: Return success
```

1. `Caller` invokes `receive` through `Tx`, the Spring transaction proxy. The proxy intercepts the call because the method is marked `@Transactional`.
2. `Tx` asks `Hibernate` to begin transactional work through Spring’s `JpaTransactionManager`. Spring associates the entity manager with the current thread for the duration of this transaction.
3. `Tx` invokes the `Service` method after the transaction is available, so the method body runs within it.
4. `Service` calls `find` on the injected reference, which routes the lookup to `Hibernate` in that transaction.
5. `Hibernate` looks for item `42` in its persistence context. There is no entry, so it sends a parameterized `SELECT` to `PostgreSQL` through JDBC.
6. `PostgreSQL` returns the row with `12` units. It knows about a query and a row, not a `StockItem`.
7. `Hibernate` creates the entity, associates it with its identifier in the persistence context, and returns the managed item to `Service`.
8. `Service` changes the quantity to `17` by calling `StockItem.receive`. This step is an ordinary Java method call with no database round trip.
9. `Service` returns to `Tx`. The service method body is finished, but its transaction has not yet committed.
10. `Tx` requests commit through `JpaTransactionManager`, which calls the JPA transaction’s `commit` operation in `Hibernate`.
11. `Hibernate` flushes and sends an `UPDATE` for row `42` to `PostgreSQL`. The update is still part of the open database transaction.
12. `Hibernate` requests commit through JDBC. Executing the update does not guarantee a successful commit. If the connection fails before the commit acknowledgment arrives, the application may not know whether PostgreSQL committed.
13. After successful completion and transaction cleanup, `Tx` returns success to `Caller`. A failure during flush or commit can surface here even though the service method returned normally.

The lookup uses an identity map: a data structure that associates a type-and-identifier key with the managed instance. Hibernate uses `EntityKey` to represent that key inside a session. If you call `find(StockItem.class, 42L)` again while the item remains managed in the same persistence context, Hibernate returns the same object. It does not need to read PostgreSQL again just to discover the quantity you changed a moment ago.

For a normally loaded, writable entity in this example, Hibernate keeps its loaded state as a baseline. At flush, **dirty checking** is the process of determining which tracked entities have changed. Hibernate compares mapped values with that baseline, detects that `availableUnits` changed from `12` to `17`, and schedules an update. The operation usually goes through Hibernate’s flush processing before JDBC executes the statement. Tracking changes and deciding which columns to include in a SQL update are different decisions: do not assume that changing one field always produces a `SET` clause with only that column.

These Java steps run on the calling thread in this synchronous service. PostgreSQL executes the SQL on the database side; the Java thread waits for the JDBC call to finish. There is no worker waking up later to save this `StockItem`. Once the transaction and its persistence context end, the object is **detached**, meaning it still exists in Java if someone holds a reference, but later changes to it are no longer tracked by that context.

### See It Yourself

For local diagnosis, merge this logging configuration into `application.yml`:

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Set a breakpoint on `item.receive(units)` and another on `org.springframework.orm.jpa.JpaTransactionManager.doCommit`. On a clean run with the seeded row, the SQL log shows the `SELECT` before the first breakpoint. Step over `receive`: the value in Java is now `17`, but you should not yet see the update. Continue through `doCommit` to see the update and its bound parameters, then query PostgreSQL from a separate connection after the service call returns.

A **bound parameter** is a value supplied separately from the statement text, such as `42` for an SQL `?` placeholder. The bind logger makes those values visible. Keep that setting out of routine production logs: other operations may bind customer data or secrets, and high-volume statement logging adds work to an already busy service.

**Key points**
- Startup creates shared mapping metadata; a transaction has its own persistence context.
- The persistence context tracks which instance represents a row and which values changed.
- Flush sends SQL; commit makes the transaction’s changes permanent.
- SQL logging and a commit breakpoint show why a Java method can finish before its update runs.

## Where the Abstraction Costs You

The short ORM method is not a concurrency policy. **Concurrency** means two operations can overlap. If two workers each read `12` before either commits, one can compute `17` and the other `19`. With the mapping shown so far and PostgreSQL’s default `READ COMMITTED` isolation level, the updates can both succeed, with the later update overwriting the earlier quantity. That is a **lost update**: an operation reported success, but its contribution does not appear in the final value.

```mermaid
flowchart TD
    Start["Both workers read 12"]
    First["Worker A computes 17"]
    Second["Worker B computes 19"]
    CommitA["Worker A commits 17"]
    CommitB["Worker B commits 19"]
    Lost["Final value 19, not 24"]
    Start --> First
    Start --> Second
    First --> CommitA
    Second --> CommitB
    CommitA --> CommitB
    CommitB --> Lost
```

1. At `Both workers read 12`, each transaction sees the same starting quantity. Neither read includes the other receipt.
2. `Worker A computes 17` by adding `5`, and `Worker B computes 19` by adding `7`. Both calculations are correct for the value each worker saw.
3. `Worker A commits 17` first. PostgreSQL stores the absolute value that worker A supplied.
4. `Worker B commits 19` afterward. Even if worker B’s update had to wait for worker A’s row lock, it still supplies `19`, a value computed from the old quantity. The row lock protects the write itself, not the application’s earlier calculation.
5. `Final value 19, not 24` is the lost update. The row contains worker B’s contribution but no longer includes worker A’s `5`.

Here is the wrong shape when the quantity must accumulate under concurrency. The explicit SQL makes the flaw easy to see. `JdbcReceivingService` and `OrmReceivingService` can both produce this outcome because each computes an absolute quantity in Java.

```sql
SELECT available_units FROM stock_item WHERE id = 42;

UPDATE stock_item
SET available_units = 17 -- Wrong for concurrent increments: based on an earlier read.
WHERE id = 42;
```

For a receipt that only needs to increase a counter, the right shape can be one SQL statement that adds the delivered quantity to the value in the row. Bind the receipt amount and identifier at execution time rather than assembling the SQL string from user input.

```java
package com.example.inventory;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AtomicReceivingService {
    private final JdbcTemplate jdbc;

    public AtomicReceivingService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public void receive(long itemId, int units) {
        if (units <= 0) {
            throw new IllegalArgumentException("Received units must be positive");
        }

        int updatedRows = jdbc.update("""
                UPDATE stock_item
                SET available_units = available_units + ?
                WHERE id = ?
                """, units, itemId); // Add to the row's current value.

        if (updatedRows == 0) {
            throw new IllegalArgumentException("Unknown stock item: " + itemId);
        }
    }
}
```

For the two overlapping additions, PostgreSQL serializes writes to the same row. Under `READ COMMITTED`, the waiting update applies its addition to the current row after the other update commits. Starting from `12`, both successful additions produce `24`, whichever worker writes first. This still does not make it safe to deliver the *same* receipt twice. Preventing duplicate application requires identifying receipts, not changing the arithmetic.

If an operation needs to read several fields and make a decision in Java, a single increment may not express the rule. One ORM alternative is **optimistic locking**: record a version for the row and reject an update if another transaction changed that version since the read. In JPA that starts with a mapped `@Version` field and a corresponding schema change. It detects conflicting edits rather than silently accepting both, so the application still needs a policy for responding to the failure. Do not add it to this lesson’s entity without also changing the database schema.

There is a separate cost even when transactions do not conflict. A persistence context keeps references to managed entities and may keep their loaded values. Reading a large set of rows as entities can therefore consume memory even if you use each object only once. Loading one entity per identifier in a loop can also mean one database round trip per missing identifier. With enough work running concurrently, requests hold database connections longer, other requests wait for connections, and response times rise even though each individual query looks small.

Check the actual SQL and the number of rows involved before deciding where to optimize. For a large set of rows that all need the same change, set-based SQL describes the change to the entire set in one statement. For a screen that needs three columns and never edits an entity, return just those columns. Neither choice requires abandoning ORM for operations where managed objects earn their cost.

**Key points**
- A transaction alone does not prevent a lost update in a read-modify-write operation.
- For a simple counter, adding to the current row value avoids overwriting with a stale absolute value.
- Managed objects cost memory, and repeated entity loads can cost database round trips.
- Choose the database operation that matches the business rule, not the shortest Java call.

## What ORM Is NOT

```mermaid
flowchart TD
    Job["Database work to do"]
    Entity["Edit one business object"]
    Report["Calculate a database total"]
    Schema["Change the database shape"]
    Managed["Managed entity"]
    Sql["Aggregate SQL"]
    Migration["Versioned migration"]
    Job --> Entity
    Job --> Report
    Job --> Schema
    Entity --> Managed
    Report --> Sql
    Schema --> Migration
```

1. `Database work to do` starts with the operation the application needs, not with a requirement to use one API everywhere.
2. `Edit one business object` leads to `Managed entity` when the operation benefits from calling behavior on that object and tracking its changes.
3. `Calculate a database total` leads to `Aggregate SQL`: a query that lets PostgreSQL compute a result across rows without loading the constituent entities into Java.
4. `Change the database shape` leads to `Versioned migration`: an ordered, recorded change to the schema that can be reproduced across environments.

### Not a Replacement for SQL

Suppose the repair shop’s dashboard needs the total number of units in stock. It does not need every `StockItem` in memory just to add the quantities. Let PostgreSQL calculate the total and return one value. `COALESCE` supplies `0` if the table is empty, because `SUM` alone returns null in that case.

```sql
SELECT COALESCE(SUM(available_units), 0) AS total_units
FROM stock_item;
```

You can execute a query like this from an application that also uses Hibernate. ORM does not forbid SQL. The point is to avoid paying for object creation and change tracking when the result is a number, not an editable business object.

### Not a Schema Deployment Plan

Annotations describe the schema an entity expects. Tools can generate a schema from mappings, which is useful for some disposable environments. Generating a schema does not tell you how to change a live table while an older application version is still reading it. For example, a column rename may require both names to coexist temporarily so the old and new application versions can operate during a rollout.

Use ordered migrations for production changes and run them as part of a controlled deployment. The startup validation in this lesson checks the mapping against what is there; it does not move the database from one version to the next.

### Not a Requirement to Model Every Row as an Entity

Being stored in a table is not enough reason to make something a managed entity. If an operation needs only an identifier and a quantity to render a stock list, a **projection**—a result containing only the requested values—can meet that need without a tracked `StockItem`. A JDBC query, for example, can return a Java record containing those two values.

An entity is most useful when identity and changes matter to the operation. A projection is useful when you want an answer and have no intention of saving changes to the objects you read.

**Key points**
- Use SQL for database computations that do not need Java entities.
- Evolve production schemas with ordered migrations, not annotation edits alone.
- Map an entity because an operation benefits from identity and tracking, not because a table exists.

## Putting It All Together

Follow a single delivery through the system. `StockItem` contains a business rule: a receipt must add a positive quantity. The mapping connects that rule’s object to `stock_item`. Spring provides the transaction boundary; Hibernate loads the row, tracks the object, and flushes its changes; PostgreSQL checks its constraints and commits the write. Each layer has a separate job, and you can observe where one hands work to the next.

```mermaid
flowchart LR
    Call["Receive 5 for item 42"]
    Begin["Start transaction"]
    Load["Load managed StockItem"]
    Rule["Apply receive rule"]
    Flush["Flush SQL update"]
    Commit["Commit in PostgreSQL"]
    Verify["Read committed quantity 17"]
    Call --> Begin
    Begin --> Load
    Load --> Rule
    Rule --> Flush
    Flush --> Commit
    Commit --> Verify
```

1. `Receive 5 for item 42` enters the ORM service through its Spring bean.
2. `Start transaction` establishes where the operation begins and where a failure can cause a rollback.
3. `Load managed StockItem` reads quantity `12` and registers the object with Hibernate’s persistence context.
4. `Apply receive rule` checks the amount and changes the managed object’s quantity to `17`.
5. `Flush SQL update` sends that change to PostgreSQL as part of the open transaction.
6. `Commit in PostgreSQL` completes the transaction; a flush without a successful commit is not a completed receipt.
7. `Read committed quantity 17` verifies the outcome from another connection after the operation succeeds.

Use the same check when you write your first ORM integration test: assert the database result, not just the value on the object you changed. A query made through the same persistence context may return the object already in memory. Reading the row with a separate connection after commit proves that the change reached PostgreSQL. Keep this single-receipt test separate from a concurrency test, which must show that two overlapping receipts both contribute to the final quantity.

The practical decision is whether tracking an object helps express this operation. For a business edit with rules in Java, it often does. For one counter increment, direct SQL can express the rule more accurately. For a total, ask the database for the total. ORM is useful when its mapping and tracking fit the task; it is not a reason to disguise every database operation as an object edit.

**Key points**
- Start with the operation and decide whether a managed entity adds value.
- Follow a write from the Java call through flush and commit before claiming it succeeded.
- Verify committed state in PostgreSQL and test overlapping writes separately.
