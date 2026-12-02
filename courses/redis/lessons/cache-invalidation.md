# Cache Invalidation

At 10:00, your catalog API reads the price of product `42` from PostgreSQL: $19.99. It saves a copy in Redis so the next request can skip the database. That works until someone edits the price.

At 10:01, an administrator changes the price to $24.99. PostgreSQL commits the change, but the next customer still sees $19.99. The write succeeded. The read followed a different path and found a copy that no longer matched the database.

You add a Redis delete to the write path. In a quiet test, it works: the next read finds nothing in Redis and loads $24.99. Under traffic, a request that already read $19.99 from PostgreSQL can finish late and put that old price back after the delete.

Now you have two questions, not one: when should you remove the old copy, and what stops an earlier read from restoring it? The first is about the order of operations. The second is about what Redis remembers after the copy is gone.

**Cache invalidation is the process of making a cached copy ineligible for future reads when the authoritative data changes.**

## Decide What a Read May Return

PostgreSQL is the *source of truth*: it is where the application commits the price that other systems must honor. Redis holds a *derived copy*: an entry the application can discard and rebuild from PostgreSQL. In this lesson, a read checks Redis first and loads from PostgreSQL on a *cache miss*, meaning Redis has no usable copy. That pattern is called *cache-aside*.

Start by deciding how much *staleness* the feature allows. Staleness means returning a version older than one already committed. A catalog page might tolerate it briefly. Checkout should verify the price against PostgreSQL before charging; a price read from Redis is not a promise about what the customer will pay.

Give every cached price a *time to live*, or TTL: the period after which Redis stops serving that entry. A TTL limits how long a particular copy can be served after it was written to Redis. It does not measure time since the database changed. If a delayed reader writes a stale copy at 10:02 with a 60-second TTL, that copy can be served until 10:03 even if the price changed at 10:01.

```mermaid
flowchart TD
    Read["Read product 42"] --> Cached{"Usable price in Redis?"}
    Cached -->|"Yes"| Return["Return catalog price"]
    Cached -->|"No"| Load["Load price from PostgreSQL"]
    Load --> Fill["Cache price with a TTL"]
    Fill --> Return
    Checkout["Confirm checkout"] --> Verify["Verify price in PostgreSQL"]
```
1. **Read product 42** checks **Usable price in Redis?** so a catalog read can avoid a database round trip.
2. On **Yes**, the application goes straight to **Return catalog price**. The cached price may be older than the committed price.
3. On **No**, **Load price from PostgreSQL** obtains a fresh database result. **Cache price with a TTL** makes it available to later reads, then **Return catalog price** returns the result to this caller.
4. **Confirm checkout** takes a separate path to **Verify price in PostgreSQL**. The cache is not used to decide what to charge.

Choose an invalidation key that matches what you read. Here, `catalog:price:42` represents one price. Deleting it does not change a cached search page containing prices for products `42`, `81`, and `93`. Either cache the list of product IDs and fetch prices separately, or give the search projection its own invalidation policy. A *projection* is data reshaped for a particular read, such as a search card.

For the first implementation, use one Redis key per price and remove it after a successful database commit. It is easy to reason about, but it still has two failure windows. Keep those windows in mind before you decide whether the extra machinery later in the lesson is worth it.

**Key points**
- Decide which reads may be stale before designing invalidation.
- A TTL is measured from the Redis write, not the PostgreSQL commit.
- Invalidating one key does not invalidate other copies of the same data.

## Delete After the Database Commits

A *transaction* groups database work so it commits or rolls back as a unit. Deleting a Redis key inside a PostgreSQL transaction does not make the Redis operation part of that transaction. The two systems can expose their changes at different times.

Use an existing Spring Boot application with `spring-boot-starter-jdbc`, `spring-boot-starter-data-redis`, and the PostgreSQL JDBC driver. The example stores prices in cents to avoid floating-point arithmetic. Save the schema as `schema.sql` on the application classpath if you use Boot’s SQL initialization for a local exercise. Boot runs it only for embedded databases by default, so also set `spring.sql.init.mode=always` and run it against a fresh database, because the script is not idempotent. Use a migration in a deployed application.

```sql
CREATE TABLE catalog_price (
    product_id bigint PRIMARY KEY,
    cents integer NOT NULL CHECK (cents >= 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);

INSERT INTO catalog_price (product_id, cents) VALUES (42, 1999);
```

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/catalog
    username: catalog
    password: ${CATALOG_DB_PASSWORD}
  data:
    redis:
      host: localhost
      port: 6379
```

A *revision* is a number that increases each time this product’s price changes. The initial example only caches the price, but the later version uses the revision to tell an old fill from a current one. Use this repository for both versions. Each method expects the row to exist; a missing product should be handled separately from a cache miss.

```java
package com.example.catalog;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class PriceRepository {
    public record Price(int cents, long revision) {}

    private final JdbcTemplate jdbc;

    public PriceRepository(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Price load(long productId) {
        return jdbc.queryForObject("""
                SELECT cents, revision
                FROM catalog_price
                WHERE product_id = ?
                """, (row, rowNumber) ->
                new Price(row.getInt("cents"), row.getLong("revision")),
                productId);
    }

    public long change(long productId, int cents) {
        return jdbc.queryForObject("""
                UPDATE catalog_price
                SET cents = ?, revision = revision + 1
                WHERE product_id = ?
                RETURNING revision
                """, Long.class, cents, productId);
    }
}
```

The wrong version deletes before the database transaction commits. This class is shown without `@Service` so component scanning does not register it. If you register it as a bean and invoke `change` through Spring’s transaction proxy, the flaw is on the `delete` line. A *proxy* is the Spring-managed object that intercepts the call to start or join a transaction.

```java
package com.example.catalog;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.transaction.annotation.Transactional;

public class PrematurePriceWriter {
    private final PriceRepository prices;
    private final StringRedisTemplate redis;

    public PrematurePriceWriter(PriceRepository prices, StringRedisTemplate redis) {
        this.prices = prices;
        this.redis = redis;
    }

    @Transactional
    public void change(long productId, int cents) {
        prices.change(productId, cents);
        redis.delete("catalog:price:" + productId); // PostgreSQL has not committed.
    }
}
```

```mermaid
sequenceDiagram
    participant W as Writer
    participant P as Postgres
    participant R as Redis
    participant Q as Reader
    W->>P: Update to 2499
    W->>R: Delete cached price
    Q->>R: Read cached price
    R-->>Q: Miss
    Q->>P: Select committed price
    P-->>Q: Return 1999
    Q->>R: Cache 1999
    W->>P: Commit 2499
```
1. **Writer** updates the price to `2499` in **Postgres** but has not committed. Another transaction cannot read that uncommitted value.
2. **Writer** deletes the cached price in **Redis** immediately. The delete is visible independently of the database transaction.
3. **Reader** asks **Redis** for the price and gets a miss because the key has been deleted.
4. **Reader** selects the price in **Postgres**, which returns the previous committed value, `1999`, for this ordinary read.
5. **Reader** caches `1999` in **Redis**. Nothing in the cache operation tells it that a price update is in progress.
6. **Writer** commits `2499` in **Postgres**. There is no second delete, so the wrong copy is now back in the cache.

Move the delete to a *transaction synchronization*, a callback Spring invokes at a defined point in the transaction lifecycle. The `afterCommit` callback runs only after a successful commit. In this example, the public write method must be called through the Spring bean, not through `this.change(...)` from another method on the same instance.

```java
package com.example.catalog;

import java.time.Duration;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@Service
public class AfterCommitPrices {
    private static final Duration TTL = Duration.ofSeconds(60);

    private final PriceRepository prices;
    private final StringRedisTemplate redis;

    public AfterCommitPrices(PriceRepository prices, StringRedisTemplate redis) {
        this.prices = prices;
        this.redis = redis;
    }

    public int read(long productId) {
        String key = "catalog:price:" + productId;
        String cached = redis.opsForValue().get(key);
        if (cached != null) {
            return Integer.parseInt(cached);
        }

        int cents = prices.load(productId).cents();
        redis.opsForValue().set(key, Integer.toString(cents), TTL);
        return cents;
    }

    @Transactional
    public void change(long productId, int cents) {
        prices.change(productId, cents);
        String key = "catalog:price:" + productId;
        TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        redis.delete(key); // Delete only after PostgreSQL commits.
                    }
                });
    }
}
```

This closes the window in the diagram, but it does not make the write and delete atomic. If Redis is unreachable during `afterCommit`, the database still commits. The Redis exception can reach the caller even though the price changed. An API that responds “price update failed” in this case invites the caller to retry a write that already happened.

There is also a separate race with a successful delete: a reader misses, reads `1999`, then pauses. The writer commits `2499` and deletes the key. The reader resumes and fills the cache with `1999`. The delete did its job; it just could not delete a value that had not been written yet.

**Key points**
- Commit first and delete second; a Redis delete cannot roll back with PostgreSQL.
- Call the write method through its Spring bean so transaction advice runs.
- An after-commit callback can fail after the database has already committed.
- A successful delete does not prevent a delayed reader from filling the cache.

## Under the Hood

In a Boot application using proxy-based JDBC transaction management, Spring registers the transaction interceptor as a separate infrastructure bean. The auto-proxy creator wraps the service bean so its transactional calls use that interceptor. `JdbcTemplate` and `StringRedisTemplate` are configured as reusable objects. The price, the key, and the callback that captures that key are per invocation. Startup does not compute which keys future writes will invalidate.

At run time, a call to `AfterCommitPrices.change` enters `TransactionInterceptor`. For this example, assume a servlet request thread calls the service and there is no transaction already in progress. `JdbcTransactionManager`, which extends `DataSourceTransactionManager`, manages the JDBC transaction. Spring binds the JDBC connection to that thread so `JdbcTemplate` uses it for the update rather than getting an unrelated connection.

```mermaid
sequenceDiagram
    participant C as Caller
    participant I as Tx advice
    participant T as JDBC transaction manager
    participant S as Price service
    participant P as Postgres
    participant A as afterCommit callback
    participant R as Redis
    C->>I: Call change
    I->>T: Start transaction
    T-->>I: JDBC connection bound to caller thread
    I->>S: Invoke change
    S->>P: Update price and revision
    P-->>S: Return revision
    S-->>I: Return with callback registered
    I->>T: Commit transaction
    T->>P: Commit via JDBC
    P-->>T: Confirm commit
    T->>A: Invoke afterCommit
    A->>R: Send DEL via StringRedisTemplate
    R-->>A: Reply to DEL
    A-->>T: Return
    T-->>I: Return after transaction cleanup
    I-->>C: Return success
```
1. **Caller** calls `change` on the proxy, entering **Tx advice** before the application method runs.
2. **Tx advice** delegates to the **JDBC transaction manager**, which configures and binds the JDBC connection to the caller’s thread. This does not imply a separate `BEGIN` network exchange at that exact line.
3. **Tx advice** invokes **Price service**, which updates both price and revision in **Postgres** using the bound connection.
4. **Price service** registers a Spring synchronization and returns to **Tx advice**.
5. **Tx advice** asks the **JDBC transaction manager** to commit. The JDBC commit returns successfully before the manager invokes `afterCommit`.
6. The **afterCommit callback** sends `DEL` through `StringRedisTemplate` and waits for **Redis** to reply. **Redis** removes the key if it exists.
7. The **JDBC transaction manager** completes transaction processing and cleanup; **Tx advice** then returns success to **Caller**.

`TransactionSynchronizationManager` holds the registered synchronizations for the current thread. The callback is not a background job. `AbstractPlatformTransactionManager` drives the commit sequence and invokes the after-commit callbacks after the database commit. If the service joins a transaction started by an outer method, that outer transaction controls when the callback runs.

`StringRedisTemplate` uses string serialization for the key. With Boot’s usual Lettuce client, the application thread calls a synchronous Redis operation while the client handles socket I/O on its event loop. From the application’s point of view, `delete` still waits for a result. A successful `DEL` reports whether a key was removed; it says nothing about which database revision another request is holding.

Redis executes the command against its keyspace, the set of keys in the selected logical database. It does not query PostgreSQL or inspect Java call stacks. On a cache hit, `GET` returns the value associated with the key. On a miss, the price service queries PostgreSQL and then sends a separate Redis command to store the result with a TTL. The gap between the database read and that Redis write is where an old result can overtake invalidation.

### See It Yourself

On a disposable local Redis instance, run the first command in one terminal. Set breakpoints on the cache fill in `AfterCommitPrices.read` and on `redis.delete` in `afterCommit`. Set the reader breakpoint to suspend only its thread so the writer request can still run.

```bash
redis-cli MONITOR
```

Delete the key locally, start a catalog read, and stop it at the fill breakpoint after it has loaded `1999`. Change the price to `2499` in another request and let the writer finish. Then resume the reader. Watch the later `SET` follow the writer’s `DEL`, and inspect the key and database row from another terminal.

```bash
redis-cli GET catalog:price:42
psql -d catalog -c 'SELECT cents, revision FROM catalog_price WHERE product_id = 42;'
```

The race is confirmed if Redis holds `1999` and the row holds `2499`. Stop `MONITOR` after the exercise; it streams commands and can expose their arguments. For the Java side of the trace, a breakpoint in `JdbcTransactionManager`’s superclass `DataSourceTransactionManager.doCommit` shows the JDBC commit before the application callback.

**Key points**
- The transaction proxy and templates are built at startup; the callback is registered per write.
- `afterCommit` runs on the committing thread and adds Redis latency to the request.
- Redis receives a key operation, not a database transaction or revision.
- Pausing a reader after its query exposes the stale-fill race without relying on timing luck.

## Keep a Revision Floor When Stale Fills Matter

A bare delete leaves Redis with no memory of what it just removed. A *revision floor* records the oldest revision Redis may accept for a product. If invalidation records revision `2`, a reader holding revision `1` cannot put its old value back. The check and the fill must run together in Redis; a Java `GET` followed by a separate `SET` would leave a new race between the two commands.

The example stores the floor and payload as two keys. `catalog:price:{42}:floor` holds the highest revision observed by invalidation or a successful fill. `catalog:price:{42}:value` holds the cents and has a 60-second TTL. The braces around `42` are a *hash tag*: if you use Redis Cluster, the matching tag assigns these two keys to the same slot so the script can use both.

```mermaid
flowchart TD
    Event["Deliver committed revision"] --> Newer{"No floor or event above floor?"}
    Newer -->|"Yes"| Advance["Delete payload and record event revision"]
    Newer -->|"No"| Keep["Leave both keys unchanged"]
    Query["Query price and revision"] --> Test{"No floor or candidate at least the floor?"}
    Test -->|"Yes"| Accept["Record revision and cache price"]
    Test -->|"No"| Refuse["Do not cache old result"]
    Refuse --> Reload["Reload from PostgreSQL without filling Redis"]
```
1. **Deliver committed revision** runs the invalidation script. If there is no floor or the event is above it, the script deletes any payload and records the event revision. Otherwise it leaves both keys unchanged.
2. Independently, **Query price and revision** loads a candidate from PostgreSQL. The fill script checks the floor that exists when it runs, whether or not an invalidation has already run.
3. On **Yes**, **Record revision and cache price** records the candidate’s revision and writes the payload with a TTL in one script execution.
4. On **No**, **Do not cache old result** leaves both keys unchanged. The method reloads from PostgreSQL and returns that result without filling Redis.

The scripts compare fixed-width decimal revisions as strings. PostgreSQL `bigint` values fit in 19 decimal digits, and zero-padding positive revisions to that width preserves their numeric order without relying on Lua number precision. `DefaultRedisScript` declares the return type. A return of `1` means the script applied the operation; `0` means it did not need to, or rejected an older candidate, depending on the script.

This class is an alternative cache implementation, not an extension of `AfterCommitPrices`. Route a product’s reads and writes through one scheme during a rollout, or explicitly account for both key formats. For the example, run `read` without a surrounding transaction and use the primary database. Otherwise the second query might reuse an old transaction snapshot or hit a lagging database replica.

```java
package com.example.catalog;

import java.util.List;
import java.util.Locale;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Service;

@Service
public class RevisionPriceCache {
    private static final DefaultRedisScript<Long> FILL = new DefaultRedisScript<>("""
            local floor = redis.call('GET', KEYS[1])
            if floor and ARGV[1] < floor then
                return 0
            end
            redis.call('DEL', KEYS[2])
            redis.call('SET', KEYS[1], ARGV[1])
            redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
            return 1
            """, Long.class);

    private static final DefaultRedisScript<Long> INVALIDATE = new DefaultRedisScript<>("""
            local floor = redis.call('GET', KEYS[1])
            if floor and ARGV[1] <= floor then
                return 0
            end
            redis.call('DEL', KEYS[2])
            redis.call('SET', KEYS[1], ARGV[1])
            return 1
            """, Long.class);

    private final PriceRepository prices;
    private final StringRedisTemplate redis;

    public RevisionPriceCache(PriceRepository prices, StringRedisTemplate redis) {
        this.prices = prices;
        this.redis = redis;
    }

    public int read(long productId) {
        List<String> keys = keys(productId);
        String cached = redis.opsForValue().get(keys.get(1));
        if (cached != null) {
            return Integer.parseInt(cached);
        }

        PriceRepository.Price candidate = prices.load(productId);
        Long accepted = redis.execute(FILL, keys, revision(candidate.revision()),
                Integer.toString(candidate.cents()), "60");

        // A rejected candidate is already known to be old.
        return Long.valueOf(1).equals(accepted)
                ? candidate.cents()
                : prices.load(productId).cents();
    }

    public void invalidate(long productId, long committedRevision) {
        redis.execute(INVALIDATE, keys(productId), revision(committedRevision));
    }

    private static List<String> keys(long productId) {
        String prefix = "catalog:price:{" + productId + "}:";
        return List.of(prefix + "floor", prefix + "value");
    }

    private static String revision(long value) {
        return String.format(Locale.ROOT, "%019d", value);
    }
}
```

Spring Data Redis’s `DefaultScriptExecutor` uses the script’s SHA digest, an identifier derived from its contents, to try `EVALSHA` first in normal execution. If Redis does not have the script cached, the executor can use `EVAL` with the script text. Redis runs a script without interleaving other clients’ commands. If the old fill runs first, the later invalidation removes it. If invalidation runs first, the later fill checks the floor and rejects the old revision. Duplicate or older invalidations do not erase a payload already filled at a newer revision.

Do not confuse that ordering with delivery. Without a durable delivery record, a crash after commit and before calling `invalidate` can lose that invalidation. A later successful fill can still teach Redis the new revision. When delivery matters, write a *transactional outbox* row: a record of work to deliver, inserted in the same PostgreSQL transaction as the price update. A separate worker reads committed outbox rows, calls `invalidate`, and marks a row delivered only after Redis replies successfully. A worker crash after the Redis operation but before marking the row delivered causes a retry. The floor comparison makes that duplicate safe.

**Key points**
- A floor rejects stale fills only after Redis has observed the relevant revision.
- Check and fill together in Redis; splitting them into commands reopens the race.
- An outbox makes delivery retryable; the revision floor makes repeats and reordering safe.
- The payload can expire while the floor survives.

## What Cache Invalidation Is NOT

```mermaid
flowchart TD
    Rule["Choose the guarantee you need"] --> TTL["Age limit per cached copy"]
    Rule --> Event["Reaction to a committed change"]
    Rule --> DB["Authoritative business decision"]
```
1. **Choose the guarantee you need** starts with the feature’s requirement, not with a Redis command.
2. **Age limit per cached copy** uses a TTL to limit how long an individual payload lives after a fill. It does not signal a database change.
3. **Reaction to a committed change** uses invalidation so Redis stops serving the superseded copy once it processes the change.
4. **Authoritative business decision** uses PostgreSQL when the price must be checked as part of the decision, regardless of the cache’s state.

### Not a Shorter TTL

Changing `60` seconds to `5` lowers the maximum lifetime of each copy and can increase misses. Popular products may stay cheap to serve, while a broad catalog can send many more lookups to PostgreSQL. Repeated old fills, for example from a lagging replica, can keep the wrong price visible across several TTL periods. Use a TTL as a fallback, not as evidence that Redis heard about a write.

### Not a Distributed Commit

A distributed commit would make several systems participate in one commit outcome. Neither `afterCommit` nor a Lua script does that here. The former orders a Redis request after a database commit. The latter orders operations inside Redis. Between the two systems there is still a delivery gap. A read that already fetched the old cached payload can also return it after invalidation completes; Redis cannot take the bytes back from that request.

### Not a License to Forget the Floor

The floor consumes memory even when the payload expires. If your deployment lets Redis evict floor keys under memory pressure, a delayed fill can lose the very check meant to reject it. *Eviction* is Redis removing keys to make space; it is not the same as expiration by TTL. Restart or failover can also lose floor state if the promoted or restored data does not contain it. If the floor matters, budget for it and define how to recover it before trusting the cache after state loss. Do not expire it unless you can justify a bound on old reads, retries, and replayed events.

**Key points**
- TTL, invalidation, and authoritative reads solve different problems.
- Redis script execution does not include PostgreSQL in the operation.
- Losing floor state weakens the stale-fill guarantee even if the code has not changed.

## Putting It All Together

Start with after-commit deletion and a TTL for the catalog page if a temporary stale display is acceptable. Keep checkout on PostgreSQL. Add revision floors when you have evidence that delayed fills cause a problem, and add an outbox when a lost invalidation cannot wait for the cached copy to expire. The floor costs a persistent key per product and a scripted operation on each fill. The outbox costs database writes, a worker, and a backlog you must operate. Neither belongs in a cache merely because it can be added.

Here is the database portion of the outbox path. The `UPDATE` feeds its returned product ID and revision directly into the insert, so the event cannot describe a separate read of the row. In application code, execute the parameterized equivalent *instead of* the plain update in `PriceRepository.change`. The remaining delivery work is a worker concern, not an operation on the write request thread.

```sql
CREATE TABLE price_invalidation_outbox (
    product_id bigint NOT NULL,
    revision bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz,
    PRIMARY KEY (product_id, revision)
);

WITH changed AS (
    UPDATE catalog_price
    SET cents = 2499, revision = revision + 1
    WHERE product_id = 42
    RETURNING product_id, revision
)
INSERT INTO price_invalidation_outbox (product_id, revision)
SELECT product_id, revision FROM changed
RETURNING revision;
```

```mermaid
flowchart TD
    Write["Change price"] --> Commit["Commit price and outbox row"]
    Commit --> Poll["Worker reads pending row"]
    Poll --> Apply["Apply revision in Redis"]
    Apply -->|"Successful script result"| Mark["Mark row delivered"]
    Apply -->|"Error or timeout"| Keep["Leave row pending"]
    Keep --> Poll
```
1. **Change price** updates the price and advances its revision. **Commit price and outbox row** saves the new price and its delivery record in the same database transaction.
2. **Worker reads pending row** finds a committed row whose `delivered_at` is still null. **Apply revision in Redis** calls `RevisionPriceCache.invalidate` with the revision from that row.
3. On **Successful script result**, **Mark row delivered** records delivery in PostgreSQL. Both `1` (applied) and `0` (that revision or a newer one was already recorded) are successful results.
4. On **Error or timeout**, **Leave row pending** preserves the record for the next **Worker reads pending row** attempt. A timeout does not tell you whether Redis executed the script, so a retry must be safe either way.

Watch the age of the oldest pending invalidation, not just the cache hit rate. A high hit rate can mean the service is efficiently returning old prices. This query flags aging pending work. With `DEFAULT now()`, `created_at` records the writer transaction’s start, not its commit. Measure commit-to-visibility through the catalog read path separately: a pending event may already be superseded by a newer fill, and an empty queue does not rule out stale reads.

```sql
SELECT count(*) AS pending_count,
       now() - min(created_at) AS oldest_pending_age
FROM price_invalidation_outbox
WHERE delivered_at IS NULL;
```

Test the failures you actually designed for. Roll back a price change and verify it does not leave an outbox row. Pause a reader after its database query, deliver a higher revision, then verify the old fill is rejected. Deliver the same event twice and deliver revision `3` before revision `2`; neither repeat nor reordering should remove a valid revision `3` payload. Finally, simulate a Redis timeout and verify that the outbox row remains pending even though the database update committed.

Decide separately what catalog reads do during a Redis outage. Falling back to PostgreSQL preserves correctness but transfers load to the database precisely when the cache serves no requests. Limit concurrent fallback work to what PostgreSQL can handle, or fail some browse requests rather than letting a cache incident take checkout down too. That is the production test of the design: when the copy is unavailable or stale, the system still knows which reads may wait, which may fail, and which must go to the source of truth.

**Key points**
- Use the simplest design that meets the feature’s staleness requirement.
- Commit the outbox row with the price and mark it delivered only after Redis replies.
- Measure delivery age and test delayed fills, duplicate events, and timeouts.
- Limit database fallback so a cache outage does not consume checkout capacity.
