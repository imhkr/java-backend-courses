# Dirty Checking and Flushing

A warehouse operator counts 17 units of SKU `MUG-001`. Your Java service loads the inventory record, calls `stock.recount(17)`, and returns. There is no repository `save()` call and no SQL in the method. When you reload the record after the transaction, PostgreSQL says 17.

On the next request, you add a query that counts products with fewer than 20 units. This time the SQL log shows an `UPDATE` *before* the `SELECT`, even though the method has not returned. The count includes the mug. Move the query out of the method and the `UPDATE` still happens, but later.

Suppose the database also has a `CHECK (quantity <= 1000)` constraint. The Java method accepts a recount of `1001`, but PostgreSQL rejects the update when Hibernate sends it. Without an earlier flush, the method body returns and the caller gets an exception during transaction completion. Add `flush()` before the return, and the error surfaces at that line instead. You have changed when the database sees the write, not whether the transaction can roll back.

All three outcomes follow from the same arrangement: Hibernate tracks the objects you load inside a transaction and decides when to send their changes to the database. Once you can distinguish changing an object, sending SQL, and committing a transaction, the log stops looking surprising.

**Dirty checking identifies changes to managed entities, and flushing synchronizes pending changes with the database without committing the transaction.**

## Change a Managed Object

An *entity* is a Java object mapped to database data. A *persistence context* is the set of entity instances Hibernate is tracking, together with information about their state. A *managed* entity belongs to that context. In a typical Spring service, a `@Transactional` method runs inside a database transaction and uses a persistence context associated with that transaction. The transaction is the unit of work the database can commit or roll back.

```mermaid
flowchart LR
    Load["Load MUG-001"] --> Managed["Managed StockItem"]
    Managed --> Recount["Change quantity to 17"]
    Recount --> Flush["Flush sends UPDATE"]
    Flush --> Commit["Commit makes change durable"]
```

1. **Load MUG-001:** The service asks its `EntityManager`, the Jakarta Persistence API for working with entities, to find the row by its identifier.
2. **Managed StockItem:** Hibernate returns an object it tracks in the current persistence context. For this example, it also retains the values it loaded.
3. **Change quantity to 17:** The domain method changes a Java field. The field assignment does not send SQL.
4. **Flush sends UPDATE:** Hibernate detects the change and issues an update on the transaction's database connection.
5. **Commit makes change durable:** The database commits the transaction. An update sent at flush time could still have been rolled back before this step.

Use an assigned SKU as the identifier so this example does not mix update timing with identifier generation. Save the following classes in separate files under `com.example.inventory` in a Spring Boot application with `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver. Put the application's main class in `com.example.inventory` or a parent package so Boot discovers the entity and services.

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
    @Column(length = 32)
    private String sku;

    @Column(nullable = false)
    private int quantity;

    protected StockItem() {
    }

    public StockItem(String sku, int quantity) {
        this.sku = sku;
        recount(quantity);
    }

    public void recount(int countedQuantity) {
        if (countedQuantity < 0) {
            throw new IllegalArgumentException("Quantity cannot be negative");
        }
        this.quantity = countedQuantity; // Changes memory, not the database.
    }

    public int quantity() {
        return quantity;
    }
}
```

Create the table and sample row in a local PostgreSQL database. The database constraint protects the quantity even when a writer bypasses the Java method.

```sql
create table stock_item (
    sku varchar(32) primary key,
    quantity integer not null check (quantity >= 0)
);

insert into stock_item (sku, quantity) values ('MUG-001', 24);
```

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/inventory
    username: ${INVENTORY_DB_USER}
    password: ${INVENTORY_DB_PASSWORD}
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
```

`ddl-auto: validate` tells Hibernate to validate the mapping against the existing schema instead of creating the table. `open-in-view: false` keeps the example focused on the service transaction rather than a persistence context held open by a web request.

```java
package com.example.inventory;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StockRecountService {

    private final EntityManager entityManager;

    public StockRecountService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public int recount(String sku, int countedQuantity) {
        StockItem stock = requireStock(sku);
        stock.recount(countedQuantity); // No save call for a managed entity.
        return stock.quantity();
    }

    @Transactional
    public long recountAndCountLowStock(String sku, int countedQuantity) {
        StockItem stock = requireStock(sku);
        stock.recount(countedQuantity);
        return entityManager.createQuery("""
                select count(stock) from StockItem stock
                where stock.quantity < :threshold
                """, Long.class)
                .setParameter("threshold", 20)
                .getSingleResult(); // AUTO can flush before this query runs.
    }

    private StockItem requireStock(String sku) {
        StockItem stock = entityManager.find(StockItem.class, sku);
        if (stock == null) {
            throw new EntityNotFoundException("Unknown SKU: " + sku);
        }
        return stock;
    }
}
```

Call the service through its Spring bean, from outside the class. If there is no existing transaction, Spring starts one and completes it before returning control to the caller. If this method joins an existing transaction, the outer boundary controls the commit. The `return` statement alone is not a database boundary.

Starting from 24 units, `recountAndCountLowStock("MUG-001", 17)` loads the row, changes the object, then queries the database for all stock below 20. This is a JPQL query: it names an entity and its properties, while Hibernate generates SQL against the mapped table. With only the sample row, it returns `1`. The important point is that the database query uses the new value even though you did not call `save()` or `flush()`.

**Key points**
- Change a managed entity inside a write transaction; no second persistence call is needed.
- Changing a Java field, sending SQL, and committing are three distinct events.
- The transaction owner, not the innermost service method, determines when the commit happens.

## Choose When SQL Must Run

Hibernate normally chooses the flush point. The *flush mode* is the policy controlling when automatic synchronization happens. The default Jakarta Persistence mode, `AUTO`, requires pending changes that could affect a query to be visible to that query. Hibernate can satisfy that requirement by flushing before running the SQL. It also flushes pending work when a normal write transaction commits.

With `FlushModeType.COMMIT`, the effect of pending changes on queries issued before commit is unspecified by Jakarta Persistence. Do not switch to it to force an old answer or to promise a fresh one. In particular, you can read 17 from a managed Java object while a database aggregate still reflects 24. Those reads go to different places.

```mermaid
flowchart TD
    Pending["Managed changes pending"] --> Next["Next operation"]
    Next -->|AUTO query| Overlap["Could changes affect query?"]
    Overlap -->|Yes| Flush["Flush pending work"]
    Overlap -->|No| Query["Run query"]
    Flush -->|Query path| Query
    Next -->|Explicit flush| Flush
    Flush -->|Explicit path| Continue["Continue transaction"]
    Next -->|Normal commit| Flush
    Flush -->|Commit path| Commit["Commit transaction"]
```

1. **Managed changes pending → Next operation:** Assigning the field leaves Hibernate with work to detect and synchronize later. The next operation determines whether the database needs it now.
2. **Next operation → Could changes affect query?:** For the JPQL example in `AUTO`, Hibernate checks whether pending work intersects the tables the query reads.
3. **Could changes affect query? → Flush pending work:** The count reads `stock_item`, so a change to that table can change the count. Hibernate synchronizes before the read.
4. **Could changes affect query? → Run query:** If the relevant table sets do not overlap, Hibernate can run that JPQL query without first sending the update.
5. **Flush pending work → Run query:** After a query-triggered flush, the query runs on the transaction's connection and can read its own writes.
6. **Next operation → Flush pending work → Continue transaction:** An explicit `flush()` asks for synchronization at that line. It does not end the transaction.
7. **Next operation → Flush pending work → Commit transaction:** At a normal commit, Hibernate synchronizes any remaining work, then the database commits. If there is nothing new to write, the flush does not need to issue an update.

An explicit flush is useful when the next operation cannot be trusted to cause an automatic flush. For example, `JdbcTemplate` runs SQL directly through JDBC, the Java database API. It does not ask Hibernate whether there are entity changes to synchronize. The following class shows both versions. It assumes Boot's normal single-data-source setup: the JPA transaction manager and `JdbcTemplate` use the same data source, and Spring lets the JDBC call participate in the JPA transaction.

```java
package com.example.inventory;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StockSqlReadback {

    private final EntityManager entityManager;
    private final JdbcTemplate jdbcTemplate;

    public StockSqlReadback(EntityManager entityManager, JdbcTemplate jdbcTemplate) {
        this.entityManager = entityManager;
        this.jdbcTemplate = jdbcTemplate;
    }

    @Transactional
    public int readTooSoon(String sku, int countedQuantity) {
        recount(sku, countedQuantity);
        return readQuantity(sku); // Direct SQL does not trigger a Hibernate flush.
    }

    @Transactional
    public int readAfterFlush(String sku, int countedQuantity) {
        recount(sku, countedQuantity);
        entityManager.flush(); // Send pending writes before direct SQL reads them.
        return readQuantity(sku);
    }

    private void recount(String sku, int countedQuantity) {
        StockItem stock = entityManager.find(StockItem.class, sku);
        if (stock == null) {
            throw new EntityNotFoundException("Unknown SKU: " + sku);
        }
        stock.recount(countedQuantity);
    }

    private int readQuantity(String sku) {
        return jdbcTemplate.queryForObject(
                "select quantity from stock_item where sku = ?",
                Integer.class,
                sku);
    }
}
```

Run each method in a fresh transaction, starting at 24 units each time. `readTooSoon("MUG-001", 17)` returns `24`: it reads before the update, which is then sent at commit. `readAfterFlush("MUG-001", 17)` returns `17`: it reads after the update on the same transaction. Both leave 17 in the database after a successful commit. The bug in the first method is the value it reports, not a missing write.

An explicit flush applies to the persistence context, not just the entity you last touched. If another managed entity has a pending invalid write, that entity can cause the `flush()` call to fail. Use the call to mark a real ordering requirement, not as punctuation after every mutation.

**Key points**
- In `AUTO`, a relevant JPQL query can trigger a flush before its SQL runs.
- A direct JDBC query does not trigger Hibernate's automatic flush.
- Use `flush()` at a specific SQL ordering boundary, not after every field change.

## Under the Hood

There are two kinds of state to follow. At application startup, Hibernate builds mapping metadata: which Java attributes make up `StockItem`, which column stores each attribute, and how to load or update a row. An `EntityPersister` is Hibernate's runtime mapping contract for an entity type. That information is reusable across transactions; the quantity loaded for `MUG-001` is not.

Spring creates the service and supplies a shared `EntityManager` proxy. A *proxy* is an object that forwards calls to another object; this one routes work to the actual entity manager associated with the current transaction. The singleton service therefore does not hold one shared Hibernate session full of entities from multiple requests.

The sequence below follows `recountAndCountLowStock` when Spring starts a new transaction. `Session` is the Hibernate session implementing `EntityManager` in this setup. `Flush` stands for Hibernate's flush event handling and action execution. The persistence work runs on the caller thread in this imperative example; Hibernate does not start a background thread to hunt for changed objects.

```mermaid
sequenceDiagram
    participant Tx as Spring Tx
    participant Svc as Service
    participant Ses as Session
    participant Fl as Flush
    participant Db as PostgreSQL
    Tx->>Ses: Begin transaction
    Tx->>Svc: Invoke recount and count
    Svc->>Ses: find MUG-001
    Ses->>Db: SELECT row
    Db-->>Ses: SKU and quantity 24
    Ses-->>Svc: Managed StockItem
    Svc->>Svc: Set quantity to 17
    Svc->>Ses: Run low stock query
    Ses->>Fl: Check automatic flush
    Fl->>Db: UPDATE quantity to 17
    Ses->>Db: SELECT count
    Db-->>Ses: Count 1
    Ses-->>Svc: Return count
    Svc-->>Tx: Method returns
    Tx->>Ses: Commit
    Ses->>Fl: Check remaining changes
    Ses->>Db: Commit transaction
```

1. **Spring Tx → Session:** Spring's `TransactionInterceptor` applies the transactional rules. `JpaTransactionManager` starts the transaction and makes the entity manager available to calls on this thread. The diagram starts at Spring's boundary; the caller invoked the Spring-managed service bean to get there.
2. **Spring Tx → Service:** The interceptor invokes the service method after the transaction is established, so both the load and the query participate in it.
3. **Service → Session:** `EntityManager.find` reaches Hibernate's `SessionImpl`. Hibernate first checks the persistence context for the entity's type and identifier. The example starts with an empty context.
4. **Session → PostgreSQL → Session:** Hibernate sends a JDBC select. PostgreSQL returns the SKU and quantity `24`, giving Hibernate the mapped values needed to construct the entity.
5. **Session → Service:** Hibernate associates the new `StockItem` with the context and returns it. An `EntityKey` identifies it in the context, and an `EntityEntry` records tracking information, including the loaded state for this ordinary writable entity. The loaded state is a snapshot of the mapped values, not a second `StockItem`.
6. **Service → Service:** `stock.recount(17)` changes the live instance. In the ordinary snapshot-based path shown here, the field assignment does not have to tell Hibernate about the write.
7. **Service → Session:** `getSingleResult()` executes the JPQL count. Hibernate knows the query reads `stock_item`; it has a reason to check whether unsynchronized state could change that result.
8. **Session → Flush:** Hibernate dispatches an automatic flush event handled by `DefaultAutoFlushEventListener`. As part of preparing work, Hibernate processes managed entities. `DefaultFlushEntityEventListener` obtains current values and checks for differences from the loaded state on the snapshot-based path. Here, the current quantity is `17` and the loaded quantity was `24`.
9. **Flush → PostgreSQL:** Hibernate represents the needed update as an `EntityUpdateAction` in the session's `ActionQueue`. Because the pending update touches a table used by the count query, Hibernate executes the work through JDBC. The tracking state is updated so the same unchanged value is not treated as a new modification at the next flush.
10. **Session → PostgreSQL → Session:** Hibernate runs the count after the update. PostgreSQL sees the write in this transaction and returns `1` for the sample data.
11. **Session → Service → Spring Tx:** Hibernate returns the count, then the service method returns. The outer caller has not yet received a successful result from the transactional invocation.
12. **Spring Tx → Session → Flush:** Spring asks Hibernate to commit. Hibernate checks pending work again. The entity remains at `17`, so the earlier synchronization does not lead to another update.
13. **Session → PostgreSQL:** The database transaction commits. Spring completes transaction cleanup, and the caller can receive the count. If synchronization or commit fails, the caller gets an error instead.

The two structures have different jobs. The persistence context holds entity identity and tracking state for the unit of work. The `ActionQueue` holds database actions Hibernate has prepared to execute. Tracking a hundred objects does not imply a hundred updates, but Hibernate can still have to inspect tracked objects to find the ones that changed. Likewise, a field assignment does not immediately add an SQL statement to a queue in the snapshot-based path.

Hibernate also supports *bytecode enhancement*: build-time or runtime changes to compiled entity classes that can let entities report which attributes changed. That can reduce the need for some comparisons. It does not make a setter commit a transaction, and it does not eliminate the persistence context or the flush decision.

### See It Yourself

Add `logging` at the top level of the local `application.yml`. `org.hibernate.SQL` shows Hibernate's SQL; `org.hibernate.orm.jdbc.bind` shows the values it binds to placeholders. Keep bind logging off in production unless you have a controlled reason to enable it: it can expose data and generate a large volume of logs.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Reset the fixture to `24` between trials. Call `recount("MUG-001", 17)` and then, in a separate trial, `recountAndCountLowStock("MUG-001", 17)`. Both load the row and send an update. Only the second has the count query, and its update precedes that query. A breakpoint in `DefaultFlushEntityEventListener.onFlushEntity` lets you see the flush check and its call stack. A breakpoint on `stock.recount(countedQuantity)` lets you verify that simply stepping over the field change sends no SQL. The SQL logger is not a transaction trace: an `UPDATE` line is evidence of a statement, not evidence of a commit.

**Key points**
- Mapping metadata is built once; loaded state and queued actions belong to a session.
- For this entity, Hibernate detects a changed quantity by comparing current and loaded values.
- Hibernate checks pending actions against query tables to decide whether an automatic flush is needed.
- A commit-time check does not repeat an update already flushed if the entity has not changed again.

## Keep Flush Costs Predictable

Consider a stocktake that corrects 10,000 distinct SKUs. If each correction performs a low-stock count, the loop creates repeated read-after-write requirements. An overlapping query can force Hibernate to send an update before it can proceed, leaving fewer compatible writes available to batch together. The problem is not merely that the loop is long: it asks the database for an intermediate answer after every change, even if the caller only needs the final count.

```mermaid
flowchart TD
    Input["List of corrections"] --> Need["Need a count after each item?"]
    Need -->|Yes| Each["Change one item and query"]
    Each --> Sync["Flush if needed before overlapping query"]
    Sync --> Count["Run the per-item count"]
    Count -->|More corrections| Each
    Count -->|Last item| Done["Finish without another count"]
    Need -->|No| Group["Apply a group of corrections"]
    Group --> Clear["Flush then clear"]
    Clear -->|More corrections| Group
    Clear -->|Last group| Final["Query once or finish"]
```

1. **List of corrections → Need a count after each item?:** Decide whether intermediate counts are part of the business result. That determines whether the application needs repeated synchronization.
2. **Need a count after each item? → Change one item and query:** If the answer is yes, changing a managed object and then issuing the count is a valid sequence, but it has a cost.
3. **Change one item and query → Flush if needed before overlapping query → Run the per-item count:** The count reads the same table the correction changes. In `AUTO`, Hibernate sends the pending update, if any, before running the count.
4. **Run the per-item count → Change one item and query, or Finish without another count:** Repeat while corrections remain. After the last per-item count, there is no need for another read.
5. **Need a count after each item? → Apply a group of corrections:** If the answer is no, load and change several items without inserting an aggregate query between writes.
6. **Apply a group of corrections → Flush then clear:** Send the group's updates, then remove tracked entities from the persistence context to limit how much state it holds.
7. **Flush then clear → Apply a group of corrections:** If more corrections remain, load the next group into the now-empty context. Earlier groups are still in the same database transaction.
8. **Flush then clear → Query once or finish:** After the last group, query once if a final count is required; otherwise let the transaction complete.

`clear()` detaches every managed entity from the persistence context. Detaching means Hibernate stops tracking that object. If you clear before flushing, you can discard changes Hibernate has not yet sent. In the following service, the transaction owns the entire import. Call it as the outer write boundary, not as a helper inside a transaction whose caller expects its own managed entities to remain attached.

```java
package com.example.inventory;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StocktakeImportService {

    private static final int GROUP_SIZE = 100;

    private final EntityManager entityManager;

    public StocktakeImportService(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void apply(List<Correction> corrections) {
        int processed = 0;
        for (Correction correction : corrections) {
            applyCorrection(correction);
            processed++;
            if (processed % GROUP_SIZE == 0) {
                entityManager.flush(); // Send changes before dropping tracking state.
                entityManager.clear();
            }
        }
        // The transaction flushes any final partial group at commit.
    }

    private void applyCorrection(Correction correction) {
        StockItem stock = entityManager.find(StockItem.class, correction.sku());
        if (stock == null) {
            throw new EntityNotFoundException("Unknown SKU: " + correction.sku());
        }
        stock.recount(correction.quantity());
    }

    public record Correction(String sku, int quantity) {
    }
}
```

`100` is an illustration, not a sizing recommendation. Grouping bounds retained entity state in this loop; it does not reduce the number of row lookups. It is not the same as JDBC batching, which groups compatible statements at the driver interface. Grouping also does not release database locks early. On PostgreSQL, an update can make another transaction touching the same row wait, and the first transaction can hold that lock until it ends. Under concurrent imports, you can reduce application memory while still leaving a long database transaction that blocks other writers.

Use one transaction when all corrections must succeed or fail together. If the business permits partial progress, use separately committed groups and design how to resume after a failed group. That is a change to the business behavior, not a performance setting. For a short service method touching one row, the normal automatic flush is simpler than either import strategy.

**Key points**
- Interleaving writes with overlapping reads can force frequent flushes.
- For a large owned persistence context, flush before clearing tracked entities.
- Flush groups, JDBC batches, and commit boundaries solve different problems.

## What Dirty Checking Is NOT

```mermaid
flowchart TD
    Change["Change a Java object"] --> Managed["Still managed?"]
    Managed -->|No| Detached["No tracked update"]
    Managed -->|Yes| Dirty["Change can be detected"]
    Dirty --> Write["Writable transaction?"]
    Write -->|No| ReadOnly["Do not rely on a write"]
    Write -->|Yes| Flush["Flush sends update"]
    Flush --> Commit["Commit succeeds?"]
    Commit -->|Yes| Durable["Change persists"]
    Commit -->|No| Rollback["Write can be rolled back"]
```

1. **Change a Java object → Still managed?:** First establish whether the instance belongs to the current persistence context. Having an entity class and an identifier is not enough.
2. **Still managed? → No tracked update:** When the object is detached, its field changes are ordinary Java changes. This context will not flush them.
3. **Still managed? → Change can be detected:** For a managed, writable entity, Hibernate can compare current values with tracking state and find a modification.
4. **Change can be detected → Writable transaction?:** Check that the service is running with the transaction policy needed for a write. Being able to call the setter does not establish that policy.
5. **Writable transaction? → Do not rely on a write:** A read-only setup can suppress automatic synchronization or prevent SQL writes, depending on where read-only handling applies.
6. **Writable transaction? → Flush sends update:** In the normal write path, Hibernate can issue an update as soon as synchronization is required.
7. **Flush sends update → Commit succeeds?:** SQL has executed, but the transaction still has to complete successfully.
8. **Commit succeeds? → Change persists:** A successful commit makes the update durable.
9. **Commit succeeds? → Write can be rolled back:** If the transaction aborts after the flush, the database can undo the update. Seeing SQL in a log does not rule out that outcome.

### Not a Commit

A flush is useful for moving a database error closer to the write that caused it. For example, a constraint checked during statement execution can raise an error at `flush()`. It is not proof that the whole operation will succeed. A deferred constraint can still fail at commit, or your own code can throw after the SQL executes.

```java
package com.example.inventory;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StockRollbackDemo {

    private final EntityManager entityManager;

    public StockRollbackDemo(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void recountThenReject(String sku) {
        StockItem stock = entityManager.find(StockItem.class, sku);
        if (stock == null) {
            throw new EntityNotFoundException("Unknown SKU: " + sku);
        }
        stock.recount(17);
        entityManager.flush(); // PostgreSQL receives the update.
        throw new IllegalStateException("Stocktake approval is missing");
    }
}
```

Starting at 24, with a successful flush and no enclosing transaction, Spring rolls back when the unchecked exception leaves the service. Read the row from a new transaction and it still has 24. Spring's default rollback rules apply to `RuntimeException` and `Error`; a checked exception does not trigger rollback unless you configure rollback rules for it. Also, do not catch a database exception from a failed flush and continue as though nothing happened; the transaction can already be unusable.

### Not Tracking a Detached Object

After `detach(stock)` or `clear()`, a reference to the old object can still return its new Java value. That is not evidence that Hibernate is tracking it. The straightforward correction is to pass the SKU and counted quantity to a write service, load the managed instance there, and change that instance.

```java
package com.example.inventory;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StockAttachmentExamples {

    private final EntityManager entityManager;

    public StockAttachmentExamples(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void recountDetached(String sku, int countedQuantity) {
        StockItem stock = requireStock(sku);
        entityManager.detach(stock);
        stock.recount(countedQuantity); // Wrong: this instance is no longer tracked.
    }

    @Transactional
    public void recountManaged(String sku, int countedQuantity) {
        StockItem stock = requireStock(sku);
        stock.recount(countedQuantity); // Right: this instance is still managed.
    }

    private StockItem requireStock(String sku) {
        StockItem stock = entityManager.find(StockItem.class, sku);
        if (stock == null) {
            throw new EntityNotFoundException("Unknown SKU: " + sku);
        }
        return stock;
    }
}
```

Starting at 24, the first method leaves 24 in the database after commit. The second can persist 17. The same setter does the same work in each method; the difference is whether Hibernate is tracking the object it changes.

### Not a Way Around Read-Only Transactions

`@Transactional(readOnly = true)` expresses read-only intent. It is not Java immutability, and its effects depend on the transaction manager, Hibernate, and the database connection. Spring's Hibernate integration can suppress automatic flushing for a read-only transaction. PostgreSQL rejects ordinary table writes in an actual read-only database transaction. A method that mutates a Java field and returns normally does not prove that either layer accepted a write.

```java
package com.example.inventory;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityNotFoundException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class StockTransactionExamples {

    private final EntityManager entityManager;

    public StockTransactionExamples(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public void recountInReadOnlyTransaction(String sku, int countedQuantity) {
        requireStock(sku).recount(countedQuantity); // Wrong: this method declares a read.
    }

    @Transactional
    public void recountInWriteTransaction(String sku, int countedQuantity) {
        requireStock(sku).recount(countedQuantity); // Right: use a writable boundary.
    }

    private StockItem requireStock(String sku) {
        StockItem stock = entityManager.find(StockItem.class, sku);
        if (stock == null) {
            throw new EntityNotFoundException("Unknown SKU: " + sku);
        }
        return stock;
    }
}
```

The write annotation works when this method starts a writable transaction or joins an existing writable one. If an outer method already started a read-only transaction and the inner method joins it, the inner annotation does not upgrade the existing transaction. Fix the transaction boundary instead of adding a `flush()` to the inner method.

**Key points**
- A flushed update can still be rolled back.
- Detached instances do not participate in this context's dirty checking.
- A method that writes belongs inside a writable transaction, including at the outer boundary.

## Putting It All Together

For a single stock correction, load the entity and apply the domain method inside the service transaction. Let Hibernate synchronize at its normal flush point. Add a manual flush only after you can name the operation that needs to see SQL executed before it runs.

```mermaid
flowchart TD
    Start["Load and mutate in write transaction"] --> Need["Must SQL run before next step?"]
    Need -->|No| Normal["Let normal commit flush"]
    Need -->|Yes| Jpa["Does AUTO cover the next read?"]
    Jpa -->|Yes: overlapping JPQL query| Auto["Let AUTO flush, then run the query"]
    Jpa -->|No: direct JDBC read| Manual["Flush, then read in the same transaction"]
    Auto --> Commit["Commit the write transaction"]
    Manual --> Commit
    Normal --> Check["Verify from a new transaction"]
    Commit --> Check
```

1. **Load and mutate in write transaction → Must SQL run before next step?:** Start with a managed object and a clear transaction owner. Decide whether another operation in the same transaction needs the new database value.
2. **Must SQL run before next step? → Let normal commit flush:** If nothing needs the SQL early, let transaction completion synchronize the change. This keeps the first write as late as the workflow permits.
3. **Must SQL run before next step? → Does AUTO cover the next read?:** If an intermediate read must see the change, identify whether Hibernate executes and understands that read.
4. **Does AUTO cover the next read? → Let AUTO flush, then run the query:** For the overlapping JPQL count from this lesson, `AUTO` provides the ordering. An extra `flush()` is unnecessary.
5. **Does AUTO cover the next read? → Flush, then read in the same transaction:** For the direct JDBC read, explicitly synchronize first so the read can see the uncommitted write.
6. **Let AUTO flush, then run the query, or Flush, then read in the same transaction → Commit the write transaction:** Neither early flush commits the write. Complete the remaining work before committing.
7. **Let normal commit flush, or Commit the write transaction → Verify from a new transaction:** Check the durable result after the write transaction commits. A read from the original context could simply return the object you already changed.

For a local check, invoke `recount("MUG-001", 17)` without wrapping the call in an outer transaction. After the call succeeds, run the following SQL from a separate connection. It should return `17`. Reset the fixture to `24`, invoke `recountThenReject("MUG-001")`, and run the query again after the exception. It should return `24`, even though the transaction that rolled back logged an update.

```sql
select quantity
from stock_item
where sku = 'MUG-001';
```

When a production write looks missing, ask three questions in order: Was the instance managed when it changed? Did Hibernate send the update? Did the transaction commit? Each question points to different evidence: the service's attachment and transaction boundary, the SQL trace, and an independent read after completion. Following that order prevents you from adding `save()` or `flush()` to a method whose actual problem is a rollback.

**Key points**
- Use a managed entity and a writable transaction as the default update pattern.
- Let normal flush timing stand unless a specific operation needs earlier SQL.
- Verify persistence outside the original transaction, not by rereading the same Java object.
