# Batch Fetching and Batch Inserts

Your shipping service loads 48 orders for a dashboard. The dashboard needs to say whether each order has any lines. The first SQL statement finds the orders; then the loop issues up to 48 more statements, one for each order’s lines. Adding database connections doesn’t remove those extra trips.

The same service imports shipment events overnight. It sends hundreds of inserts, most with exactly the same SQL text and different values. A long transaction gives the import one commit, but it doesn’t by itself stop the driver from submitting each insert separately.

You change the dashboard so Hibernate can load lines for several orders when the loop first needs them. The response stays the same, but PostgreSQL handles fewer queries. It still sends the line rows for those orders, even though the dashboard only needs a yes-or-no answer.

On the import side, you let Hibernate hand repeated inserts to the JDBC driver in groups. You also limit how many Java objects Hibernate tracks at once. Those changes address different costs: submitting SQL, retaining objects, and committing data are three separate concerns.

**When access triggers a lazy load, Hibernate can load other eligible collections in the same select. JDBC insert batching groups executions of the same prepared INSERT, a SQL template with parameter placeholders.**

## Two Batches, Two Costs

A database round trip is a request sent to the database and the response awaited by the application. Many small requests accumulate that waiting time. Batch fetching reduces the number of read requests by asking for association rows for several owner identifiers at once. An owner identifier is the primary key of the entity whose collection is being loaded. Here, it’s an order ID, and the collection contains the order’s lines.

JDBC is the Java API Hibernate uses to talk to a relational database. For inserts, Hibernate can bind a set of values to a JDBC prepared statement, add it to a batch, then repeat with a new set of values. The driver receives an instruction to execute the group. That instruction doesn’t guarantee a particular wire format or a single multi-row `INSERT`; the driver decides how to send the work.

```mermaid
flowchart TD
    A["Shipping service"] --> B["Dashboard opens lazy lines"]
    A --> C["Import creates shipment events"]
    B --> D["One read for several order IDs"]
    C --> E["One JDBC submission for several inserts"]
```
1. **Shipping service** has two workloads with different sources of database traffic.
2. **Dashboard opens lazy lines** when the response builder first inspects an order’s collection.
3. **Import creates shipment events** with different values but the same insert SQL.
4. **One read for several order IDs** lets PostgreSQL return lines for multiple collections in one result.
5. **One JDBC submission for several inserts** lets the driver handle a group of bound parameter sets instead of receiving a separate execution call for each one.

Neither technique makes the underlying work disappear. The read still returns line rows, and every inserted event still needs a row and any associated index entries. Batch fetching can even read more than you need: if the user expands just one order, Hibernate may load nearby collections that never get used. For that dashboard, a query that returns an order ID and a yes-or-no value may be a better endpoint design. Batch fetching earns its place when you need the entities and expect to traverse several associations after the root query.

Think of three independent limits. A **fetch batch size** caps the number of owner IDs considered for a grouped read. A **JDBC batch size** caps the number of compatible SQL executions grouped by Hibernate. A **flush interval** in your import loop controls how many events you persist between explicit flushes, which synchronize pending changes with the database. None of these defines when a transaction commits.

**Key points**
- Batch fetching groups reads by owner ID; it does not limit the number of child rows returned.
- JDBC batching groups compatible SQL executions; it does not guarantee a multi-row SQL statement.
- Use a query that returns just the required fields when the application does not need entities.

## Build the Dashboard and Importer

The examples use an order with a lazy collection and an event with a generated ID. A **persistence context** is Hibernate’s set of managed entities and collections for a unit of work; it keeps their identity and tracks changes. Load the dashboard’s orders into one persistence context before touching their collections. On the import path, reuse one context within the transaction, but periodically discard the objects you no longer need.

```mermaid
flowchart TD
    A["Dashboard transaction"] --> B["Load up to 48 orders"]
    B --> C["Inspect lazy line collections"]
    D["Import transaction"] --> E{"Events remaining?"}
    E -- Yes --> F["Persist up to 128 events"]
    F --> G["Flush then clear"]
    G --> E
    E -- No --> H["Return to transaction interceptor"]
```
1. **Dashboard transaction** keeps the persistence context open while the service builds the response.
2. **Load up to 48 orders** retrieves a bounded set of root entities before the service inspects any collection.
3. **Inspect lazy line collections** gives Hibernate a chance to group reads because those orders are managed together.
4. **Import transaction** covers all windows, whether the importer starts it or joins an existing one.
5. **Events remaining?** starts a new window only if there is input left. Empty input requires no flush.
6. **Persist up to 128 events** adds the next window of new events to the persistence context.
7. **Flush then clear** sends pending changes to the database without committing, detaches the managed objects, and loops back to check for more input.
8. **Return to transaction interceptor** lets Spring complete a transaction it started for this invocation. If the importer joined an existing transaction, its owner decides when that transaction completes.

Put each public type in its own source file. JPA, the Jakarta Persistence API, supplies the entity and relationship annotations. Hibernate’s `@BatchSize` applies a fetch batch size to this particular collection role: `PurchaseOrder.lines`. The `mappedBy` value names the field on `OrderLine` that maps the foreign key. The example reads existing orders; it doesn’t use this association to create order lines.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.OneToMany;
import jakarta.persistence.Table;
import org.hibernate.annotations.BatchSize;

@Entity
@Table(name = "purchase_order")
public class PurchaseOrder {
    @Id
    private Long id;

    @OneToMany(mappedBy = "order", fetch = FetchType.LAZY)
    @BatchSize(size = 16) // Group lazy loads for this collection role.
    private List<OrderLine> lines = new ArrayList<>();

    protected PurchaseOrder() {
    }

    public Long getId() {
        return id;
    }

    public List<OrderLine> getLines() {
        return lines;
    }
}
```

```java
package com.example.shipping;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

@Entity
@Table(name = "order_line")
public class OrderLine {
    @Id
    private Long id;

    @ManyToOne(fetch = FetchType.LAZY)
    @JoinColumn(name = "order_id", nullable = false)
    private PurchaseOrder order;

    protected OrderLine() {
    }
}
```

The dashboard service first materializes the root result with `getResultList()`. It then builds response records inside the transaction. Calling `isEmpty()` on this ordinary lazy collection initializes it; the service isn’t asking PostgreSQL for an existence check. Returning the records instead of the entities ensures a later JSON serializer doesn’t decide which associations to load.

```java
package com.example.shipping;

import java.util.List;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderDashboard {
    private final EntityManager entityManager;

    public OrderDashboard(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<OrderSummary> firstPage() {
        List<PurchaseOrder> orders = entityManager.createQuery(
                        "select orders from PurchaseOrder orders order by orders.id",
                        PurchaseOrder.class)
                .setMaxResults(48)
                .getResultList();

        return orders.stream()
                .map(order -> new OrderSummary(
                        order.getId(), !order.getLines().isEmpty())) // Load inside the transaction.
                .toList();
    }

    public record OrderSummary(Long orderId, boolean hasLines) {
    }
}
```

On the write side, use a database **sequence**, a named database object that supplies numbers. Hibernate can obtain an ID from a sequence before it executes the insert. `allocationSize = 32` lets it reserve IDs in groups; that setting controls ID generation, not JDBC batching. If migrations own the schema, match the sequence increment to the mapping.

```java
package com.example.shipping;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.SequenceGenerator;
import jakarta.persistence.Table;

@Entity
@Table(name = "shipment_event")
@SequenceGenerator(
        name = "shipment_event_ids",
        sequenceName = "shipment_event_seq",
        allocationSize = 32)
public class ShipmentEvent {
    @Id
    @GeneratedValue(strategy = GenerationType.SEQUENCE, generator = "shipment_event_ids")
    private Long id;

    @Column(name = "tracking_code", nullable = false, length = 80)
    private String trackingCode;

    protected ShipmentEvent() {
    }

    public ShipmentEvent(String trackingCode) {
        this.trackingCode = trackingCode;
    }
}
```

With `spring-boot-starter-data-jpa` and the PostgreSQL JDBC driver, add these settings to `application.yml`. `hibernate.jdbc.batch_size` enables JDBC batching. `open-in-view: false` keeps data loading inside the service’s unit of work rather than leaving a persistence context available throughout a web request. Datasource settings are supplied separately.

```yaml
spring:
  jpa:
    open-in-view: false
    properties:
      hibernate.jdbc.batch_size: 32
```

Apply the following SQL once to an empty PostgreSQL schema for the examples. The `order_line` index supports lookups by the foreign key; PostgreSQL doesn’t automatically create an index on the referencing column just because you declared the constraint.

```sql
create table purchase_order (
    id bigint primary key
);

create table order_line (
    id bigint primary key,
    order_id bigint not null references purchase_order (id)
);

create index order_line_order_id_idx on order_line (order_id);

create sequence shipment_event_seq start with 1 increment by 32;

create table shipment_event (
    id bigint primary key,
    tracking_code varchar(80) not null
);
```

The importer below uses a flush interval of 128, so a full window has room for four groups of 32 compatible inserts. `persist()` makes an event managed. `flush()` synchronizes pending changes with the database, and `clear()` detaches every managed entity in the context. When the method is called through the Spring-managed bean, the transaction covers every window, including the last partial one.

```java
package com.example.shipping;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ShipmentEventImporter {
    private static final int FLUSH_INTERVAL = 128;

    private final EntityManager entityManager;

    public ShipmentEventImporter(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void importAll(Iterable<String> trackingCodes) {
        int pending = 0;
        for (String trackingCode : trackingCodes) {
            entityManager.persist(new ShipmentEvent(trackingCode));
            pending++;
            if (pending == FLUSH_INTERVAL) {
                entityManager.flush();
                entityManager.clear(); // Detach only after pending writes reach the database.
                pending = 0;
            }
        }
        if (pending != 0) {
            entityManager.flush();
            entityManager.clear();
        }
    }
}
```

Give this importer a persistence context dedicated to the job. If it joins a transaction already doing other work, its `flush()` can send that work too, and its `clear()` can detach objects the caller still expects to be managed. The `Iterable` also matters: it can supply input a row at a time, but passing a million-element list still retains that list regardless of how often Hibernate clears its context.

**Key points**
- Apply `@BatchSize` to the association you intend to traverse and load its owners together.
- A sequence can supply IDs without forcing Hibernate to execute each insert immediately.
- Flush before clearing, and don’t clear a context that other work still needs.

## Under the Hood

At startup, Spring boots the JPA `EntityManagerFactory`, implemented by Hibernate’s `SessionFactory`. Hibernate reads the entity mappings, learns that `PurchaseOrder.lines` has a batch size of 16, and records the sequence generator and the JDBC batch size. These are factory-level settings and mapping metadata. No order IDs or import rows are known yet. The injected `EntityManager` in the example is a Spring-managed reference that delegates to the transaction’s actual entity manager.

For a normal synchronous call to either service, Spring’s transaction interceptor establishes or joins a transaction on the calling thread. With `JpaTransactionManager`, a new transaction binds its entity manager to that thread. Hibernate does the work on that thread; enabling either kind of batching doesn’t create a background worker. The JDBC connection is used for database operations, and the thread waits for those operations to finish.

On the read path, Hibernate’s `Session` is the provider-level interface for the unit of work. Its internal `PersistenceContext` stores managed entities by identity and tracks their collections. A `BatchFetchQueue` makes eligible unfetched collections available for grouped loading. Collection candidates are grouped by **role**, the mapped association name; lines for purchase orders don’t get combined with an unrelated collection just because their owner IDs are both numbers.

```mermaid
sequenceDiagram
    participant App as Dashboard
    participant Sess as Session
    participant Lines as Lazy lines
    participant Queue as Batch queue
    participant DB as PostgreSQL
    App->>Sess: Load first page
    Sess->>DB: Select up to 48 orders
    DB-->>Sess: Order rows
    Sess->>Queue: Track batch candidates
    Sess-->>App: Managed orders
    App->>Lines: Check isEmpty
    Lines->>Sess: Initialize collection
    Sess->>Queue: Pick owners for this role
    Queue-->>Sess: Eligible order IDs
    Sess->>DB: Select lines for owners
    DB-->>Sess: Line rows
    Sess-->>Lines: Initialize fetched collections
    Lines-->>App: Return emptiness result
```
1. **Dashboard** asks **Session** to load the first page. **Session** sends the bounded root select to **PostgreSQL**, which returns the order rows.
2. **Session** materializes managed orders and records eligible collection candidates in **Batch queue**. It returns the managed orders to **Dashboard** without reading the lines.
3. **Dashboard** calls `isEmpty()` on **Lazy lines**. For this mapping, the collection must initialize, so it asks **Session** to load its contents.
4. **Session** asks **Batch queue** for owners with the same role. **Batch queue** returns eligible order IDs, including the triggering owner, up to the configured batch size.
5. **Session** sends a select for those owners to **PostgreSQL**. **PostgreSQL** returns the line rows, each carrying its owner’s foreign key.
6. **Session** uses those keys to initialize the fetched collections, including empty collections for owners with no rows. **Lazy lines** can now return the result to **Dashboard**; a later access to an already initialized collection needs no new collection query.

The association lookup has the meaning of `where order_id in (...)`. Don’t depend on that exact text in a log assertion: on PostgreSQL, Hibernate can use an array parameter with `= any (?)` for a batched key lookup. The ORM batch size counts **owners**, not bind markers or returned rows. For a fresh context with 48 eligible owners, three full groups of 16 would mean three collection selects in addition to the root select. Treat that as an illustration, not a promised count: already initialized collections, access order, and which keys are present in the context affect the work.

The write path starts with `EntityManager.persist()`. Hibernate obtains the sequence-generated identifier if it needs one. If the generator still has IDs available from its current allocation, it can assign one without another sequence query. It registers the event in the persistence context and queues an `EntityInsertAction` in its `ActionQueue`. At this point the event can have an ID without a corresponding insert having run.

```mermaid
sequenceDiagram
    participant App as Importer
    participant Sess as Session
    participant Queue as Action queue
    participant JDBC as JDBC driver
    participant DB as PostgreSQL
    App->>Sess: Persist a new event
    Sess->>Queue: Queue insert action
    App->>Sess: Flush pending changes
    Sess->>Queue: Execute queued inserts
    Queue->>JDBC: Bind values and addBatch
    Queue->>JDBC: Execute JDBC batch
    JDBC->>DB: Send insert work
    DB-->>JDBC: Return execution results
    JDBC-->>Sess: Return counts or error
    App->>Sess: Clear managed state
```
1. **Importer** calls `persist()` on **Session**, which manages the event, assigns its ID using the sequence generator, and adds an insert to **Action queue**. A sequence allocation may have required a database call before this insert was queued.
2. **Importer** calls `flush()` on **Session**. **Session** uses **Action queue** to execute the pending insert actions, rather than waiting for the transaction to finish.
3. While executing **Action queue** work, Hibernate binds the values for each compatible insert and calls `PreparedStatement.addBatch()` on the statement supplied by **JDBC driver**.
4. Hibernate calls `PreparedStatement.executeBatch()` when the batch fills and drains any remaining entries as part of the flush. **JDBC driver** sends the insert work to **PostgreSQL**. The diagram shows one group; this repeats for additional groups.
5. **PostgreSQL** returns execution results to **JDBC driver**, which reports counts or an error to **Session**. An execution error can make the flush fail; a successful flush means the writes ran, not that they committed.
6. After a successful flush, **Importer** calls `clear()` on **Session**. This releases Hibernate’s references to the managed entities. The database transaction remains open until Spring commits or rolls it back.

Hibernate can reuse a prepared statement for events with the same insert SQL. Each `addBatch()` stores another parameter set for later execution. Inserts with different SQL cannot occupy the same prepared statement batch. On a job that mixes entity types, alternating between SQL statements can leave groups partly filled. The single-entity importer avoids that extra variable, which makes it a useful baseline when you measure.

### See It Yourself

Run the dashboard in a fresh transaction against test data with 48 orders. Include orders with zero, one, and several lines so you can verify both the result and the query shape. Run the importer with 130 events to exercise a full flush window and a partial tail. Use this logging in a local profile, not as a permanent production setting:

```yaml
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

For the dashboard, find the root select first, then the selects constrained by order IDs. Disable the collection’s `@BatchSize` in a comparison run with no global fetch batch size set. On a fresh context, with no collection cache and every order inspected, expect a secondary select per order in that baseline. For inserts, SQL and bind logs show statement text and values, not how many JDBC batch executions took place. Set method breakpoints on `addBatch()` and `executeBatch()` in the PostgreSQL driver’s `org.postgresql.jdbc.PgPreparedStatement` class. Watch for repeated adds before execution, and check that the last partial batch executes too. The bind log may contain tracking codes or other sensitive values; turn it off when you finish.

**Key points**
- The factory holds mapping settings; the session’s persistence context tracks managed state and fetch candidates, and the session’s `ActionQueue` holds queued insert actions.
- A lazy access triggers the collection read, while a flush drains queued insert work into JDBC.
- Measure reads at the query boundary and write batching at the JDBC execution boundary.

## Keep Batches Effective in Production

A correct result doesn’t tell you whether you batched anything. The two mistakes below produce valid data with much less grouping than the code appears to promise.

```mermaid
flowchart TD
    A["Batching change"] --> B["Read path"]
    A --> C["Write path"]
    B --> D["Check rows and query count"]
    C --> E["Check batch fill and heap"]
    D --> F["Tune with real workloads"]
    E --> F
```
1. **Batching change** starts with separate evidence for reads and writes because the two mechanisms operate at different boundaries.
2. **Read path** can issue fewer queries but return more rows per query. **Check rows and query count** to see whether the change actually reduced the dashboard’s cost.
3. **Write path** can submit fewer executions but retain too many objects or split inserts into undersized groups. **Check batch fill and heap** to see how much work each execution carries and how much memory the import retains.
4. **Tune with real workloads** uses representative order sizes, concurrent traffic, and import lengths. A small fixture confirms behavior; it doesn’t tell you the right production limits.

### Wrong Read: Load and Inspect One Owner at a Time

This variant accepts known IDs. In a fresh context, it resolves one order and inspects its collection before moving to the next. There are no later owners in the context yet for Hibernate to select alongside the current one. `@BatchSize` can’t look ahead into `orderIds`.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OneAtATimeOrderDashboard {
    private final EntityManager entityManager;

    public OneAtATimeOrderDashboard(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<OrderDashboard.OrderSummary> summarize(List<Long> orderIds) {
        List<OrderDashboard.OrderSummary> summaries = new ArrayList<>();
        for (Long orderId : orderIds) {
            PurchaseOrder order = entityManager.find(PurchaseOrder.class, orderId);
            if (order != null) {
                summaries.add(new OrderDashboard.OrderSummary(
                        orderId, !order.getLines().isEmpty())); // No later owners are loaded yet.
            }
        }
        return summaries;
    }
}
```

The right order is the one in `OrderDashboard`: materialize a bounded group of owners, then inspect their collections in that same context. If your input is already a list of IDs rather than a page query, select those IDs as a group first. Don’t share an underlying `EntityManager` or its persistence context across threads. The injected Spring proxy can be shared because it delegates to the entity manager bound to the current transaction; concurrent requests don’t pool their collection batch candidates.

Under load, a batch size of 16 can still be expensive if one of those orders has thousands of lines. It’s a bound on owners, not a bound on row count, network bytes, or heap allocation. Check the plan for the foreign-key lookup with `EXPLAIN (ANALYZE, BUFFERS)` on representative test data. That command runs the query and reports its actual work. If you only need `hasLines`, compare against a query that computes it using `exists` in PostgreSQL before you try larger batches.

### Wrong Write: Flush After Each Event

This importer uses the same sequence and JDBC batch setting as the working version. It forces pending writes to execute after each event, so the next event has no chance to join the current batch.

```java
package com.example.shipping;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class FlushEveryEventImporter {
    private final EntityManager entityManager;

    public FlushEveryEventImporter(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void importAll(Iterable<String> trackingCodes) {
        for (String trackingCode : trackingCodes) {
            entityManager.persist(new ShipmentEvent(trackingCode));
            entityManager.flush(); // Executes before the next event can join.
        }
    }
}
```

Use the wider flush window in `ShipmentEventImporter`, and remember that flushing alone doesn’t remove managed objects. Keep unrelated queries out of the hot loop: under JPA’s default `AUTO` flush mode, a query that needs to see pending changes can trigger synchronization before your chosen boundary. Also avoid mapping `ShipmentEvent` with `GenerationType.IDENTITY` when you want this Hibernate insert batching path. An identity column supplies the ID when the row is inserted, so Hibernate cannot batch those entity inserts as it does with the sequence-backed mapping.

The import still holds one transaction open across every window. Flushed rows can hold locks until the end, and the active transaction uses a database connection. A long import competing with a busy dashboard can leave request threads waiting for connections. If you move to independently committed chunks, define what may remain committed after a failure and make retries safe against duplicate events. That’s a change to the import contract, not another Hibernate tuning knob.

**Key points**
- Load owners together before accessing their collections; Hibernate batches only candidates it knows about.
- Per-row flushes drain write batches early, and identity-generated IDs prevent Hibernate from batching those inserts.
- Keep heap usage, transaction duration, and connection contention separate when you tune.

## What Batching Is NOT

```mermaid
flowchart TD
    A["Choose the intended result"] --> B["Load in the root SQL"]
    A --> C["Control commit boundaries"]
    A --> D["Write rows without entities"]
    B --> E["Fetch join or projection"]
    C --> F["Transaction design"]
    D --> G["SQL or COPY"]
```
1. **Choose the intended result** before selecting a tool. Grouping repeated ORM operations doesn’t change what those operations mean.
2. **Load in the root SQL** means you want the data returned by the first query. **Fetch join or projection** lets you request associated entities or just the values the caller needs, respectively.
3. **Control commit boundaries** means you want to define which changes succeed or fail together. **Transaction design** sets those boundaries; a JDBC batch does not.
4. **Write rows without entities** means you don’t need JPA to manage each new object. **SQL or COPY** gives you a database-oriented write path, including PostgreSQL’s bulk data-loading command.

### Not a Fetch Join

A fetch join tells Hibernate to fetch an association in the root query. For this lazy mapping, batch fetching leaves the root SQL alone. When access triggers a collection load, the same select can initialize other eligible collections that have not been accessed. A collection fetch join can multiply root rows and interact badly with pagination. That’s why the dashboard uses a bounded root query without a collection join. If you only need summary values, a projection gives you those values without fetching full collections at all.

### Not a Commit Policy

`entityManager.flush()` sends SQL. Spring still commits or rolls back the surrounding transaction. If window six fails with an unchecked database exception that escapes the importer, Spring rolls back the single transaction, including the successful writes from windows one through five. Allocated sequence numbers can still be lost; a gap in IDs is not evidence that a row committed.

### Not a Bulk Load

JDBC batching still creates and manages one entity per event. Hibernate still assigns each entity an identity and creates an insert action for it. If the job is just loading a large file into a staging table and has no need for entity behavior, compare against PostgreSQL `COPY`. That path gives up ORM management for those rows, so choose it deliberately rather than expecting a higher batch size to turn ORM inserts into a bulk loader.

**Key points**
- A later grouped collection read is not a join in the original query.
- Flushing and executing a batch do not commit rows.
- If you don’t need entities, compare against a direct SQL or bulk-loading path.

## Putting It All Together

Start with the work the caller actually needs. For a page whose response traverses order entities, load the orders together, initialize only the collections you need, and construct the response before the transaction ends. If the caller only asks whether each order has a line, keep the entity-based example as a measurement baseline and compare it with a query that answers exactly that question.

For a write job that needs managed entities, choose an ID generator that can assign identifiers before inserts. Keep compatible work together, flush at a bounded interval, and clear a context that belongs to the import. First prove that groups form. Then check whether they help the import without hurting requests that share the database.

```mermaid
flowchart TD
    A["Measure the baseline"] --> B["Read needs entities"]
    A --> C["Write needs entities"]
    B --> D["Load owners then traverse"]
    C --> E["Queue inserts then flush"]
    D --> F["Verify rows and selects"]
    E --> G["Verify batch fill and rollback"]
```
1. **Measure the baseline** records query shape and row volume for the dashboard, and execution calls and transaction behavior for the import.
2. **Read needs entities** selects batch fetching when the application will use the associated objects, not merely a derived value.
3. **Write needs entities** selects JDBC batching when you want Hibernate to manage the new objects but don’t want one execution call per insert.
4. **Load owners then traverse** prepares the read candidates before the first lazy access, in one persistence context.
5. **Queue inserts then flush** gives Hibernate compatible work to group, with a clear boundary for releasing managed objects.
6. **Verify rows and selects** checks that you got the expected response and reduced database calls without pulling an unreasonable number of rows.
7. **Verify batch fill and rollback** checks that JDBC receives real groups and that an error in a later window rolls back earlier windows under the one-transaction policy.

Use the values in this lesson—16 owners, 32 executions, 128 events—as starting points for an experiment, not targets. Change one limit at a time. A smaller fetch batch can be better for skewed orders; a smaller flush window can be better for a memory-constrained importer. Accept the change when measurements show that it improves the workload you care about and preserves its behavior on failure.

**Key points**
- Treat collection fetch batch size, JDBC batch size, flush interval, and transaction scope as independent controls.
- Verify the response and rollback behavior before relying on a faster path.
- Choose production settings from measured row volume, batch fill, memory, and connection pressure.
