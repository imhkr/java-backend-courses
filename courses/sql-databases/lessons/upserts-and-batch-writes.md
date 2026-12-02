# Upserts and Batch Writes

Warehouse 7 reports that it has nine units of `A-17` on hand. The report carries revision `41`, a number assigned by the source that increases each time it publishes a new quantity for that item at that warehouse. Your Java importer needs to keep the latest reported quantity, not a history of every report.

The first importer asks the database whether the item exists, then chooses to insert or update it. Two workers ask at the same time. Both see no row. One inserts successfully; the other gets a duplicate-key error. The database protected the row’s identity, but the application made its decision using information that was already out of date.

The team replaces the two-step write, but another bug appears: revision `40` arrives late and restores the old quantity of twelve. Fixing the insert race did not tell the database which report should win. That rule needs to be part of the write, too.

The new importer lets PostgreSQL decide whether to insert, update, or leave the row alone. It submits a bounded group of reports at a time, so it no longer makes a separate database call from Java for every item. A late report leaves the stored quantity at nine.

**An upsert inserts a row or handles a key conflict in one SQL statement, while a batch write submits a group of writes together instead of issuing a separate application call for every row.**

## Choose the Conflict Rule

A **snapshot** is the latest reported state for one item at one warehouse. A **key** identifies that snapshot: warehouse `7` and SKU `A-17` together, where a SKU is the item’s catalog code. Neither value works alone. A warehouse stocks many items, and an item can be stocked at many warehouses.

Make that identity a database rule. A **primary key** requires that its columns identify at most one stored row and that none of the key values are null. Save this definition as `sql/inventory.sql`:

```sql
CREATE TABLE inventory_snapshot (
    warehouse_id bigint NOT NULL,
    sku text COLLATE "C" NOT NULL,
    source_revision bigint NOT NULL CHECK (source_revision >= 0),
    on_hand integer NOT NULL CHECK (on_hand >= 0),
    PRIMARY KEY (warehouse_id, sku)
);
```

This example treats SKU spelling as exact: `A-17` and `a-17` are different keys. The feed also promises that an equal revision for the same key carries the same quantity. That promise matters: if two producers can assign revision `41` to different quantities, the database cannot infer which one is newer.

The tempting implementation reads before writing:

```sql
BEGIN;

SELECT source_revision
FROM inventory_snapshot
WHERE warehouse_id = 7 AND sku = 'RACE-1';

-- Wrong: an empty result does not reserve this key.
INSERT INTO inventory_snapshot (warehouse_id, sku, source_revision, on_hand)
VALUES (7, 'RACE-1', 41, 9);

COMMIT;
```

Imagine pausing two workers just after the `SELECT` on an empty key. Both decide to insert. When the first worker commits, the other gets SQLSTATE `23505`, PostgreSQL’s code for a uniqueness violation. Putting the read and insert in one transaction, a group of operations that commits or rolls back as a unit, does not make an ordinary `SELECT` reserve an absent row.

Instead, put both the identity and the winning rule in the statement:

```sql
INSERT INTO inventory_snapshot AS stored
    (warehouse_id, sku, source_revision, on_hand)
VALUES (7, 'A-17', 41, 9)
ON CONFLICT (warehouse_id, sku) DO UPDATE
SET source_revision = EXCLUDED.source_revision,
    on_hand = EXCLUDED.on_hand
-- Right: compare with the stored revision at the point of the write.
WHERE EXCLUDED.source_revision > stored.source_revision
RETURNING warehouse_id, sku, source_revision, on_hand;
```

The **conflict target** is the column list after `ON CONFLICT`. It tells PostgreSQL which uniqueness rule can send this insert down the update path. `EXCLUDED` names the proposed row on that path; `stored` is the alias for the target table. The `WHERE` belongs to `DO UPDATE`: it checks whether to update the conflicting row, not whether to attempt the insert.

```mermaid
flowchart TD
    A["Proposed snapshot"] --> B{"Key already present?"}
    B -->|No| C["Insert snapshot"]
    B -->|Yes| D{"Proposed revision greater?"}
    D -->|Yes| E["Update snapshot"]
    D -->|No| F["Leave snapshot unchanged"]
```

1. The **Proposed snapshot** supplies the key, revision, and quantity. PostgreSQL checks whether the **Key already present?** decision identifies a conflict on that key.
2. If there is no conflict, **Insert snapshot** stores the proposed row. There is no older revision to compare.
3. If there is a conflict, **Proposed revision greater?** compares the incoming revision with the stored revision while PostgreSQL controls access to the conflicting row.
4. A greater revision takes **Update snapshot**, replacing both the quantity and its revision. An equal or smaller revision takes **Leave snapshot unchanged**, so a replay or late report cannot undo newer state.

On a fresh key, the statement returns `(7, 'A-17', 41, 9)`. Run it again with revision `40` and quantity `12`: it returns no rows, and the stored quantity stays at nine. `RETURNING` reports rows inserted or updated by the statement, not rows merely found in conflict.

Without the `WHERE` clause, the same `DO UPDATE` would accept revision `40`. That is valid SQL implementing the wrong rule: the last successful update to the row wins, regardless of source revision or command arrival order.

**Key points**
- Put snapshot identity in a database key, not in a preflight query.
- Use `ON CONFLICT` to resolve the insert race and `DO UPDATE ... WHERE` to control which values win.
- Treat equal revisions as replays only when the source guarantees equal payloads.

## Batch the Writes from Java

Once the single-row rule works, choose how many reports to submit together. A **JDBC batch** is an ordered group of commands submitted through Java’s database API. A **chunk** is the bounded slice of input your application chooses to process together. Here, one chunk becomes at most one JDBC batch and commits in one transaction. Those boundaries agree because the code makes them agree, not because JDBC requires it.

Before opening the transaction, **coalesce** the reports: keep one candidate per key, choosing the greatest revision. If the chunk contains `A-17` at revisions `40` and `41`, only `41` needs to reach PostgreSQL. Then sort the surviving candidates by key. Writers using the same order are less likely to wait on each other in a cycle.

```mermaid
flowchart LR
    A["Input chunk"] --> B["Highest revision per key"]
    B --> C["Candidates in key order"]
    C --> D["JDBC batch"]
    D --> E["Chunk commit"]
```

1. The **Input chunk** contains at most 200 reports. The cap applies to incoming rows, even if many would collapse to the same candidate.
2. **Highest revision per key** uses a map keyed by warehouse and SKU. It retains one report per item and warehouse so the application does not submit redundant writes.
3. **Candidates in key order** sorts that map’s values by warehouse and then SKU. The order is shared across instances of this writer.
4. The **JDBC batch** uses one parameterized statement with different values for each candidate. The writer does not build SQL by concatenating SKU strings.
5. **Chunk commit** makes the batch’s changes permanent together. If an exception aborts the transaction, the chunk makes no partial changes.

Save this writer as `src/main/java/com/example/inventory/InventoryBatchWriter.java`. It uses Spring’s `JdbcTemplate` to manage JDBC statements and `TransactionTemplate` to run code within a transaction.

```java
package com.example.inventory;

import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@Service
public class InventoryBatchWriter {

    public static final int MAX_INPUT_ROWS = 200;

    private static final String UPSERT = """
            INSERT INTO inventory_snapshot AS stored
                (warehouse_id, sku, source_revision, on_hand)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (warehouse_id, sku) DO UPDATE
            SET source_revision = EXCLUDED.source_revision,
                on_hand = EXCLUDED.on_hand
            WHERE EXCLUDED.source_revision > stored.source_revision
            """;

    private static final Comparator<Snapshot> KEY_ORDER =
            Comparator.comparingLong(Snapshot::warehouseId)
                    .thenComparing(Snapshot::sku);

    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    public InventoryBatchWriter(
            JdbcTemplate jdbc, PlatformTransactionManager transactionManager) {
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(transactionManager);
    }

    public void writeChunk(List<Snapshot> incoming) {
        if (incoming.size() > MAX_INPUT_ROWS) {
            throw new IllegalArgumentException("Chunk exceeds " + MAX_INPUT_ROWS + " rows");
        }

        Map<Key, Snapshot> latestByKey = new HashMap<>();
        for (Snapshot snapshot : incoming) {
            Key key = new Key(snapshot.warehouseId(), snapshot.sku());
            // Keep one candidate per key before opening the transaction.
            latestByKey.merge(key, snapshot, InventoryBatchWriter::newest);
        }

        List<Snapshot> candidates = latestByKey.values().stream()
                .sorted(KEY_ORDER)
                .toList();
        if (candidates.isEmpty()) {
            return;
        }

        // The nontransactional caller gives each chunk its own commit.
        transactions.executeWithoutResult(status -> {
            jdbc.batchUpdate(UPSERT, candidates, candidates.size(), (statement, snapshot) -> {
                statement.setLong(1, snapshot.warehouseId());
                statement.setString(2, snapshot.sku());
                statement.setLong(3, snapshot.sourceRevision());
                statement.setInt(4, snapshot.onHand());
            });
        });
    }

    private static Snapshot newest(Snapshot previous, Snapshot candidate) {
        return candidate.sourceRevision() > previous.sourceRevision()
                ? candidate
                : previous;
    }

    private record Key(long warehouseId, String sku) {}

    public record Snapshot(long warehouseId, String sku, long sourceRevision, int onHand) {
        public Snapshot {
            Objects.requireNonNull(sku, "sku");
        }
    }
}
```

`TransactionTemplate` joins an existing transaction by default. The example calls it without an outer transaction, so each nonempty chunk commits when `writeChunk` returns. Wrap the importing loop in a transaction and that changes: the writes can hold locks until the outer transaction ends. Don’t add that wrapper unless you want the larger unit of work.

The writer ignores JDBC update counts because its contract is to apply the latest snapshot, not to classify each input report. A count of `1` does not distinguish an insert from an update. A count of `0` can mean the revision check rejected a stale report. JDBC also permits `Statement.SUCCESS_NO_INFO`, which means a command succeeded without a precise affected-row count. Use the single-statement `RETURNING` form when a caller actually needs the rows that changed.

**Key points**
- Bound the input before creating the batch, and keep one candidate per key.
- Set the chunk’s transaction boundary deliberately; `batchUpdate` does not commit a chunk by itself.
- Don’t treat JDBC update counts as a record of which reports won.

## Under the Hood

The JDBC starter brings in HikariCP and JDBC support. Boot auto-configures the `DataSource`, `JdbcTemplate`, and JDBC transaction manager, and Spring constructs the writer. The writer stores the SQL string and a `TransactionTemplate`; it does not prepare SQL during bean construction. `JdbcTemplate` creates the `PreparedStatement` on the connection used for the write. In this example, the `CommandLineRunner` invokes the writer after the context is refreshed but before Boot publishes `ApplicationReadyEvent`.

For each chunk, the writer builds the `HashMap` and sorts the candidates on the calling thread before asking Spring for a transaction. With no enclosing transaction, this preparation happens before the writer borrows a connection or acquires any row locks.

```mermaid
sequenceDiagram
    participant App as App thread
    participant Tx as Tx manager
    participant Jdbc as JdbcTemplate
    participant Driver as pgJDBC
    participant Pg as PostgreSQL
    App->>Tx: Begin chunk
    Tx->>Driver: Disable auto commit
    Tx-->>App: Connection bound
    App->>Jdbc: Submit batch
    Jdbc->>Driver: Bind values and add commands
    Jdbc->>Driver: Execute batch
    Driver->>Pg: Send commands and values
    Pg-->>Driver: Send command results
    Driver-->>Jdbc: Return update counts
    Jdbc-->>App: Return batch results
    App->>Tx: Commit chunk
    Tx->>Driver: Commit connection
    Driver->>Pg: Send COMMIT
    Pg-->>Driver: Confirm commit
    Driver-->>Tx: Return from commit
    Tx-->>App: Release connection and return
```

1. **App thread** asks **Tx manager** to begin the chunk through `TransactionTemplate`. Spring’s JDBC transaction manager uses `DataSourceTransactionManager` to obtain a connection. It disables auto-commit through **pgJDBC** if needed and binds the connection to the calling thread. Auto-commit is the JDBC mode that commits each statement on its own.
2. With the connection bound, **App thread** calls **JdbcTemplate**. `DataSourceUtils.getConnection` finds that same connection, rather than checking out another one. That is how the statement becomes part of the transaction Spring just started.
3. **JdbcTemplate** creates a `PreparedStatement`, the JDBC object that holds SQL with parameter positions. For each candidate it calls the supplied setter, then `addBatch()`. The setter supplies four values; `addBatch()` queues that set for a later `executeBatch()`.
4. When **JdbcTemplate** calls `executeBatch()`, **pgJDBC** sends work to **PostgreSQL**. The driver can send multiple executions without waiting for each command result before sending the next. **PostgreSQL** sends command results back; **pgJDBC** converts them to JDBC update counts, and **JdbcTemplate** returns the batch results to **App thread**.
5. Once the callback returns normally, **App thread**, through the template, asks **Tx manager** to commit. The manager calls `Connection.commit()`; **pgJDBC** sends `COMMIT` to **PostgreSQL** and returns after the server acknowledges it. **Tx manager** then unbinds the connection, restores its state as needed, and returns it to the pool. The caller can now report success.

No background Spring worker runs this batch. The calling Java thread waits for the JDBC calls, and PostgreSQL executes each connection’s work in its server process for that session. A JDBC batch is not one write running in parallel across 200 server workers. Nor is it necessarily one network exchange: the driver controls how it sends commands and receives results. With statement rewriting disabled in this example, each parameter set remains a separate SQL command.

Inside PostgreSQL, the primary key created a **unique B-tree index**, a searchable structure that also enforces uniqueness. PostgreSQL uses that index as the **arbiter**: the index that decides whether the proposed key can be inserted or conflicts with another row. That choice is made when PostgreSQL plans the statement, not by `JdbcTemplate`.

After checking the proposed row against the table’s `NOT NULL` and `CHECK` constraints, PostgreSQL’s `ExecInsert` probes the arbiter for a conflict. This precheck can avoid a speculative insert that would have to be canceled, but it cannot reserve the key: another transaction can attempt the same insert between the check and the write.

If the precheck finds no conflict, PostgreSQL can use a **speculative insertion**, a provisional row insertion that it can confirm or cancel. It attempts the row and index entries. If a concurrent insertion changes the result of the uniqueness check, PostgreSQL can cancel the provisional insert and retry the conflict decision. A competing session may have to wait for a provisional attempt or its transaction to resolve before it can decide what to do.

When PostgreSQL finds a conflicting row, `ExecOnConflictUpdate` tries to lock it before evaluating the `DO UPDATE` condition. If a concurrent change invalidates the row it found, PostgreSQL can recheck the conflict at the default `READ COMMITTED` isolation level. Once it can act on the conflicting row, it compares the revisions. A greater revision produces a new stored row version. A stale revision produces no updated version, but that check still required access to the locked row. A replay can therefore wait even when it changes nothing.

That is the difference between avoiding unnecessary updates and avoiding contention. The revision predicate does the first. It cannot make many transactions writing the same warehouse and SKU proceed independently.

### See It Yourself

Open two `psql` sessions to the same disposable database after creating the table. In session A, insert a fresh demonstration key and leave the transaction open:

```sql
BEGIN;

INSERT INTO inventory_snapshot (warehouse_id, sku, source_revision, on_hand)
VALUES (99, 'TRACE-1', 101, 3);

-- Leave this transaction open while session B runs.
```

In session B, submit an older report for that key:

```sql
INSERT INTO inventory_snapshot AS stored
    (warehouse_id, sku, source_revision, on_hand)
VALUES (99, 'TRACE-1', 100, 8)
ON CONFLICT (warehouse_id, sku) DO UPDATE
SET source_revision = EXCLUDED.source_revision,
    on_hand = EXCLUDED.on_hand
WHERE EXCLUDED.source_revision > stored.source_revision
RETURNING source_revision, on_hand;
```

Session B waits instead of deciding from the absence of a committed row. In an optional third session, observe the waiting session and its blocker:

```sql
SELECT pid, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocked_by
FROM pg_stat_activity
WHERE datname = current_database()
  AND wait_event_type = 'Lock';
```

Run `COMMIT;` in session A. Session B finishes with zero returned rows: it now has a committed conflict to resolve, and `100` is not greater than `101`. Query the key and you will find revision `101` and quantity `3`.

**Key points**
- Spring binds a connection to the caller’s thread so the JDBC batch and commit use the same transaction.
- PostgreSQL resolves the key conflict through the unique index, then locks a conflicting row before checking the revision.
- A stale write can wait and acquire a lock even though it updates no row.

## Keep Batches Safe Under Load

A JDBC batch and a **multi-row insert** are different shapes. The first submits several commands through JDBC. The second is one SQL command with several tuples in its `VALUES` list. PostgreSQL does not allow one `INSERT ... ON CONFLICT DO UPDATE` statement to affect the same target row twice.

Try this on the demonstration database:

```sql
INSERT INTO inventory_snapshot AS stored
    (warehouse_id, sku, source_revision, on_hand)
-- Wrong: two candidates for the same target row in one statement.
VALUES (7, 'D-18', 40, 12), (7, 'D-18', 41, 9)
ON CONFLICT (warehouse_id, sku) DO UPDATE
SET source_revision = EXCLUDED.source_revision,
    on_hand = EXCLUDED.on_hand
WHERE EXCLUDED.source_revision > stored.source_revision;
```

For a fresh `D-18` key, this fails with SQLSTATE `21000`: the statement would insert the row and then affect the same row again. The correct input shape keeps the winning revision for `D-18` before constructing the statement:

```sql
INSERT INTO inventory_snapshot AS stored
    (warehouse_id, sku, source_revision, on_hand)
-- Right: one candidate per target key in this statement.
VALUES (7, 'D-18', 41, 9), (7, 'D-19', 6, 4)
ON CONFLICT (warehouse_id, sku) DO UPDATE
SET source_revision = EXCLUDED.source_revision,
    on_hand = EXCLUDED.on_hand
WHERE EXCLUDED.source_revision > stored.source_revision;
```

The pgJDBC setting `reWriteBatchedInserts` lets the driver combine eligible batched inserts. Do not assume that turning it on rewrites every upsert or preserves the same detail in returned update counts. Check the SQL shape and counts for the actual driver and statement you deploy. Coalescing by key gives you valid input for either command shape and saves redundant conflict checks even when rewriting is off.

Choose batch size by measuring where time goes. A cap of 200 is a starting point, not a throughput target. Larger chunks can reduce submission overhead, but they can also hold connections and row locks longer. If SKU values or other fields can be large, cap bytes as well as rows. Watch chunk duration, time waiting for a pool connection, database lock waits, and retry rates. If waits concentrate on one key, a larger batch won’t make that key writable by two transactions at once.

A **deadlock** occurs when transactions wait on one another in a cycle. Consistent key order reduces one way to create that cycle, but other writers can touch the same data in a different order. A **serialization failure** means PostgreSQL cannot let a transaction commit under the requested isolation guarantees. In either case, retry the failed transaction from the beginning, not from a position inferred from the batch’s update counts.

```mermaid
flowchart TD
    A["Chunk attempt"] --> B{"Outcome"}
    B -->|Commit confirmed| C["Advance checkpoint"]
    B -->|Retryable transaction failure| D{"Retry budget left?"}
    B -->|Invalid data or SQL| E["Report failure"]
    B -->|Commit response lost| F["Replay or reconcile"]
    D -->|Yes| G["Back off"]
    G --> A
    D -->|No| E
```

1. A **Chunk attempt** starts a transaction and submits the prepared batch. The **Outcome** includes commit, not just the return from `executeBatch()`.
2. If commit is confirmed, **Advance checkpoint** records the source position up to which processing is complete. Advancing it earlier could lose reports if the database rolls back.
3. On a retryable transaction failure, let the failed transaction end and check **Retry budget left?**. If budget remains, **Back off** outside the transaction, then start a new **Chunk attempt** with the same input. Otherwise, go straight to **Report failure**.
4. Invalid data or invalid SQL goes straight to **Report failure**. More attempts won’t repair a negative quantity or a malformed statement.
5. If the commit response is lost, **Replay or reconcile** handles the fact that the database may already have committed. This snapshot writer can replay the same reports without moving a key back to an older revision. If the operation has other effects, verify what committed before deciding to repeat it.

In PostgreSQL, `40P01` identifies a deadlock and `40001` a serialization failure. When Spring wraps a JDBC exception, inspect the underlying SQL exception for its SQLSTATE. Keep the retry loop outside the chunk transaction. A batch exception may include counts for some commands, but those counts tell you about execution, not whether the transaction committed.

**Key points**
- Send at most one candidate per key into a multi-row `ON CONFLICT DO UPDATE` statement.
- Measure connection and lock waits before increasing batch size.
- Retry whole transactions with a limit, and distinguish rollback from an unknown commit outcome.

## What an Upsert Batch Is NOT

```mermaid
flowchart TD
    A{"What must the write preserve?"}
    A -->|Latest quantity| B["Snapshot upsert"]
    A -->|Every adjustment| C["Event ledger"]
    A -->|Whole file or nothing| D["Import transaction"]
    A -->|Fast file transfer| E["Stage and merge"]
```

1. **What must the write preserve?** asks what correctness requires before you choose a write mechanism.
2. For the latest quantity, **Snapshot upsert** keeps one row per key and replaces it only with a greater revision.
3. For every adjustment, **Event ledger** keeps one record per event so an adjustment can be identified even after later changes.
4. For whole-file success or failure, **Import transaction** sets the commit boundary around the whole import, not around each JDBC batch.
5. For fast file transfer, **Stage and merge** loads raw rows into an intermediate table, then validates and merges candidates into the live table.

### An Event Ledger

An **event ledger** records individual changes, such as “shipment `S-203` added three units,” instead of just storing the latest quantity. If you apply a delta by addition, retrying the same event can apply it twice:

```sql
UPDATE inventory_snapshot
SET on_hand = on_hand + 3  -- Wrong for replay: the same shipment adds three again.
WHERE warehouse_id = 7 AND sku = 'A-17';
```

Our upsert replaces a quantity only when the source revision advances. For events that must be applied once, give each event a stable identifier, enforce its uniqueness in the ledger, and make recording the new event and applying its effect part of the same transaction. The snapshot key identifies the item, not the event.

### An Import-Wide Transaction

Suppose the feed is a file of 10,000 reports and the importer commits each group of 200. If the last chunk fails, all earlier successful chunks remain committed. A JDBC batch cannot make earlier commits disappear.

That behavior suits a resumable feed. It does not suit a file that must become visible as a unit. One transaction can encompass multiple JDBC batches if the file is small enough; it also keeps earlier work open until the last batch finishes. If that creates unacceptable lock or connection time, load and validate outside the live write path, then design a separate publication step.

### A Bulk Loader

PostgreSQL’s `COPY` transfers rows into a table. It does not apply the revision rule or run `ON CONFLICT` for each row. For a large CSV file, you can load it into a **staging table**, an intermediate table that holds proposed rows, and merge the winners with one set-based insert. For example, run this in `psql` with a local `inventory.csv` whose header and columns are in the listed order:

```sql
BEGIN;
CREATE TEMP TABLE inventory_stage (LIKE inventory_snapshot) ON COMMIT DROP;

\copy inventory_stage (warehouse_id, sku, source_revision, on_hand) FROM 'inventory.csv' WITH (FORMAT csv, HEADER true)

INSERT INTO inventory_snapshot AS stored
    (warehouse_id, sku, source_revision, on_hand)
SELECT DISTINCT ON (warehouse_id, sku)
    warehouse_id, sku, source_revision, on_hand
FROM inventory_stage
-- Highest revision first within each key.
ORDER BY warehouse_id, sku, source_revision DESC
ON CONFLICT (warehouse_id, sku) DO UPDATE
SET source_revision = EXCLUDED.source_revision,
    on_hand = EXCLUDED.on_hand
WHERE EXCLUDED.source_revision > stored.source_revision;

COMMIT;
```

The example assumes the same equal-revision contract as the Java writer. `DISTINCT ON` keeps the first staged row for each key in the given sort order. If you must reject any invalid input row, validate the staged data before collapsing it; checking the winners alone can miss bad rows discarded during that step. Staging changes how you move and prepare the data. It does not remove index checks or contention during the merge.

**Key points**
- Use a snapshot upsert to preserve current state, not to record every event.
- Choose file-wide atomicity explicitly; it does not follow from batching.
- Use staging when the cost of moving and preparing large files justifies an extra step.

## Putting It All Together

The runnable example sends two chunks. The first contains two versions of `A-17` and one report for `B-42`. The second contains a late report for `A-17`. The first chunk demonstrates coalescing before JDBC; the second demonstrates why the database still needs the revision check.

```mermaid
flowchart LR
    A["First chunk"] --> B["A-17 at 41 and B-42 at 12"]
    B --> C["First commit"]
    C --> D["Late A-17 at 40"]
    D --> E["No row updated"]
    E --> F["Second commit"]
```

1. **First chunk** includes `A-17` at revisions `40` and `41`. Coalescing drops `40`, leaving **A-17 at 41 and B-42 at 12** as the candidates.
2. **First commit** makes those snapshots visible together in a fresh database.
3. **Late A-17 at 40** arrives in a separate transaction. Java can’t discard it based on other reports in the chunk because it is the only one there.
4. PostgreSQL checks the stored revision and reaches **No row updated**. **Second commit** still succeeds: processing a stale snapshot is a valid outcome.

Save the entry point as `src/main/java/com/example/inventory/InventoryApplication.java`:

```java
package com.example.inventory;

import java.util.List;

import com.example.inventory.InventoryBatchWriter.Snapshot;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication implements CommandLineRunner {

    private final InventoryBatchWriter writer;

    public InventoryApplication(InventoryBatchWriter writer) {
        this.writer = writer;
    }

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }

    @Override
    public void run(String... args) {
        writer.writeChunk(List.of(
                new Snapshot(7, "A-17", 40, 12),
                new Snapshot(7, "A-17", 41, 9),
                new Snapshot(7, "B-42", 12, 5)
        ));
        writer.writeChunk(List.of(new Snapshot(7, "A-17", 40, 12)));
    }
}
```

Use this `pom.xml` with Java 25:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>inventory</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.postgresql</groupId>
            <artifactId>postgresql</artifactId>
            <scope>runtime</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the connection settings in `src/main/resources/application.yml`:

```yaml
spring:
  datasource:
    url: "jdbc:postgresql://localhost:5432/inventory?reWriteBatchedInserts=false"
    username: inventory
    password: "${INVENTORY_DB_PASSWORD}"
```

With a local PostgreSQL database named `inventory`, a role of the same name that can create and write the table, and `INVENTORY_DB_PASSWORD` set for the application, apply the schema once and run the importer:

```bash
psql -X -v ON_ERROR_STOP=1 -h localhost -U inventory -d inventory -f sql/inventory.sql
mvn spring-boot:run
psql -X -h localhost -U inventory -d inventory -c \
  "SELECT sku, source_revision, on_hand FROM inventory_snapshot
   WHERE warehouse_id = 7 AND sku IN ('A-17', 'B-42') ORDER BY sku;"
```

On a fresh database, the final query returns `A-17` at revision `41` with nine units and `B-42` at revision `12` with five units. Run the importer again without recreating the table. Both quantities stay the same. That makes replay safe for this snapshot table, but it does not mean the second run is free: it still checks conflicts, can wait for locks, and holds a connection until each chunk finishes.

**Key points**
- The unique key enforces snapshot identity for every writer. To prevent stale overwrites, require every snapshot writer to use the revision predicate or enforce that rule at the database write boundary.
- Use a bounded, coalesced batch to control work per transaction.
- Verify both the final stored values and the behavior when a competing transaction holds the key.
