# Partitioning, Replication and Sharding

On an ordinary morning, the Java order service lists an account’s orders in 40 milliseconds. At month-end, the same request takes two seconds. Support staff refresh the page, adding work just as checkout starts to slow down.

The team first tackles retention. Instead of deleting expired orders one row at a time, it stores each month separately under the same table name. Removing an expired month no longer requires millions of individual deletes.

Next, the team moves reports off the server that accepts writes. Reports can show a slightly older view of the orders; a customer checking whether checkout succeeded expects to see the order they just placed.

Later, even with reports elsewhere, checkout writes no longer fit on one server. The team assigns different accounts to different writable databases. Now the Java service has to know which database owns an account before it starts work.

**Partitioning divides a table into pieces inside one database, replication copies changes to another server, and sharding gives different databases ownership of different subsets of data.**

## Three Boundaries, Three Decisions

Start with the operation that misses its target. Removing expired data, keeping reports from slowing checkout, and accepting more writes are different problems. Measure the operation before changing where its data lives.

```mermaid
flowchart TD
    A["Operation misses its target"] --> B["Old months are expensive to remove"]
    A --> C["Reports compete with checkout"]
    A --> D["Writes exceed one server"]
    B --> E["Partition by month"]
    C --> F["Replicate for reporting"]
    D --> G["Shard by account"]
```

1. **Operation misses its target**: isolate the work that is slow. A two-second report does not prove the database is out of write capacity.
2. **Old months are expensive to remove** leads to **Partition by month**. Store months separately so retention can remove a whole month without deleting its rows individually.
3. **Reports compete with checkout** leads to **Replicate for reporting**. Give reports another server to read from if they can tolerate older data.
4. **Writes exceed one server** leads to **Shard by account**. Give different writable databases different accounts so they can process writes independently.

A PostgreSQL *partitioned table* has a parent that defines how rows are divided and child tables called *partitions* that store them. The *partition key* determines which child holds a row. For `orders`, the key is `created_at`. A query for April can skip May. A lifetime query by `account_id` alone cannot rule out either month.

A *primary* accepts writes. A *physical standby* keeps a copy by replaying the primary’s write-ahead log, or *WAL*, which records changes for crash recovery. A standby configured to accept reads can serve reports, but it does not take over any of the primary’s checkout writes while it remains a standby. The primary still executes those writes, and both servers do work to keep the copy current.

A *shard* owns a subset of the data rather than copying it all. The *shard key* determines that owner. Using `account_id` keeps one account’s orders together, so checkout can use one local transaction: a unit of work that commits or rolls back together. An all-account report now needs a way to combine data from several owners.

The designs can coexist. Each shard can have monthly partitions and its own standby. They are not a rollout checklist: an index may fix a slow lookup, and moving one report to a quieter hour may solve the contention without adding a server.

**Key points**
- Partition when work can name or remove whole slices of a table.
- Replicate when reads can move to another server and tolerate its freshness limits.
- Shard when independent write ownership is worth the cost of crossing database boundaries.

## Put the Boundaries in Code

The account ID tells Java where to connect. The order timestamp tells that PostgreSQL server which local children can contain a matching row. Neither key substitutes for the other.

```mermaid
flowchart LR
    A["Order request"] --> B["Account router"]
    B -->|Remainder 0| C["Shard zero"]
    B -->|Remainder 1| D["Shard one"]
    C --> E["Shard zero monthly partitions"]
    D --> F["Shard one monthly partitions"]
```

1. **Order request** supplies the account ID and, for a date-scoped read, the time window.
2. **Account router** divides the account ID by two and chooses an owner by the remainder.
3. **Remainder 0** selects **Shard zero**; **Remainder 1** selects **Shard one**. Each is a separate writable database.
4. **Shard zero** uses **Shard zero monthly partitions**, and **Shard one** uses **Shard one monthly partitions**. The two sets have the same schema, not shared storage.

Run this schema migration on both shards. `timestamptz` represents an instant. The explicit UTC offsets make the bounds independent of the session time zone. Each range includes its start and excludes its end, so exactly midnight UTC on May 1 belongs to May.

```sql
CREATE TABLE orders (
    account_id  bigint      NOT NULL,
    created_at  timestamptz NOT NULL,
    order_id    uuid        NOT NULL,
    total_cents bigint      NOT NULL CHECK (total_cents >= 0),
    PRIMARY KEY (account_id, created_at, order_id)
) PARTITION BY RANGE (created_at);

CREATE TABLE orders_2027_04 PARTITION OF orders
    FOR VALUES FROM ('2027-04-01 00:00:00+00')
                 TO ('2027-05-01 00:00:00+00');

CREATE TABLE orders_2027_05 PARTITION OF orders
    FOR VALUES FROM ('2027-05-01 00:00:00+00')
                 TO ('2027-06-01 00:00:00+00');
```

PostgreSQL requires a primary key on this parent to include `created_at`, the partition key. The child indexes can enforce the resulting constraint because two rows with the same full key must land in the same child. The constraint says nothing about the uniqueness of `order_id` alone.

*Partition pruning* means excluding children whose bounds cannot match a query. Compare these two ways of asking for April in UTC. The first converts the timestamp to UTC before truncating it, preserving the intended month but hiding the raw bounds. The second gives PostgreSQL those bounds directly.

```sql
-- Wrong for pruning: the expression hides the raw partition bounds.
EXPLAIN (COSTS OFF)
SELECT order_id, created_at, total_cents
FROM orders
WHERE account_id = 42
  AND date_trunc('month', created_at AT TIME ZONE 'UTC')
      = TIMESTAMP '2027-04-01 00:00:00';

-- Right: compare the partition key directly to the UTC bounds.
EXPLAIN (COSTS OFF)
SELECT order_id, created_at, total_cents
FROM orders
WHERE account_id = 42
  AND created_at >= TIMESTAMPTZ '2027-04-01 00:00:00+00'
  AND created_at <  TIMESTAMPTZ '2027-05-01 00:00:00+00';
```

### Route Before the Transaction

A JDBC `DataSource` supplies connections. A *connection pool* keeps physical connections open so requests can reuse them. In this example, Spring’s `AbstractRoutingDataSource` presents one data source to the transaction manager and SQL client, but delegates each new connection request to the selected shard pool.

The route lives in a `ThreadLocal`, a value stored separately for each Java thread. The facade sets it for one synchronous call and clears it in `finally` because the worker thread can handle another request later. The facade rejects an existing Spring transaction rather than pretending it can change that transaction’s owner.

```java
package com.example.orders;

import java.util.function.Supplier;
import org.springframework.jdbc.datasource.lookup.AbstractRoutingDataSource;
import org.springframework.transaction.support.TransactionSynchronizationManager;

public final class AccountRoutingDataSource extends AbstractRoutingDataSource {
    private static final ThreadLocal<Integer> ROUTE = new ThreadLocal<>();

    public static <Result> Result onAccount(long accountId, Supplier<Result> work) {
        if (ROUTE.get() != null
                || TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Choose one account route before the transaction");
        }
        ROUTE.set(Math.floorMod(accountId, 2));
        try {
            return work.get();
        } finally {
            ROUTE.remove();
        }
    }

    @Override
    protected Object determineCurrentLookupKey() {
        Integer key = ROUTE.get();
        if (key == null) {
            throw new IllegalStateException("No account route selected");
        }
        return key;
    }
}
```

Wire the router to two existing primary pools named `shardZeroPool` and `shardOnePool`. `javax.sql.DataSource` is a Java SE API. Both `JdbcTemplate`, which executes SQL, and `JdbcTransactionManager`, which manages local JDBC transactions, receive the **same router object**. The configuration installs no default target: a request with no valid route must fail instead of reading the wrong database.

```java
package com.example.orders;

import java.util.Map;
import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.JdbcTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;

@Configuration(proxyBeanMethods = false)
@EnableTransactionManagement
public class OrderRoutingConfiguration {
    @Bean
    AccountRoutingDataSource orderDataSource(
            @Qualifier("shardZeroPool") DataSource shardZero,
            @Qualifier("shardOnePool") DataSource shardOne) {
        var router = new AccountRoutingDataSource();
        router.setTargetDataSources(Map.<Object, Object>of(0, shardZero, 1, shardOne));
        router.setLenientFallback(false);
        return router;
    }

    @Bean
    JdbcTransactionManager orderTransactionManager(AccountRoutingDataSource router) {
        return new JdbcTransactionManager(router);
    }

    @Bean
    JdbcTemplate orderJdbcTemplate(AccountRoutingDataSource router) {
        return new JdbcTemplate(router);
    }
}
```

Spring applies `@Transactional` through a *proxy*, an object that intercepts calls before forwarding them to the annotated method. Register the two classes below as beans through component scanning. Call the transaction bean from the facade, not another method on the same instance: a self-call does not pass through the proxy.

```java
package com.example.orders;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderTransactions {
    private final JdbcTemplate jdbc;

    public OrderTransactions(@Qualifier("orderJdbcTemplate") JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(transactionManager = "orderTransactionManager", readOnly = true)
    public List<OrderSummary> recent(
            long accountId, OffsetDateTime from, OffsetDateTime until) {
        return jdbc.query("""
                SELECT order_id, created_at, total_cents
                FROM orders
                WHERE account_id = ? AND created_at >= ? AND created_at < ?
                ORDER BY created_at DESC, order_id DESC
                LIMIT 100
                """,
                (row, rowNumber) -> new OrderSummary(
                        row.getObject("order_id", UUID.class),
                        row.getObject("created_at", OffsetDateTime.class),
                        row.getLong("total_cents")),
                accountId, from, until);
    }

    public record OrderSummary(UUID orderId, OffsetDateTime createdAt, long totalCents) {}
}
```

```java
package com.example.orders;

import java.time.OffsetDateTime;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderQueries {
    private final OrderTransactions transactions;

    public OrderQueries(OrderTransactions transactions) {
        this.transactions = transactions;
    }

    public List<OrderTransactions.OrderSummary> recent(
            long accountId, OffsetDateTime from, OffsetDateTime until) {
        // Right: the route exists before the proxy starts the transaction.
        return AccountRoutingDataSource.onAccount(
                accountId, () -> transactions.recent(accountId, from, until));
    }

    @Transactional(transactionManager = "orderTransactionManager", readOnly = true)
    public List<OrderTransactions.OrderSummary> recentWrong(
            long accountId, OffsetDateTime from, OffsetDateTime until) {
        // Wrong: a call through the proxy tries to acquire the connection first.
        return AccountRoutingDataSource.onAccount(
                accountId, () -> transactions.recent(accountId, from, until));
    }
}
```

From an unrouted caller, `recentWrong` fails before entering its body. A default pool could hide that mistake by letting the proxy open a connection to the wrong shard. `readOnly = true` does not pick a standby: this router selects only by account, and both configured pools target primaries.

**Key points**
- Route by account before invoking the transaction proxy; filter by raw timestamp bounds in SQL.
- Give the transaction manager and SQL client the same routing data source.
- Fail on a missing route rather than silently sending a request to a default shard.

## Under the Hood

Follow account `42` into `recent`. Startup builds the routing table; the request supplies the key; transaction startup borrows the connection. PostgreSQL does not see the SQL until those steps are complete.

```mermaid
sequenceDiagram
    participant F as Facade
    participant I as Transaction interceptor
    participant T as Tx manager
    participant R as Router
    participant C as Shard zero pool
    participant O as OrderTransactions
    participant S as SQL client
    participant P as Primary
    F->>F: Set route zero
    F->>I: Invoke recent through proxy
    I->>T: Start transaction
    T->>R: Get connection
    R->>R: Look up route zero
    R->>C: Borrow connection
    C-->>R: Return pooled connection
    R-->>T: Return connection
    T->>T: Prepare and bind connection to thread
    T-->>I: Return transaction status
    I->>O: Invoke recent method body
    O->>S: Execute query
    S->>S: Retrieve bound connection via DataSourceUtils
    S->>P: Query on bound connection
    P-->>S: Return matching rows
    S-->>O: Return mapped order summaries
    O-->>I: Return method result
    I->>T: Commit transaction
    T->>P: Commit via JDBC connection
    P-->>T: Acknowledge commit
    T->>T: Unbind and reset connection
    T->>C: Release connection to pool
    T-->>I: Return from commit
    I-->>F: Return method result
    F->>F: Clear route
```

1. **Facade** calculates route zero for account `42` and sets it on the caller’s thread. It then crosses the proxy, which asks **Tx manager** to start a transaction.
2. **Tx manager** asks **Router** for a connection. **Router** looks up route zero and borrows through the pool for **Primary**. This may reuse a connection rather than open a new network session.
3. **Router** returns that connection to **Tx manager**, which binds it to the thread before the first line of `OrderTransactions.recent` runs.
4. The proxy lets the method run. Its **SQL client** retrieves the bound connection and sends the query to **Primary**. A second statement in the same transaction uses the same connection.
5. **Primary** returns matching rows to **SQL client**, which maps them to order summaries. On success, **Tx manager** commits, unbinds the connection, and releases it to the pool.
6. Control returns through the proxy to **Facade**, whose `finally` block clears the route. On failure, transaction cleanup still runs and the facade still clears the thread-local value.

### What Spring Binds

During bean initialization, `AbstractRoutingDataSource` resolves its configured targets into a map of lookup keys to `DataSource` instances. It does not assign an account to the current thread or borrow a connection just to build this map. Separately, Spring enables transaction interception for the annotated method.

On a call that starts a new transaction, `TransactionInterceptor` invokes the transaction manager before proceeding into the method. `JdbcTransactionManager` inherits `DataSourceTransactionManager.doBegin`, which calls the router’s `getConnection()`. The router’s `determineTargetDataSource()` calls `determineCurrentLookupKey()` and uses the key to select the pool. The transaction manager prepares the connection for the transaction and binds a `ConnectionHolder` through `TransactionSynchronizationManager`, using the routing data source as the resource key.

When `JdbcTemplate` needs a connection, it calls `DataSourceUtils.getConnection`. That helper finds the holder under the same data-source key and returns the connection already in it. It does **not** ask the router to choose again. Even if code bypassed the facade’s guard and changed the thread-local value at this point, the holder would still contain the connection to shard zero. A method that joins an existing transaction also inherits its connection. Opening a second connection directly is not a way to move the transaction; it puts the new work outside this connection’s commit.

The binding described here assumes a direct router-to-pool setup, as shown. A lazy connection proxy can defer the physical borrow, but it cannot move an acquired connection. Set the route before entering transactional work rather than depending on when a proxy happens to borrow. Neither the route nor the transaction binding automatically follows work you submit to another thread.

### What PostgreSQL Does Next

A PostgreSQL server process called a *backend* handles the connection. The schema migration stored each child’s bounds. At query planning time the planner can exclude partitions if it knows the parameter values; if it does not, eligible plans can prune at execution. For the April range, May cannot match. PostgreSQL still chooses how to read April: pruning removes tables from consideration, not rows from an eligible table. For an insert, the executor compares the timestamp to the bounds and directs the row to one child. With no matching child in this schema, the insert fails.

For a write, normal local durability means the primary flushes WAL through the commit record before acknowledging commit; it need not flush every modified table page at that moment. With *asynchronous replication*, the primary does not wait for the standby. A WAL sender streams records, the standby’s WAL receiver receives them, and the standby’s recovery process replays them. A new standby read can see the order after replay reaches its commit and the read takes a new enough *snapshot*, the view of committed rows used by the query or transaction.

A *log sequence number* (LSN) is a position in WAL. Sent, flushed, and replayed positions answer different questions: what the primary sent, what the standby persisted, and what it applied. *Synchronous replication* can make commit wait for acknowledgment from configured standbys. Waiting for remote flush protects durability on the acknowledging standby; `synchronous_commit = remote_apply` also waits for replay there. Neither setting promises freshness on a different standby, and making commits wait adds latency and can stall writes if the required acknowledgments stop arriving.

### See It Yourself

Call `recent` for account `42`. Set breakpoints in `DataSourceTransactionManager.doBegin`, `AccountRoutingDataSource.determineCurrentLookupKey`, and `DataSourceUtils.doGetConnection`. Watch the route resolve during transaction startup and the SQL client find the bound holder afterward. Call `recentWrong` from an unrouted caller and put a breakpoint on its first line: connection acquisition fails before that line executes.

Run the two `EXPLAIN` statements on either shard with pruning enabled. Compare child names, not timings on empty tables. On a primary with a streaming standby, sample the following query under load. The replay backlog is measured in WAL bytes, not seconds; a gap between flush and replay can leave reads stale even when the WAL has reached durable storage.

```sql
SELECT application_name, state, sent_lsn, flush_lsn, replay_lsn,
       pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_backlog_bytes
FROM pg_stat_replication;
```

**Key points**
- For a new local JDBC transaction in this setup, Spring borrows and binds the connection before the annotated method body runs.
- `JdbcTemplate` reuses the bound connection; changing the lookup key cannot move that transaction.
- PostgreSQL prunes local children, and a standby can expose committed changes only after replay.

## When Load Turns Into Failure

Before a month starts, create and verify its child on every shard. Detaching an expired child removes it from parent queries but leaves a standalone table; dropping it is a separate, destructive step. Detach can wait on active work, so bound the lock wait and retry maintenance later rather than letting it queue indefinitely.

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
-- Run only after April is outside the retention window.
ALTER TABLE orders DETACH PARTITION orders_2027_04;
COMMIT;
```

Send checkout confirmation to the account owner’s primary **after** the write commits, using a fresh read. The primary removes replica lag from the path; it does not refresh a snapshot the reader already holds. For reports, define how stale is acceptable and what to do if replay falls behind. Deferring a report may be safer than sending every delayed report to a primary already saturated with checkout traffic.

### Fail Over One Shard, Not the Whole Fleet

*Failover* replaces an unavailable primary with a standby. *Fencing* prevents the former primary from accepting writes even if it was merely isolated and later reconnects. Without fencing, two servers can accept different orders under the same shard identity.

```mermaid
flowchart LR
    A["Primary stops responding"] --> B["Fence old primary"]
    B --> C["Choose and promote standby"]
    C -->|Verify required partitions| D["Switch shard write endpoint"]
    D --> E["Replace stale connections"]
    E --> F["Reconcile uncertain writes"]
```

1. **Primary stops responding** triggers the failover procedure. A timeout establishes that the application cannot reach it, not that the old server cannot write.
2. **Fence old primary** uses an independent control to stop it or reliably isolate it from all writers. Do not proceed automatically if you cannot establish exclusive write authority.
3. **Choose and promote standby** selects a healthy candidate on the correct WAL history, accounting for durable WAL and replay progress. Promotion ends recovery and makes that standby writable.
4. **Switch shard write endpoint** directs new connections for the same logical shard to the promoted server. Account ownership does not change. Before switching, verify that the required monthly partitions exist: the promoted server may not have received recent partition DDL.
5. **Replace stale connections** drains or replaces the old pool connections. Changing an endpoint does not retarget an established socket or rescue an in-flight transaction.
6. **Reconcile uncertain writes** compares durable operation records with the promoted database before deciding what to retry or report as lost.

Use one failover authority to coordinate the sequence. After fencing and selecting the candidate, an operator with permission can run the following on that candidate. Require `pg_promote` to report success and verify that the candidate is no longer in recovery before publishing the write endpoint. The SQL does not fence the old primary or update application routing.

```sql
-- Run on the selected standby only after the old primary is fenced.
SELECT pg_promote(wait => true, wait_seconds => 60);
SELECT pg_is_in_recovery();
```

A stable writer endpoint can hide the server address change from the account router, but pools must stop serving old connections and establish new ones. If the app instead changes its pool mapping, replace the affected pool and publish the new mapping together; changing the original configuration map does not refresh the router’s resolved targets. Keep the old primary fenced until it is rebuilt or rewound and attached as a standby on the new WAL history.

To assess data loss, distinguish **the database committed**, **the caller received success**, and **the promoted server recovered the commit**. With asynchronous replication these can differ: the old primary can acknowledge an order before any standby has its commit. A synchronous remote-flush acknowledgment covers the standby that acknowledged it, not an arbitrary candidate. If you have reliable commit WAL positions and recovery evidence on the same WAL history, compare them; a sampled replay gap alone does not tell you which orders were acknowledged and lost. Reconcile request IDs from independently retained success records against the promoted database. A known success missing there is evidence of loss; a timed-out request with no success record has an unknown outcome until checked. If the old primary and independent evidence are both unavailable, report the uncertainty rather than claiming zero loss.

### Keep Ownership Stable Under Load

Changing the divisor from two to four sends account `42` to shard two without moving a single row. To move accounts independently, use a directory that maps account IDs to their current shards. Copy the account, keep the copy current while the source accepts writes, briefly stop those writes, apply the final changes, then switch ownership. Reject stale routes at the old owner before resuming. A directory update by itself does not perform any of these steps.

Measure the busiest account as well as the busiest shard. Moving a heavy account to a quieter shard helps if its neighbors were the problem. If that account alone exceeds one server’s capacity, splitting it further may help, but a single local transaction can no longer update all its data.

**Key points**
- Provision future partitions and bound retention lock waits.
- Fence before promoting, switch the writer endpoint, and replace stale pool connections.
- Establish what survived using commit or operation evidence; replica lag alone is not a loss report.
- Move data and revoke old write ownership before changing an account route.

## What Partitioning, Replication and Sharding Are NOT

```mermaid
flowchart LR
    A["Three assumptions to test"] --> B["Pruning replaces indexes"]
    A --> C["A standby replaces backups"]
    A --> D["Separate shard transactions commit atomically"]
```

1. **Three assumptions to test** are guarantees the order service might mistakenly expect from the new design.
2. **Pruning replaces indexes** fails inside April: skipping May does not make April cheap to search.
3. **A standby replaces backups** fails when someone commits a mistaken delete: the standby replays it too.
4. **Separate shard transactions commit atomically** is false: one can commit while the other rolls back. A timeout on the second shard leaves its outcome unknown.

### Partitioning Is Not an Index

An index is a structure that helps the database find rows without scanning an entire table. For an April read, pruning can exclude May, then the April index can narrow the search to the account and time range. A lifetime lookup without dates may use an index in each child and still do work across all months.

### Replication Is Not a Backup

A backup is a recoverable copy independent of the live database. A standby helps when a server stops working; it normally copies a valid but harmful change, too. Keep backups and archived WAL that support restoring to a point before an accidental change. Prove that by restoring to an isolated database, not just by checking that the backup job ran.

### Sharding Is Not a Distributed Transaction

A *distributed transaction* coordinates a commit across multiple systems. This router does not do that. Suppose a transfer debits account `42` on shard zero and credits account `43` on shard one. Shard zero commits, then the credit call times out. Shard one might have rolled back or committed without delivering its reply. Neither catching the exception nor rerunning the entire transfer safely resolves that ambiguity.

If readers must see both changes or neither, commit both in one local transaction and read them from one consistent snapshot. Across shards, design for both a coordinated commit decision and consistent cross-shard visibility. If the business allows a pending transfer, persist its operation ID and progress on the source, and commit the debit and pending credit instruction together there. A worker retries delivery of the credit instruction with the **same** operation ID. Give that destination step an *idempotency key*: a stable identifier by which the destination recognizes a repeat of the same operation.

This abbreviated schema shows the destination boundary. The caller binds `$1` to the persisted transfer ID, `$2` to account `43`, and `$3` to the credit amount. The credit is an append-only record here. Run the prepared statement in a local transaction and acknowledge it only after commit.

```sql
CREATE TABLE transfer_credits (
    transfer_id  uuid   PRIMARY KEY,
    account_id   bigint NOT NULL,
    amount_cents bigint NOT NULL CHECK (amount_cents > 0)
);

-- Wrong: a fresh ID on every attempt makes a duplicate credit look new.
-- Right: bind the original transfer ID on every delivery.
INSERT INTO transfer_credits (transfer_id, account_id, amount_cents)
VALUES ($1, $2, $3)
ON CONFLICT (transfer_id) DO NOTHING
RETURNING transfer_id;
```

If it inserts a row, this attempt recorded the credit. If it inserts nothing, read the existing row and verify that the account and amount match before treating it as success. A reused ID with different input is a conflict, not proof of success. If the credit also updates a balance, make that update conditional on winning the insert and commit both changes together. Do not record the key in a separate transaction from the effect it protects.

After an ambiguous timeout, retry the same destination step, not the debit. Once the destination confirms the recorded credit, mark the source complete. If that acknowledgment is lost, a later retry finds the existing credit and can finish the source update. Retain the deduplication record for as long as a retry can arrive. If failover discarded acknowledged commits, reconcile the transfer records across both shards before declaring the workflow complete; deduplication on a surviving shard cannot restore history lost on another.

**Key points**
- Pruning skips tables; indexes help find rows inside them.
- Standbys copy mistakes as well as successful changes; test restoration independently.
- For an ambiguous retry, reuse the same operation ID and commit the deduplication record with the effect.

## Putting It All Together

The account route handles checkout, but what if support receives only an `order_id`? Identity and location are separate decisions. A random UUID is straightforward to generate independently on every shard and collisions are unlikely, but neither the UUID type nor the partitioned primary key enforces global uniqueness. A random UUID also carries no account route in this design.

For strict uniqueness and ID-only lookup, use an authoritative *order directory*: a mapping from `order_id` to `account_id` and the exact `created_at`. Allocate the ID by inserting into that directory under a unique constraint; generate another candidate if the reservation collides. All order writers must use the allocator and honor the reservation. Resolve the account’s **current** owner at lookup time rather than storing a physical server address in the order ID.

```mermaid
flowchart LR
    A["Order ID only"] --> B["Order directory"]
    B -->|Ready mapping| C["Account owner lookup"]
    B -->|Pending mapping| D["Retry or reconcile"]
    C --> E["Owner primary"]
    E --> F["Owner monthly partition"]
```

1. **Order ID only** starts with the ID supplied by support; it does not contain an account ID the router can use.
2. **Order directory** returns a **Ready mapping** with the account and timestamp if creation is confirmed. A **Pending mapping** means creation is not yet confirmed, so **Retry or reconcile** handles it rather than reporting permanent absence.
3. **Account owner lookup** uses the account to select **Owner primary**. The order directory does not need to change when an account moves, provided the account-owner mapping changes correctly.
4. **Owner primary** uses the account, timestamp, and order ID to query **Owner monthly partition**. The timestamp enables pruning and the full key identifies the row.

A separate directory adds a write dependency and a failure boundary. Reserve an ID as pending, write the order on its owner using the reserved account and timestamp, then mark the mapping ready. If a response is lost, a reconciler uses the reserved full key to check the owner and finish or repair the pending entry. Do not allocate a fresh ID just because the write timed out. If centralized enforcement is unnecessary, another design allocates nonoverlapping ID namespaces to stable logical owners and encodes a routable key in each ID. That avoids a directory lookup only if the encoded key still resolves to the current owner after a move.

For an all-account report, query a bounded number of shards and merge results with an explicit partial-result policy, or feed a separate reporting database with an explicit freshness policy. Customer-facing ID lookups should not have to wait for every shard just because the API omitted the account ID.

Before rollout, insert at the exact month boundary and inspect the child. Test confirmation with standby replay paused in a nonproduction environment. Rehearse promotion with pool connections still open, then check that the old primary rejects writes. Finally, drop the response after a destination credit commits and retry with the same transfer ID. The expected result is one credit, not merely a successful second call.

**Key points**
- Resolve identity and ownership before opening a transaction; let PostgreSQL prune after routing.
- UUID generation, enforced uniqueness, and ID-only routing are separate guarantees.
- Test what callers see after replay lag, promotion, and a lost commit response.
