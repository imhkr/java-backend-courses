# When Not to Cache

At checkout, a customer sees that SKU `4815` has one unit left. Another customer buys it before the first customer clicks Reserve. The reservation service has to answer a different question from the product page: can this transaction take that unit now?

In the first version, the service reads the stock count through Hibernate, a library that maps Java objects to database rows. To save database reads, the team lets Hibernate reuse stock data across transactions. That makes repeated reads cheaper, but it does not make a count read earlier safe to act on. Even a count fetched directly from the database can change before the next statement.

The reservation service changes the operation instead of tuning how long a count is kept. It asks PostgreSQL to subtract one unit only if at least one is still available. The database reports whether it changed a row, and the service records the reservation in the same transaction: a group of database operations that commit or roll back together.

The product page can still show an approximate count if the business accepts it. A product title and a promise to reserve the last unit have different consequences when they are wrong. They do not need the same read path or the same rules about what can be reused.

**A cache is a store of previously computed or fetched data that lets a later operation reuse the result instead of repeating the original work.**

## Decide What a Stale Answer Would Break

An answer is *stale* when it no longer reflects a relevant change in the source data. If a product title is stale for a few seconds, a customer might see the old wording. If a count of one is stale when checkout uses it to approve an order, two customers might be promised the same unit. Start with the consequence, not with how often the value is read.

For each read, ask who writes the data, what the reader does with it, and how old an answer the caller can accept. A read used to make a promise needs a guarantee about the operation that makes the promise. A cache lifetime cannot provide that guarantee. A read used only to display a label might tolerate a known delay, but that does not mean caching will save enough work to justify adding it.

```mermaid
flowchart TD
    Input["Read requirement"] --> Promise["Makes a promise?"]
    Promise -->|Yes| DB["Enforce in PostgreSQL"]
    Promise -->|No| Delay["Can the answer be old?"]
    Delay -->|No| Fresh["Read from the source"]
    Delay -->|Yes| Evidence["Is reuse measurable?"]
    Evidence -->|No| Fresh
    Evidence -->|Yes| Candidate["Consider caching"]
```

1. **Read requirement** describes what the caller needs, such as displaying a title or reserving a unit.
2. **Makes a promise?** separates decisions that change business state from reads that only report it. A yes goes to **Enforce in PostgreSQL**, where the reservation rule and the stock change happen together. A no goes to **Can the answer be old?**
3. **Can the answer be old?** asks for an explicit tolerance for stale data. A no goes to **Read from the source**. For inventory, that means querying the authoritative database, not a copy that may lag. A yes goes to **Is reuse measurable?**
4. **Is reuse measurable?** asks whether requests repeat enough of the same work to justify storing results. A no also goes to **Read from the source**. A yes goes to **Consider caching**, where you still need to decide how old entries are removed and how the system behaves when they are missing.

There are three different kinds of reuse to keep separate. A JPA `EntityManager` works with a *persistence context*, the set of entity objects it currently manages. Its first-level cache keeps one managed object per entity type and identifier in that context. Hibernate's optional second-level cache can share entity state across persistence contexts in the same `SessionFactory`, the Hibernate object that creates sessions. Its optional query cache stores results for queries you opt in. Turning off the second-level and query caches does not remove the persistence context.

This distinction matters in an incident. If calling `find()` twice in the same persistence context returns an old count, a shared cache might not be involved at all. If a new transaction starts by reading state written outside Hibernate, the shared cache is a different suspect. Identify which layer supplied the answer before changing a setting.

**Key points**
- Decide whether a read is for display or for a business decision.
- Enforce the reservation rule in the same database operation that changes stock.
- The first-level cache stays in use even when Hibernate's optional caches are off.

## Put the Invariant in the Write

An *invariant* is a rule that must hold after every committed change. Here, stock must not go negative, and a committed reservation must have a corresponding decrement. The operation below reserves one unit for an existing SKU. It uses two tables so that the transaction either records the promise and spends the unit, or does neither.

```sql
CREATE TABLE inventory_item (
    sku bigint PRIMARY KEY,
    available integer NOT NULL CHECK (available >= 0)
);

CREATE TABLE stock_reservation (
    reservation_id uuid PRIMARY KEY,
    sku bigint NOT NULL REFERENCES inventory_item (sku)
);

INSERT INTO inventory_item (sku, available) VALUES (4815, 1);
```

The primary key gives PostgreSQL an index for locating a single SKU. The check constraint protects the nonnegative count, but it cannot tell whether a separate reservation insert corresponds to a unit that was actually spent. The examples share this JPA entity mapping. Each public Java type belongs in a file named after the type.

```java
package com.example.inventory;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "inventory_item")
public class InventoryItem {
    @Id
    private Long sku;

    @Column(nullable = false)
    private int available;

    protected InventoryItem() {
    }

    public int available() {
        return available;
    }

    public void decrement() {
        available--;
    }
}
```

Here is the wrong implementation. Spring's `@Transactional` annotation starts or joins a transaction when another bean calls the service through its Spring-managed proxy. A proxy is an object that intercepts the call to apply behavior such as opening a transaction before calling the service method. The transaction keeps the two writes together, but it does not turn the Java check and the later database write into one operation.

```java
package com.example.inventory;

import java.util.UUID;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ReadThenWriteReservations {
    private final EntityManager entityManager;

    public ReadThenWriteReservations(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public boolean reserveOne(long sku, UUID reservationId) {
        InventoryItem item = entityManager.find(InventoryItem.class, sku);
        if (item == null || item.available() < 1) { // Only checks the loaded object.
            return false;
        }

        item.decrement();
        entityManager.createNativeQuery("""
                insert into stock_reservation (reservation_id, sku)
                values (?1, ?2)
                """)
                .setParameter(1, reservationId)
                .setParameter(2, sku)
                .executeUpdate();
        return true;
    }
}
```

With two distinct reservation IDs, both transactions can load `available = 1` before either changes it. Each changes its own Java object to `0`. Hibernate detects the changed field and writes an assignment equivalent to `SET available = 0` for that SKU. There is no version check on this entity. The two writes can both succeed, the check constraint sees only nonnegative values, and the database ends up with two reservations. This is a *lost update*: one transaction overwrites a change made by another using a value calculated from an earlier read. No shared cache is needed to produce it.

The correct implementation puts `available >= 1` in the same SQL statement that subtracts the unit. It does not read or manage an `InventoryItem` object on this path. The statement returns the number of rows it changed.

```java
package com.example.inventory;

import java.util.UUID;

import jakarta.persistence.EntityManager;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ConditionalWriteReservations {
    private final EntityManager entityManager;

    public ConditionalWriteReservations(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public boolean reserveOne(long sku, UUID reservationId) {
        int changed = entityManager.createNativeQuery("""
                update inventory_item
                   set available = available - 1
                 where sku = ?1 and available >= 1
                """)
                .setParameter(1, sku)
                .executeUpdate();

        if (changed == 0) { // This statement did not take a unit.
            return false;
        }

        entityManager.createNativeQuery("""
                insert into stock_reservation (reservation_id, sku)
                values (?1, ?2)
                """)
                .setParameter(1, reservationId)
                .setParameter(2, sku)
                .executeUpdate();
        return true;
    }
}
```

The SKU is unique, so `changed` is either zero or one. This example deliberately treats a missing SKU and an exhausted SKU the same way. If the insert fails, for example because the reservation ID already exists, the exception must not be converted into a successful response; it propagates and the transaction rolls back. The unique ID and transaction rollback prevent a retry of a committed reservation from spending another unit. They do not replay the original outcome: the retry can report unavailable or fail on the duplicate ID.

```mermaid
flowchart TD
    Request["Reserve one unit"] --> Update["Conditional update"]
    Update -->|Zero rows| Decline["Return false"]
    Update -->|One row| Insert["Insert reservation"]
    Insert -->|Success| Result["Target method returns true"]
    Result -->|Service owns transaction| Commit["Commit both writes"]
    Result -->|Service joins outer transaction| Pending["Leave commit to outer transaction"]
    Insert -->|Failure| Rollback["Roll back both writes"]
```

1. **Reserve one unit** enters the transactional service with a SKU and a reservation ID.
2. **Conditional update** locates the SKU and subtracts a unit only if the database finds a qualifying row.
3. **Return false** handles zero changed rows. There is no decrement and no reservation to insert.
4. **Insert reservation** handles one changed row. It records which reservation took the unit.
5. **Commit both writes** is the successful outcome. When this service owns the transaction, the caller receives `true` only after the transaction proxy commits. If it joins an existing transaction, the outer transaction still has to commit.
6. **Roll back both writes** is the failed outcome. An insert failure that propagates out of the transaction prevents the decrement from being committed.

For this application, make the shared-cache policy explicit. These settings apply to the whole Hibernate persistence unit, not just `InventoryItem`. If the same persistence unit already caches reference entities for a measured reason, do not disable those caches indiscriminately. Keep inventory out of shared entity caching and do not opt its reads into the query cache. If you keep other Hibernate caches enabled in the same persistence unit, declare the affected query spaces for both native statements using `NativeQuery.addSynchronizedQuerySpace(...)`. Without that information, Hibernate can invalidate unrelated cache regions even though inventory itself is not cached.

```yaml
spring:
  jpa:
    properties:
      hibernate.cache.use_second_level_cache: false
      hibernate.cache.use_query_cache: false
```

**Key points**
- A transaction alone does not repair a read followed by an unconditional write.
- A conditional update makes checking and spending stock one database operation.
- Insert the reservation in the same transaction as the decrement.
- Do not interpret a successful method return as a commit if the method joined an outer transaction.

## Under the Hood

At startup, Spring Boot supplies the configured JPA properties when building the `EntityManagerFactory`, the JPA factory for persistence contexts. Hibernate builds its `SessionFactory` and the mapping that associates `InventoryItem.sku` with `inventory_item.sku`. The two settings above leave shared entity caching and query-result caching disabled. They do not change how Hibernate tracks entities in an individual context.

At run time, consider the wrong implementation first. The injected `EntityManager` is a Spring-managed reference that delegates to the one bound to the current transaction. In Hibernate, `SessionImpl` implements the session used for that work. Hibernate's persistence context tracks managed entities by an `EntityKey`, which identifies the entity and its identifier. When `find(InventoryItem.class, 4815L)` first loads the item, Hibernate selects the row and keeps the managed object. A second `find()` for the same key in that context can return the same Java object without asking PostgreSQL again.

For a normally loaded, writable entity, Hibernate tracks loaded state so it can tell what changed. Calling `decrement()` changes the Java object; it does not execute an SQL update. During *flush*, the step that sends pending changes to the database, Hibernate detects the changed field and issues the update. A native query executed through JPA can trigger a flush before the query runs, so you should not assume that the reservation insert runs first or that the stock update waits until commit. Either way, the check used the value already loaded into Java, and the generated assignment has no predicate that rejects a second reservation.

The corrected path has different work to do. Spring's `TransactionInterceptor` wraps the service call, and `JpaTransactionManager` manages the JPA transaction and binds the `EntityManager` to the calling thread. Hibernate executes the native update through JDBC, the Java database access API. The request thread waits for the statement result. The SQL does not load an `InventoryItem`, allocate one in the persistence context, or ask Hibernate to compare loaded state with current object state.

```mermaid
sequenceDiagram
    participant API as Caller
    participant TX as Spring Tx
    participant SVC as Service
    participant ORM as Hibernate
    participant DB as PostgreSQL
    API->>TX: reserveOne
    TX->>TX: Begin transaction
    TX->>SVC: Invoke reserveOne
    SVC->>ORM: Execute stock update
    ORM->>DB: Send conditional update
    DB-->>ORM: One row changed
    ORM-->>SVC: Return row count
    SVC->>ORM: Execute reservation insert
    ORM->>DB: Send reservation insert
    DB-->>ORM: Insert succeeded
    ORM-->>SVC: Return update count
    SVC-->>TX: Return true
    TX->>ORM: Commit transaction
    ORM->>DB: Commit
    DB-->>ORM: Commit confirmed
    ORM-->>TX: Commit returned
    TX-->>API: Return true
```

1. **Caller** invokes `reserveOne` on the Spring-managed service reference. **Spring Tx** begins a transaction in this example because there is no outer transaction.
2. **Spring Tx** invokes **Service** with a transaction-bound persistence context available on the current thread.
3. **Service** tells **Hibernate** to execute the stock update. **Hibernate** binds the SKU and sends the conditional statement to **PostgreSQL** through JDBC.
4. **PostgreSQL** changes one qualifying row and returns that count to **Hibernate**, which passes it to **Service**. If the count were zero, **Service** would skip the insert and return `false`.
5. **Service** submits the reservation insert to **Hibernate**, which sends it to **PostgreSQL** with the reservation ID and SKU.
6. **PostgreSQL** reports a successful insert. **Hibernate** returns its update count to **Service**, which does not need to branch on the count for this single-row insert.
7. **Service** returns `true` to **Spring Tx**. That is the target method's return, not yet the caller's response.
8. **Spring Tx** commits through the JPA transaction, and **Hibernate** sends the commit to **PostgreSQL**. **PostgreSQL** confirms it, and **Hibernate** returns control to **Spring Tx**.
9. **Spring Tx** returns `true` to **Caller** only after that commit succeeds.

Now put two transactions on SKU `4815`. Under PostgreSQL's `READ COMMITTED` isolation level, a statement generally reads data committed before it began, but a concurrent update to a target row has an extra rule. If the first transaction has already updated the row and has not finished, the second update can wait for it. If the first commits, PostgreSQL checks the second statement's `WHERE` condition against the updated row. With `available = 0`, the condition is false, so the second statement changes zero rows. If the first rolls back, the second can take the unit instead. At stronger isolation levels, a competing update can produce a serialization failure rather than return zero; any retry must start a new transaction.

Native SQL changes database state, not the fields of an `InventoryItem` already in the persistence context. If the correct service joins a transaction that already loaded the item, that object can still say `1` after the SQL takes the last unit. Keep the command path free of managed stock entities. If a larger workflow must use the same object afterward, `EntityManager.refresh(item)` reloads it, but it also overwrites local changes to that object. Refresh is a way to reconcile a managed object with the database, not a replacement for the conditional update.

### See It Yourself

Enable SQL logging in a local run to compare the application paths. The wrong implementation shows an initial entity `SELECT` and an entity `UPDATE`; run the corrected service in its own transaction and look for the conditional `UPDATE` without an entity `SELECT`. The successful path also issues the reservation `INSERT`. SQL logging shows which statements run, but not why one database session is waiting.

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
```

To see the wait, seed SKU `4815` with one unit and open two PostgreSQL sessions. Run the first two statements in session A. Before A commits, run the first two in session B. Then run `COMMIT` in A. Session B's update should finish having changed zero rows. Run `COMMIT` in B to finish the experiment. This test isolates the stock statement; it does not create reservations. To try the opposite branch, reset the fixture and roll back A instead.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;

UPDATE inventory_item
   SET available = available - 1
 WHERE sku = 4815 AND available >= 1;

COMMIT;
```

**Key points**
- `find()` can reuse a managed object even when both optional caches are disabled.
- The native update writes directly to the database; it does not update managed object fields.
- At `READ COMMITTED`, PostgreSQL can wait for a competing writer and then recheck the predicate.
- An SQL trace and a two-session experiment show different parts of the same operation.

## Measure the Work You Would Actually Avoid

A *cache key* identifies one reusable result. A *hit* means the cache can supply a usable result for the key; a *miss* means the application has to do the original work. A product title requested thousands of times under the same SKU is a different candidate from an inventory search keyed by warehouse, availability, sort order, and page. Each distinct parameter combination splits requests across more keys. If most keys are read once before their result changes or is discarded, storing those results adds work without avoiding many database calls.

*Invalidation* means declaring a stored result unusable after its source changes. A *time to live*, or TTL, makes a result expire after a chosen duration. The two solve different problems. Expiry limits how long one entry can be reused after it was stored; it does not guarantee that the next entry is fresh. Invalidation needs to account for every writer, including another service, a scheduled import, or an operator running SQL. An external writer does not automatically tell Hibernate that an entity or a cached query result depends on what it changed.

```mermaid
flowchart TD
    Load["Many reads for one key"] --> Check["Check stored result"]
    Check -->|Hit| Reply["Return stored result"]
    Check -->|Miss| Query["Query PostgreSQL"]
    Query --> Store["Store result"]
    Store --> Reply
    Store -->|Expires| Expired["Next read misses"]
    Expired --> Query
```

1. **Many reads for one key** represents concurrent requests for the same reusable result, such as one frequently opened product title.
2. **Check stored result** looks for a usable entry. A hit goes to **Return stored result**, avoiding the database query.
3. A miss goes to **Query PostgreSQL**. If many requests miss before any request finishes loading the value, each can issue its own query unless misses are coordinated.
4. After the query, **Store result** saves the value for future reads and sends the current request to **Return stored result**.
5. When the entry expires, **Next read misses** sends a later request back to **Query PostgreSQL**. Several concurrent requests can follow that same path at once.

That burst of duplicate database work is a *cache stampede*. It can happen on expiry, at application startup when a cache is empty, or after widespread invalidation. Under load, requests may wait first for a database connection and then for the query to finish. An application that handles traffic well only while the cache is warm has a capacity problem worth testing before adding another cached read.

Start with the read you would cache, not the reservation update. A direct stock display can select just the count rather than materializing an entity, which means building and managing a Java object from the row. This read is suitable for reporting the count visible to the statement, not for approving a reservation. Inspect how PostgreSQL executes it before adding a second copy of the result.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT available
  FROM inventory_item
 WHERE sku = 4815;
```

`ANALYZE` executes the statement and measures it; `BUFFERS` shows buffer activity. Use representative data: a tiny fixture may get a sequential scan even when an index is the right access path on the production table. PostgreSQL can also reuse database pages in memory, so a direct query does not imply a disk read every time. Check the plan, then measure request latency and database load at representative concurrency. A warm test with a single client will not reveal connection waits or a burst of concurrent misses.

The write path has a different bottleneck. If hundreds of customers want the same SKU, the database must coordinate modifications to the same row. A cached count does not remove that coordination. Keep the transaction short, avoid remote calls while it holds the row, and keep wait time, database connection usage, and failed reservations separate in your measurements. If the actual bottleneck is contention for the last unit, improving the hit rate for the display endpoint will not fix checkout.

**Key points**
- Measure reuse per key; aggregate read volume is not enough.
- Expiry does not account for external writers or make the next loaded value fresh.
- Test the cache-empty case before counting on hits to protect PostgreSQL.
- A cache for reads does not remove contention between writers of the same row.

## What Caching Is NOT

```mermaid
flowchart TD
    Cache["Cache decision"] --> Reuse["Reuse an earlier result"]
    Reuse -->|Does not provide| Safety["Safe reservation"]
    Reuse -->|Does not provide| Freshness["Fresh managed entity"]
    Reuse -->|Does not provide| Plan["Efficient miss query"]
```

1. **Cache decision** is the choice to store fetched or computed data so that later work can reuse it.
2. **Reuse an earlier result** is the benefit you can measure. It is not a new guarantee about the database state.
3. **Safe reservation** requires enforcing the stock rule when taking the unit. A conditional update does this in one statement. A read that checks availability under a row lock, followed by a write in the same transaction, can also enforce it. An earlier unprotected count cannot.
4. **Fresh managed entity** depends on the persistence context and whether it has reloaded the object, not just on shared-cache configuration.
5. **Efficient miss query** depends on the database statement and its execution plan. A hit avoids that statement, but a miss still pays for it.

### Not a Concurrency Control Mechanism

Concurrency control coordinates transactions that touch the same data. A cached `1` cannot decide which of two callers gets the last unit. Neither can two uncached reads of `1`. The conditional update is enough for this single-row rule. If a rule spans multiple rows, such as reserving an entire bundle across several SKUs, you need a design that enforces the larger rule too. Do not assume one guarded statement for one row protects an invariant across other rows.

### Not a Freshness Switch for Managed Objects

A *scalar* is a single value such as the integer count, rather than a managed entity. For a display read that does not need entity identity or change tracking, use SQL to fetch that value through Spring's `JdbcTemplate`, a JDBC helper that binds parameters and maps results. This example uses the authoritative data source and assumes the SKU exists; a caller that accepts arbitrary SKUs should define how to handle an absent row.

```java
package com.example.inventory;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class InventoryCountReader {
    private final JdbcTemplate jdbcTemplate;

    public InventoryCountReader(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    public int availableForExistingSku(long sku) {
        Integer available = jdbcTemplate.queryForObject(
                "select available from inventory_item where sku = ?",
                Integer.class,
                sku);
        if (available == null) {
            throw new IllegalStateException("Stock count must not be null");
        }
        return available;
    }
}
```

This query does not consult or refresh the JPA persistence context. If you call it inside a Spring-managed JPA transaction using the same data source, remember that JDBC also does not trigger a JPA flush: it cannot see a change that still exists only in a managed Java object. And its result remains subject to the transaction's database visibility rules. A direct query is an explicit choice about where to read, not a guarantee that nothing changes after the read.

### Not a Fix for an Expensive Miss

A cache can hide a costly database query until the day the key is new, the entry expires, or an import invalidates many entries at once. Fix an avoidable scan, a needless column fetch, or repeated reads inside one request before paying to keep a separate copy of results. If the query is still expensive and genuinely repeated, caching can be a good trade. The point is to know what a miss costs before you put it on the critical path.

**Key points**
- Coordinate competing writers in the database, not through cached reads.
- Choose a scalar read when you need one value and no managed entity.
- Improve the miss path before optimizing it away on hits.

## Putting It All Together

Give the catalog, the stock display, and checkout separate policies. A catalog title can be a cache candidate if the product owner accepts delayed updates and measurements show that the same keys are reused. A stock display that needs a direct read can select the count from the authoritative database and make clear that the count is not a reservation. Checkout should ignore both display values and attempt the write.

```mermaid
flowchart TD
    Page["Product page"] --> Title["Read product title"]
    Page --> Count["Read stock count"]
    Title --> Catalog["Optional title cache"]
    Count --> Select["Select count in PostgreSQL"]
    Checkout["Checkout"] --> Reserve["Attempt reservation"]
    Reserve -->|Committed| Confirm["Confirm reservation"]
    Reserve -->|Zero rows| Decline["Report unavailable"]
    Reserve -->|Database failure| Failure["Report failure"]
```

1. **Product page** asks for a name to display and for a stock count. Those two reads can use different freshness rules.
2. **Read product title** may use **Optional title cache** when a delayed title is acceptable and measurements justify storing it.
3. **Read stock count** uses **Select count in PostgreSQL** for the value visible to that statement. It does not promise a unit to the reader.
4. **Checkout** calls **Attempt reservation** when the customer asks to buy. It passes the SKU, not an earlier count, to the conditional write.
5. **Confirm reservation** follows a committed decrement and reservation insert. That is the point at which the service can tell the customer it took the unit.
6. **Report unavailable** follows a completed attempt that changed zero rows. For this example, missing and exhausted SKUs have the same outcome.
7. **Report failure** handles a database error separately from zero rows. If the connection fails around commit and the outcome is unknown, do not claim the unit was unavailable or immediately repeat the write as a new reservation.

Verify checkout with two independent transactions, one unit, and two distinct reservation IDs. At `READ COMMITTED`, with neither transaction failing or hitting a timeout, the expected outcome is one committed reservation, one attempt that changes zero stock rows, and a final count of zero. Test rollback separately: force the insert to fail, then check from a new transaction that the stock decrement was not committed. These tests protect the business rule whether or not somebody later adds caching to the catalog.

Keep the operational signals separate too. A zero-row update is a normal business outcome. A lock wait, a connection wait, or a failed insert says something else about the system. If the catalog uses a cache, measure how many database reads it eliminates and what happens when it is empty. None of those cache metrics can tell you whether checkout oversold a SKU; test and monitor the reservation rule directly.

**Key points**
- Read titles, display stock, and reserve units according to their different guarantees.
- Test both competing reservations and rollback after a failed insert.
- Add caching only where measured reuse is worth the cost of keeping another copy.
