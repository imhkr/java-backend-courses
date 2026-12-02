# MVCC

A Java service shows the combined balance of two wallets. Wallet `42` holds 10,000 cents and wallet `77` holds 10,000 cents. A customer transfers 3,000 cents from the first wallet to the second. The combined balance should stay at 20,000 cents.

The transfer runs in one database transaction: both balance changes commit together, or neither takes effect. The report also runs in a transaction, but it uses two queries. It reads wallet `42` just before the transfer commits and wallet `77` just after. The report shows 23,000 cents.

Neither query read an uncommitted value. The first returned the old sender balance, and the second returned the new recipient balance. The report combined two answers that were correct at different times.

You fix the report by reading both balances in one SQL statement. When a report genuinely needs several statements, you give those statements a shared view of the data instead. Neither fix needs to lock the wallets against ordinary transfers.

**Multiversion concurrency control (MVCC) lets the database keep multiple versions of a row and use a snapshot to decide which version a read can see.**

## One Transfer, Two Views

A snapshot is a record the database uses to decide which transactions’ changes a read may see. It is not a copy of the table. The old and new balances can both exist in storage, and two queries can legitimately choose different versions of the same wallet.

An isolation level controls what a transaction can observe while other transactions run. In PostgreSQL, the default level, `READ COMMITTED`, gives each ordinary `SELECT` its own view. The query sees changes committed before its snapshot was taken, plus changes made by earlier statements in its own transaction. A second query in that transaction can see a transfer that committed in the meantime.

```mermaid
flowchart TD
    Start["Before transfer: 10000 and 10000"] --> Sender["Report reads wallet 42: 10000"]
    Sender --> Transfer["Transfer commits: 7000 and 13000"]
    Transfer --> Recipient["Report reads wallet 77: 13000"]
    Sender --> Total["Report total: 23000"]
    Recipient --> Total
```
1. **Before transfer: 10000 and 10000** is the initial committed state. The combined balance is 20,000 cents.
2. **Report reads wallet 42: 10000** uses a snapshot taken before the transfer commits. The report keeps that value while it prepares the next query.
3. **Transfer commits: 7000 and 13000** makes both new balances available to later snapshots. The committed total is still 20,000 cents.
4. **Report reads wallet 77: 13000** uses a new snapshot taken after the commit, so it gets the new recipient balance.
5. **Report total: 23000** adds the values from **Report reads wallet 42: 10000** and **Report reads wallet 77: 13000**. That total never existed in a committed state in this example.

A transaction boundary alone does not make several reads share a snapshot. That is useful when each query asks a fresh question: a support tool that refreshes a single wallet balance should normally see a transfer that has just committed. It is wrong when several queries contribute to one answer and the values must describe the same state.

PostgreSQL's `REPEATABLE READ` gives ordinary reads in a transaction a shared snapshot of other transactions’ changes. The report can finish using the old balances while transfers continue. The trade-off is that it won't see those newly committed transfers, and PostgreSQL may have to keep old row versions until the report finishes.

**Key points**
- A snapshot is a visibility rule for reads, not a copy of the data.
- At `READ COMMITTED`, two queries in one transaction can see different committed states.
- Choose a shared snapshot when several reads must describe the same state.

## Reproduce the Mixed-Time Report

Use two `psql` sessions to stand in for the reporting service and the transfer service. A session is one connection to PostgreSQL. Separate connections matter here because a transaction belongs to its connection; opening a second terminal only helps if it opens a second connection.

Create a disposable database, then run `psql` in two terminals connected to it. These commands use your usual PostgreSQL connection settings.

```bash
createdb mvcc_lab
psql -X --dbname=mvcc_lab
```

In Session A, create the table and seed both wallets. Leave Session B idle until the first report query has run.

```sql
CREATE TABLE mvcc_wallet (
    id bigint PRIMARY KEY,
    balance_cents integer NOT NULL CHECK (balance_cents >= 0)
);

INSERT INTO mvcc_wallet (id, balance_cents)
VALUES (42, 10000), (77, 10000);
```

In Session A, start a read-only report transaction. Run the first query and leave the transaction open. `READ ONLY` prohibits ordinary writes to this table from the report; it does not change the report's isolation level.

```sql
BEGIN ISOLATION LEVEL READ COMMITTED, READ ONLY;

SELECT balance_cents
FROM mvcc_wallet
WHERE id = 42; -- Returns 10000 before the transfer.
```

In Session B, transfer 3,000 cents and commit. The two updates belong together: without the transaction, a report could see a committed debit before the credit, a different problem from the one we're reproducing.

```sql
BEGIN;

UPDATE mvcc_wallet
SET balance_cents = balance_cents - 3000
WHERE id = 42;

UPDATE mvcc_wallet
SET balance_cents = balance_cents + 3000
WHERE id = 77;

COMMIT;
```

Back in Session A, ask for the recipient balance. It returns 13,000. A single statement that reads both wallets now returns 20,000, confirming that the mixed total comes from combining answers, not from an incomplete transfer.

```sql
SELECT balance_cents
FROM mvcc_wallet
WHERE id = 77; -- Returns 13000 using a new snapshot.

SELECT sum(balance_cents) AS total_cents
FROM mvcc_wallet
WHERE id IN (42, 77); -- Returns 20000 from one snapshot.

COMMIT;
```

Now reset the balances in Session B outside an explicit transaction, using `psql`'s default autocommit behavior. Repeat the first query in A, changing the isolation level to `REPEATABLE READ`. Once that query returns, run the same transfer in B and commit it.

```sql
-- Session B: reset before Session A starts the next report.
UPDATE mvcc_wallet
SET balance_cents = 10000
WHERE id IN (42, 77);

-- Session A: run these lines, then run the transfer in Session B.
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;

SELECT balance_cents
FROM mvcc_wallet
WHERE id = 42;
```

```mermaid
sequenceDiagram
    participant A as Session A
    participant D as PostgreSQL
    participant B as Session B
    A->>D: BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY
    A->>D: SELECT wallet 42
    D-->>A: 10000
    B->>D: Transfer 3000 and COMMIT
    A->>D: SELECT wallet 77
    D-->>A: 10000
    A->>D: COMMIT
    A->>D: SELECT wallet 77
    D-->>A: 13000
```
1. **Session A** sends `BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY` to **PostgreSQL**. This sets the isolation level and read-only mode but does not yet establish the transaction snapshot.
2. **Session A** selects wallet `42`. **PostgreSQL** takes the report's snapshot and returns `10000`.
3. **Session B** transfers 3,000 cents and commits. **PostgreSQL** makes the changes available to new snapshots without replacing Session A's snapshot.
4. **Session A** selects wallet `77` inside the report. **PostgreSQL** returns `10000` because the report still uses its original snapshot.
5. **Session A** commits, ending the transaction that held the report's snapshot. Its next `SELECT` runs in a new transaction, so **PostgreSQL** returns `13000`.

Finish the run in Session A:

```sql
SELECT balance_cents
FROM mvcc_wallet
WHERE id = 77; -- Returns 10000 in the report snapshot.

COMMIT;

SELECT balance_cents
FROM mvcc_wallet
WHERE id = 77; -- Returns 13000 in a new transaction.
```

The order matters. If B commits after A's `BEGIN` but before A's first `SELECT`, A's repeatable-read report sees the *new* balances in both queries. When reproducing this in an application, pause after the first query, not merely after starting the transaction.

**Key points**
- Use two database connections to reproduce overlapping transactions.
- In this repeatable-read report, the first `SELECT`, not `BEGIN`, fixes the snapshot.
- One statement gives the two wallet reads a shared snapshot without a stronger isolation level.

## Under the Hood

With the blocking JDBC queries used here, the thread executing the query waits for PostgreSQL to return the result. In these examples, one PostgreSQL server process, called a backend, serves each connection. The report and transfer use different backends. The report's view is managed in the database, not by the JDBC driver or by the Java objects holding the query results.

The wallet table uses PostgreSQL's heap storage: ordinary table data is stored in pages, and each stored row version is called a tuple. A wallet ID identifies the logical row, but an update can leave more than one physical tuple for that ID. To return a balance, PostgreSQL must decide which of those tuples is visible.

```mermaid
sequenceDiagram
    participant A as Session A
    participant B as Backend
    participant S as Snapshot
    participant H as Heap access
    participant V as Visibility check
    A->>B: SELECT wallet 77
    B->>S: GetTransactionSnapshot
    S-->>B: New or retained snapshot
    B->>H: Read heap tuples with query snapshot
    H->>V: Check candidate tuple
    V-->>H: Visible or hidden
    H-->>B: Visible tuple
    B-->>A: Query result
```
1. **Session A** sends the query for wallet `77` to its **Backend**. The backend prepares to execute the statement in Session A's transaction.
2. The **Backend** calls `GetTransactionSnapshot`. **Snapshot** returns a view for the current statement at `READ COMMITTED`, or the retained transaction view if the `REPEATABLE READ` report already established one.
3. The **Backend** runs the query. **Heap access** reads tuples using the query snapshot, either by scanning the table or by fetching candidates found through the wallet's primary-key index.
4. **Heap access** passes a candidate tuple to **Visibility check**. The check returns **Visible or hidden** based on the tuple's transaction information and the snapshot.
5. **Heap access** supplies the **Visible tuple** to the query executor in the **Backend**. The executor projects the balance, and the backend sends the **Query result** to **Session A**.

### What the snapshot records

Opening the connection does not establish the report's snapshot. PostgreSQL can acquire a snapshot during server-side preparation, for example when analyzing a `SELECT` in the extended query protocol's `Parse` phase. At `REPEATABLE READ`, that acquisition can establish the transaction snapshot before execution. `GetSnapshotData` uses shared bookkeeping about transactions, called the process array, to establish visibility bounds and account for transactions in progress. For this example, three fields explain what happens to another transaction's changes:

- Snapshot `xmin` is a lower bound: older transaction IDs weren't still running at the snapshot. That alone does not tell you whether they committed or aborted.
- Snapshot `xmax` is an upper bound: other transactions with IDs at or beyond that cutoff are too new to be visible in the snapshot.
- Snapshot `xip` records in-progress top-level transaction IDs within the bounds. A writer on that list is still treated as in progress for this snapshot even if it has since committed.

For the ordinary `SELECT` in `psql`, `PortalStart` sets up the query with its execution snapshot before `ExecutorStart` initializes the executor. PostgreSQL can also acquire a snapshot earlier for query analysis and planning. This is why the useful boundary is the first statement that needs a snapshot, not the moment the executor reads its first table page. At `REPEATABLE READ`, later statements use the same base view of concurrent transactions.

### What the update changes

The transfer's `UPDATE` does not overwrite the old balance in place. The executor's `ModifyTable` operation hands the update to the table access method via `table_tuple_update`. For a heap table, this reaches `heap_update`, which creates a new tuple and records the update on the old one.

The tuple fields `xmin` and `xmax` share names with the snapshot fields but describe something different. In a simple update, the **new tuple's** `xmin` identifies the transaction that created it, and the **old tuple's** `xmax` identifies the transaction that superseded it. Don't treat a nonzero tuple `xmax` by itself as proof of deletion: the field can also carry row-lock information, and an updating transaction can abort.

Committing the transfer records its outcome; it does not walk the table and remove the old tuples. PostgreSQL tracks transaction outcomes in `pg_xact`. The tuple header can also cache transaction status so a later read need not look up the same outcome again.

### Why the same check can return a different balance

For heap tuples read with an MVCC snapshot, `HeapTupleSatisfiesVisibility` dispatches to `HeapTupleSatisfiesMVCC`. That check uses the tuple header, the snapshot, and transaction status as needed. It considers the creating transaction and, where relevant, the transaction that updated or deleted the tuple. The reader's own transaction is a separate case: for example, a later statement can see an insert made by an earlier statement in the same transaction, before anyone else can see it.

For Session A's old snapshot, the writer was either still in progress or too new. The new recipient tuple is therefore invisible. The writer's update also doesn't invalidate the old recipient tuple *for that snapshot*, so A sees 10,000 cents. A fresh snapshot taken after the transfer commits can see the new tuple and no longer sees the old one. The act of committing didn't change the rules for A's already-established view.

If the transfer rolls back instead, its new tuples never become visible to other transactions and its updates don't invalidate the old balances. The visibility checks account for the abort; PostgreSQL doesn't need to put the original balances back by rewriting the old tuples.

### See It Yourself

Repeat the `REPEATABLE READ` run with the query below as Session A's first read. Run the same query again in A after B commits, then in B outside its transfer transaction. `ctid` gives the selected tuple's physical location. It is a diagnostic value, not a durable row identifier.

```sql
SELECT pg_current_snapshot() AS read_snapshot,
       id,
       balance_cents,
       xmin AS creating_xid,
       xmax AS tuple_xmax,
       ctid AS tuple_location
FROM mvcc_wallet
WHERE id = 42;
```

A keeps returning the old sender balance and tuple location. B sees the new balance and a different location for the same wallet ID. A's second read can show a changed `tuple_xmax` on the old tuple even though its balance is unchanged: the tuple header now records the update, but A still decides visibility using its old snapshot. Compare the selected balances and tuple locations rather than expecting specific transaction IDs.

**Key points**
- Updates create new heap tuples; commits don't immediately remove old ones.
- A snapshot can exclude a writer even after that writer commits.
- Tuple metadata describes a row version; snapshot metadata defines a reader's view.

## The Cost of Keeping a Snapshot Open

Suppose the wallet report now exports a large file. The service reads the data, sends it to a document renderer, waits for a network upload, and only then commits. The snapshot remains open during that wait even if PostgreSQL isn't executing a query. Meanwhile, transfers keep creating row versions.

An old snapshot can hold back the cleanup horizon: the boundary beyond which PostgreSQL must still consider that an older transaction could need a version. Heap pruning and `VACUUM` reclaim versions when they are no longer needed. Autovacuum runs maintenance automatically, but running it more often cannot make a version safe to remove while a snapshot can still see it.

```mermaid
flowchart TD
    Report["Report holds old snapshot"] --> Versions["Old versions stay"]
    Transfers["Transfers add row versions"] --> Versions
    Versions --> Pages["More pages may remain in use"]
    Report --> Release["Report ends transaction"]
    Release --> Cleanup["Cleanup can reuse space"]
```
1. **Report holds old snapshot** means PostgreSQL must preserve row versions that the report could still read, not just the rows it has already selected.
2. **Transfers add row versions** as writers commit new balances. Those updates combine with the retained snapshot to produce **Old versions stay**: some superseded versions cannot yet be reclaimed.
3. **Old versions stay** can lead to **More pages may remain in use**. A busy table can need more storage and more work to scan, even when its number of logical rows hasn't grown.
4. **Report ends transaction** releases its snapshot. **Cleanup can reuse space** once no other holder needs the old versions and pruning or vacuum reclaims them. This is not a promise that the table file shrinks on disk.

Keep consistency-sensitive database work inside the transaction and slow work outside it. For a bounded export, collect the result, commit, then render and upload. For an export too large to collect that way, decide which requirement matters: one consistent view for the whole export, or short transactions for individual batches. Independently committed batches do not share a snapshot. If you need one view for a long export, budget for the retention cost and monitor it.

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;

SELECT id, balance_cents
FROM mvcc_wallet
WHERE id IN (42, 77)
ORDER BY id;
-- Wrong: wait for the renderer or upload before sending COMMIT.

COMMIT; -- Right: finish the read, commit, then render and upload.
```

When cleanup falls behind, start by looking for old transactions and a retained visibility horizon. Run this from a separate connection:

```sql
SELECT pid,
       state,
       clock_timestamp() - xact_start AS transaction_age,
       backend_xmin,
       age(backend_xmin) AS xmin_age_in_transactions
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND xact_start IS NOT NULL
ORDER BY age(backend_xmin) DESC NULLS LAST;
```

An old `backend_xmin` is evidence that a backend is holding back a visibility boundary. `transaction_age` measures elapsed time; `age(backend_xmin)` measures distance in transaction IDs, not seconds. A read-only report can hold a snapshot even if it never acquires a write transaction ID. Conversely, `idle in transaction` by itself doesn't prove that a backend holds an old snapshot: a `READ COMMITTED` transaction can release its statement snapshot between queries.

Check the table as well. `n_dead_tup` is an estimate of dead tuples, not a count of the rows held by any one report. Compare it over time with autovacuum activity and the old horizons identified in the first query. If the evidence points to a report waiting on an upload, shortening that transaction addresses the cause; changing the vacuum schedule alone does not.

```sql
SELECT relname, n_live_tup, n_dead_tup, last_autovacuum
FROM pg_stat_user_tables
WHERE relname = 'mvcc_wallet';
```

**Key points**
- The cost of a long snapshot increases when a busy table keeps producing new versions.
- End the transaction before rendering, calling another service, or uploading results.
- Investigate old visibility horizons and table statistics together; neither identifies the cause on its own.

## What MVCC Is NOT

```mermaid
flowchart TD
    Need["What do you need?"] --> Lock["Block a competing row change"]
    Need --> Rule["Enforce a rule across rows"]
    Need --> History["Read yesterday's balance"]
    Lock --> Locking["Use a locking operation"]
    Rule --> Coordination["Coordinate the whole rule"]
    History --> Audit["Store business history"]
```
1. **What do you need?** separates three requirements that choosing a visible row version doesn't satisfy by itself.
2. If you need to **Block a competing row change**, **Use a locking operation** that makes competing writers wait for the work that depends on the row.
3. If you need to **Enforce a rule across rows**, **Coordinate the whole rule** so concurrent transactions can't each approve a change based on the same outdated evidence.
4. If you need to **Read yesterday's balance**, **Store business history** so that answer survives normal cleanup of old tuple versions.

### A Read Lock on Every Row

An ordinary `SELECT` doesn't take a row lock that blocks updates to each wallet it reads. Its snapshot lets the report keep seeing the old version while a writer creates a new one. That's why the transfer in the lab doesn't have to wait for the report.

Locks still exist. Two updates to the same wallet have to coordinate; they cannot both replace the same row independently. A plain read also takes a table-level lock that can conflict with operations such as schema changes requiring exclusive access. MVCC does not promise that every query proceeds without waiting.

Use `FOR UPDATE` if a decision really must exclude competing changes to a row until related work finishes. Don't add it to the balance report to make the report coherent: it adds contention and doesn't, by itself, give several queries a shared snapshot.

```sql
BEGIN;

SELECT balance_cents
FROM mvcc_wallet
WHERE id = 42
FOR UPDATE; -- Hold the row lock for work in this transaction.

-- Make the dependent decision and write here, if needed.
COMMIT;
```

### A Guarantee That Every Business Rule Holds

Suppose a new rule says the two wallets must retain at least 15,000 cents combined. Two withdrawals start with a combined balance of 20,000 cents. Each checks whether withdrawing 4,000 cents from its own wallet would leave enough. Each predicts 16,000 cents. If both succeed, the actual total is 12,000 cents.

At `REPEATABLE READ`, the two withdrawals can both commit: they read the same starting state but update different rows. Neither overdraws an individual wallet. PostgreSQL's `SERIALIZABLE` isolation level adds a stronger requirement: successful transactions must have an outcome consistent with running them one at a time. If both withdrawal paths use it, PostgreSQL can reject a transaction rather than let both commit an outcome that violates that requirement.

```sql
BEGIN ISOLATION LEVEL SERIALIZABLE; -- Use this on both withdrawal paths.

SELECT sum(balance_cents)
FROM mvcc_wallet
WHERE id IN (42, 77);

UPDATE mvcc_wallet
SET balance_cents = balance_cents - 4000
WHERE id = 42
  AND (
      SELECT sum(balance_cents)
      FROM mvcc_wallet
      WHERE id IN (42, 77)
  ) - 4000 >= 15000;

COMMIT;
```

To compare the levels, start with 20,000 cents combined and at least 4,000 cents in each wallet. Use `id = 77` for the other session's update and let both sessions finish the first `SELECT` before either updates. `REPEATABLE READ` is the wrong level for this check alone. At `SERIALIZABLE`, handle a serialization failure (`SQLSTATE 40001`) by retrying the **whole transaction**, including the reads. If the other withdrawal has committed, the retried condition no longer passes, and the update affects zero rows. The rule still comes from your SQL; the isolation level governs which concurrent outcomes are allowed.

### A Historical Query API

Old tuples exist to serve eligible snapshots, not to answer arbitrary questions about the past. The earlier `ctid` query shows the tuple visible *now to that session*. It cannot pick a version by business timestamp. After the last eligible snapshot is gone, PostgreSQL can reclaim that version.

If support needs to explain why a customer's balance changed yesterday, record the business events you need to answer that question, such as a durable transfer entry written in the same transaction as the balance changes. Retain that history according to the business requirement rather than relying on whether the heap has been cleaned up.

**Key points**
- Plain reads don't block ordinary row updates, but writers still coordinate through locks.
- A consistent view of several rows does not stop concurrent writes from breaking a rule across those rows.
- Store audit history explicitly; old tuples are not an audit trail.

## Putting It All Together

Start by asking how many statements the report really needs. With two known wallet IDs, one statement is enough. Some reports need several queries because the results have different shapes or a later query depends on an earlier result. For those, choose the isolation level at the transaction boundary and make that boundary as short as the work allows.

```mermaid
flowchart TD
    Report["Build the wallet report"] --> Choice["Can one statement answer it?"]
    Choice -->|Yes| Single["Read both wallets in one SELECT"]
    Choice -->|No| Shared["Use one short REPEATABLE READ transaction"]
    Single --> Result["Return the total"]
    Shared --> Result
```
1. **Build the wallet report** means producing one total whose inputs agree on the state of the database. **Can one statement answer it?** asks whether both inputs can be read together.
2. On **Yes**, **Read both wallets in one SELECT** uses one statement snapshot even at `READ COMMITTED`. That supplies both inputs to **Return the total**.
3. On **No**, **Use one short REPEATABLE READ transaction** gives the required statements one shared view of other transactions’ changes. Finish that transaction and **Return the total** before starting unrelated work.

In a Spring Boot application with `spring-boot-starter-jdbc` and the PostgreSQL JDBC driver, configure the lab database through `application.yml`. The URL is a JDBC URL, for example `jdbc:postgresql://localhost:5432/mvcc_lab`.

```yaml
spring:
  datasource:
    url: "${WALLET_JDBC_URL}"
    username: "${WALLET_DB_USER}"
    password: "${WALLET_DB_PASSWORD}"
```

This service shows the two-query mistake, the two-query fix, and the single-statement version. The single statement selects both named wallets and produces one result; if either seeded wallet is missing, it produces no result rather than quietly summing just one wallet.

```java
package com.example.mvcc;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class WalletReportService {

    private final JdbcTemplate jdbc;

    public WalletReportService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(readOnly = true, isolation = Isolation.READ_COMMITTED)
    public long mixedTimeTotalCents() {
        int senderBalance = balance(42L);
        int recipientBalance = balance(77L); // Wrong: this SELECT can see a later commit.
        return (long) senderBalance + recipientBalance;
    }

    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ) // Share one view.
    public long repeatableTotalCents() {
        int senderBalance = balance(42L);
        int recipientBalance = balance(77L);
        return (long) senderBalance + recipientBalance;
    }

    public long singleStatementTotalCents() {
        return jdbc.queryForObject("""
                SELECT CAST(sender.balance_cents AS bigint) + recipient.balance_cents
                FROM mvcc_wallet AS sender
                CROSS JOIN mvcc_wallet AS recipient
                WHERE sender.id = 42 AND recipient.id = 77
                """, Long.class);
    }

    private int balance(long walletId) {
        return jdbc.queryForObject("""
                SELECT balance_cents
                FROM mvcc_wallet
                WHERE id = ?
                """, Integer.class, walletId);
    }
}
```

Call the transaction-annotated methods from another Spring bean with no enclosing transaction for this example. Spring's transaction proxy, the wrapper that intercepts the service call, can then start a transaction at the declared isolation level and bind its connection to the work. A direct call from another method in the same service does not pass through that wrapper. Joining an existing transaction also does not upgrade its isolation just because the inner method requests a different level.

To verify the behavior from Java, pause the report after its first wallet query and run the transfer from a separate connection. The mixed-time method can return 23,000; the repeatable method returns 20,000 from the old view. The single-statement version returns 20,000 whether its snapshot falls before or after the transfer. It answers the actual question with one database round trip and doesn't keep a snapshot open between queries.

**Key points**
- Prefer one SQL statement when it can answer the whole question.
- For several reads that must agree, start a short `REPEATABLE READ` transaction at the service boundary.
- Verify concurrency behavior with an overlapping writer, not just a test against unchanged rows.
