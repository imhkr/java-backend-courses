# Cache-Aside, Write-Through and Write-Behind

Your catalog reads the display rank for `trail-mug` from PostgreSQL on every page request. A lower rank moves the mug nearer the top of the page. The rank is `20`, and it changes only when someone edits the catalog. During a sale, those repeated reads compete for database connections with orders. You put a copy of the rank in Redis so most page requests can skip PostgreSQL.

Then an editor changes the rank to `14`. PostgreSQL saves it, but the page still shows `20`. The Redis copy made reads cheaper; it also gave you two places that can disagree. One option is to delete the old copy and let the next page request load `14`.

When the editor changes the rank to `9`, the next page request is likely to arrive immediately. You could instead save `9` in PostgreSQL and put `9` in Redis before confirming the edit. Now the first page request after the edit can get the new rank without querying PostgreSQL.

Later, an editor reorders hundreds of products at once. For display ranks, the team can accept a delay between showing an edit and saving it in PostgreSQL. You can record each edit in Redis, show the accepted rank immediately, and let a separate process save it in PostgreSQL. That works only if you’re explicit about what the editor’s success response means.

**Cache-aside, write-through, and write-behind are caching patterns that differ in who populates the cache and whether the backing store has been updated when a write is acknowledged.**

## Three Paths Through the Same System

A *cache* holds a copy or a recent view so readers can avoid a more expensive lookup. The *backing store* is where the application keeps data for long-term use; here, it’s PostgreSQL. A cache *hit* finds the key in Redis. A cache *miss* does not. To *invalidate* a key is to make readers stop using its current value, which in this lesson means deleting it.

```mermaid
flowchart TD
    A["Cache-aside"] --> B["Save in PostgreSQL and delete the copy"]
    B --> C["Next miss loads and fills"]
    D["Write-through"] --> E["Save in PostgreSQL and fill"]
    E --> F["Confirm the edit"]
    G["Write-behind"] --> H["Record the edit and publish the rank in Redis"]
    H --> I["Confirm acceptance"]
    H --> J["Worker saves in PostgreSQL"]
```
1. **Cache-aside** keeps the application in charge of loading Redis. On an edit, **Save in PostgreSQL and delete the copy** removes the known old value. **Next miss loads and fills** means the next reader queries PostgreSQL for the committed rank and puts a new copy in Redis.
2. **Write-through** takes the same read path on a miss but changes the edit path. **Save in PostgreSQL and fill** gives Redis the new rank immediately. **Confirm the edit** happens only after both operations succeed in this implementation.
3. **Write-behind** takes PostgreSQL off the editor’s request path. **Record the edit and publish the rank in Redis** gives readers the accepted value and gives a separate worker work to do. **Confirm acceptance** means Redis accepted the edit; **Worker saves in PostgreSQL** happens independently and can finish before or after the editor receives the reply.

Cache-aside is a good starting point when edits are infrequent and you don’t know which products will be read. Updating a product that nobody opens again doesn’t leave a cold copy in Redis. The cost is that the first read after deletion pays for both a database lookup and a cache fill.

Write-through is useful when you know a product will be read immediately after an edit and you want the editor’s request to pay that cost instead. It still waits for PostgreSQL. It also spends Redis memory on products that might not be read before their copies expire.

Write-behind moves database work to a worker; it does not remove the work. If edits arrive faster than the worker can save them, the backlog grows. You’re trading time spent waiting on the edit request for time spent waiting on the database to catch up.

**Key points**
- Cache-aside fills on demand; write-through fills as part of the write.
- Write-through success in this lesson means PostgreSQL and Redis both responded successfully.
- Write-behind acceptance does not mean PostgreSQL has saved the edit.

## Implement the Three Paths

Use two Redis key spaces. The synchronous paths, which wait for PostgreSQL, share an expiring copy. A time to live, or *TTL*, limits how long each copy remains in Redis after it is written. The asynchronous path keeps an accepted rank and a *stream*, an ordered list of records with IDs. The worker projects those records into PostgreSQL: it turns edits into the current saved row.

```mermaid
flowchart LR
    A["Synchronous paths"] --> B["Expiring rank copy"]
    A --> C["PostgreSQL rank row"]
    D["Write-behind path"] --> E["Accepted rank"]
    D --> F["Redis edit stream"]
    F --> G["Projection worker"]
    G --> C
```
1. **Synchronous paths** read and manage the **Expiring rank copy**, which they can rebuild from the **PostgreSQL rank row**. They save edits directly to that row before changing Redis.
2. **Write-behind path** puts the latest display value in **Accepted rank** and appends the edit to the **Redis edit stream**. These are separate keys because the display value serves readers while the stream preserves work for the worker.
3. The **Redis edit stream** feeds the **Projection worker**. The worker updates the **PostgreSQL rank row**, which can temporarily lag the accepted rank. The diagram shows alternative write paths, not three writers you should run against the same product at once.

Save this as `schema.sql`. The final two columns remember which stream record last changed the row. The synchronous paths don’t use them.

```sql
CREATE TABLE display_rank (
    sku text PRIMARY KEY,
    rank_value integer NOT NULL CHECK (rank_value >= 0),
    last_event_ms numeric(20, 0) NOT NULL DEFAULT 0,
    last_event_seq numeric(20, 0) NOT NULL DEFAULT 0
);

INSERT INTO display_rank (sku, rank_value) VALUES ('trail-mug', 20);
```

Use the following `src/main/resources/application.yml` with local PostgreSQL and Redis instances. The credentials are for the lab.

```yaml
spring:
  main:
    web-application-type: none
  datasource:
    url: jdbc:postgresql://localhost:5432/ranklab
    username: ranklab
    password: ranklab
  data:
    redis:
      host: localhost
      port: 6379
```

Put the Java sources under `src/main/java/com/example/rank`. `JdbcDisplayRanks` is the direct path to PostgreSQL. It rejects updates to unknown products rather than filling Redis with a rank for a row that wasn’t updated.

```java
package com.example.rank;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class JdbcDisplayRanks {

    private final JdbcTemplate jdbc;

    public JdbcDisplayRanks(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public int find(String sku) {
        return jdbc.queryForObject(
                "SELECT rank_value FROM display_rank WHERE sku = ?",
                Integer.class, sku);
    }

    public void replace(String sku, int rank) {
        int rows = jdbc.update(
                "UPDATE display_rank SET rank_value = ? WHERE sku = ?",
                rank, sku);
        if (rows != 1) {
            throw new IllegalArgumentException("Unknown SKU: " + sku);
        }
    }
}
```

`CachedDisplayRanks` uses the same read method for both synchronous patterns. The lab calls its write methods without an enclosing database transaction, so the single SQL update commits in JDBC auto-commit mode before the Redis call runs. That assumption matters: if you move the same calls into a larger transaction, returning from `replace` no longer tells you the change has committed.

```java
package com.example.rank;

import java.time.Duration;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

@Service
public class CachedDisplayRanks {

    private static final Duration TTL = Duration.ofSeconds(30);

    private final JdbcDisplayRanks database;
    private final StringRedisTemplate redis;

    public CachedDisplayRanks(JdbcDisplayRanks database, StringRedisTemplate redis) {
        this.database = database;
        this.redis = redis;
    }

    public int read(String sku) {
        String cached = redis.opsForValue().get(key(sku));
        if (cached != null) {
            return Integer.parseInt(cached);
        }

        int rank = database.find(sku);
        put(sku, rank); // Only a miss fills the cache on the read path.
        return rank;
    }

    public void setAside(String sku, int rank) {
        database.replace(sku, rank);
        redis.delete(key(sku)); // Invalidate after the database commit.
    }

    public void setThrough(String sku, int rank) {
        database.replace(sku, rank);
        put(sku, rank); // Refresh before reporting success.
    }

    private void put(String sku, int rank) {
        redis.opsForValue().set(key(sku), Integer.toString(rank), TTL);
    }

    private static String key(String sku) {
        return "rank:cache:" + sku;
    }
}
```

`QueuedRankUpdates` uses a Redis Lua script so no other Redis command can run between appending the edit and setting the accepted rank. Append first: if appending fails, the script stops before publishing a rank that the worker has no record of. The braces around `display-rank` form a *hash tag*. In Redis Cluster, keys with that same tag map to the same slot, which lets the script access them together. This lab deliberately puts all its write-behind keys in one slot; that also means they don’t distribute their load across slots.

```java
package com.example.rank;

import java.util.List;
import java.util.Objects;
import java.util.Optional;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Service;

@Service
public class QueuedRankUpdates {

    static final String STREAM_KEY = "rank:{display-rank}:events";

    private static final DefaultRedisScript<String> ACCEPT =
            new DefaultRedisScript<>("""
                    local id = redis.call('XADD', KEYS[1], '*',
                                          'sku', ARGV[1], 'rank', ARGV[2])
                    redis.call('SET', KEYS[2], ARGV[2])
                    return id
                    """, String.class);

    private final StringRedisTemplate redis;

    public QueuedRankUpdates(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public String accept(String sku, int rank) {
        if (rank < 0) {
            throw new IllegalArgumentException("Rank must be nonnegative");
        }

        return Objects.requireNonNull(redis.execute(
                ACCEPT, List.of(STREAM_KEY, acceptedKey(sku)),
                sku, Integer.toString(rank)));
    }

    public Optional<Integer> readAccepted(String sku) {
        return Optional.ofNullable(redis.opsForValue().get(acceptedKey(sku)))
                .map(Integer::valueOf);
    }

    private static String acceptedKey(String sku) {
        return "rank:{display-rank}:accepted:" + sku;
    }
}
```

The accepted rank has no TTL. On this path, a missing key isn’t permission to load PostgreSQL and repopulate Redis: the database might not have saved the most recent edit yet. Before switching existing products to this path, you need to initialize their accepted ranks as part of a controlled cutover. The lab publishes its first accepted rank when you enqueue an edit.

**Key points**
- Keep a rebuildable cache copy separate from a rank backed by pending edits.
- Synchronous changes reach Redis after the database commit, not merely after the SQL statement runs.
- Appending before publishing prevents a failed append from exposing an unrecorded rank.

## Under the Hood

At startup, Spring Boot configures a JDBC data source and `JdbcTemplate`, plus a `LettuceConnectionFactory` and `StringRedisTemplate` for Redis. Spring injects those templates into the services. The bean constructors don’t read product rows or preload Redis. The network commands below run when the application calls a service method.

```mermaid
sequenceDiagram
    participant A as App
    participant R as Redis
    participant P as PG
    A->>R: GET rank
    R-->>A: Missing key
    A->>P: SELECT rank
    P-->>A: Rank 20
    A->>R: SETEX rank with expiry
    R-->>A: OK
    A->>P: UPDATE rank to 14
    P-->>A: Commit confirmed
    alt Cache-aside write
        A->>R: DEL rank
        R-->>A: Delete result
    else Write-through write
        A->>R: SETEX rank 14 with expiry
        R-->>A: OK
    end
```
1. **App** calls `opsForValue().get`. `StringRedisTemplate` uses `StringRedisSerializer` to turn the key into bytes, and its value operations issue `GET` through a `RedisConnection` obtained from `LettuceConnectionFactory`. **Redis** finds no such key and returns a missing value, which Java sees as `null`. On a hit, **App** parses the rank and skips the remaining read steps.
2. **App** calls `JdbcTemplate.queryForObject`. `JdbcTemplate` gets a JDBC connection and binds the SKU to a prepared statement. **PG** looks up the row by its primary key and returns rank `20`.
3. **App** sends the value and expiry together in one command. For a whole-second `Duration`, Spring Data Redis issues `SETEX`. **Redis** stores the string and sets its expiry before returning `OK`. Using a single operation avoids leaving a permanent copy if the caller fails between writing the value and setting its TTL.
4. On a later edit, **App** calls `JdbcTemplate.update`. **PG** updates the row and commits the auto-commit statement. **App** can now act on a committed value.
5. In **Cache-aside write**, **App** sends `DEL`; **Redis** returns whether the key was removed. A zero count means there was no copy to delete. The next miss will load `14`.
6. In **Write-through write**, **App** sends `SETEX` with rank `14` and a new expiry. **Redis** replies `OK`; the next reader can hit the new copy instead of querying **PG**.

The application thread waits for these synchronous calls. Lettuce uses its own network event-loop threads to send commands and receive replies; that does not make this application method nonblocking. A cache hit avoids the database round trip and doesn’t borrow a JDBC connection. A miss pays for Redis, PostgreSQL, and the fill. That’s why hit rate alone doesn’t tell you what happens to request latency when a popular key goes missing.

The write-behind path uses a *consumer group*, Redis’s mechanism for sharing stream records among workers and tracking which delivered records still need confirmation. The group’s *pending entries list* records delivery before it records completion. An acknowledgment, `XACK`, removes that pending marker; it does not delete the stream record.

```mermaid
sequenceDiagram
    participant A as App
    participant R as Redis
    participant W as Worker
    participant P as PG
    A->>R: Run accept script
    R->>R: XADD edit then SET rank
    R-->>A: Stream ID
    W->>R: XREADGROUP for new work
    R-->>W: Record marked pending
    W->>P: Upsert if record is newer
    P-->>W: Commit confirmed
    W->>R: XACK record
    R-->>W: Ack count
```
1. **App** calls `StringRedisTemplate.execute` with the script, keys, and arguments. On this synchronous path, Spring Data Redis’s `DefaultScriptExecutor` tries `EVALSHA`, which identifies a script by its digest. If **Redis** doesn’t have that script cached, the executor sends its text with `EVAL`.
2. **Redis** runs `XADD` to assign a stream ID and store the edit, then runs `SET` to publish the accepted rank. It returns the stream ID to **App**. There is no PostgreSQL call on this path.
3. **Worker** calls `StreamOperations.read` with a group and consumer name. The offset for new work maps to `>` in `XREADGROUP`. **Redis** delivers a record and marks it pending for that consumer. The diagram shows one record; the worker can ask for a batch.
4. **Worker** calls `JdbcTemplate.update` with an *upsert*, a statement that inserts the row when absent or updates it on conflict. **PG** compares the incoming stream ID with the row’s stored ID. It changes the rank only if the incoming record is newer, then commits the statement.
5. After the commit, **Worker** calls `StreamOperations.acknowledge`, which sends `XACK`. **Redis** returns the number of pending markers removed. If **Worker** stops before this call, a future delivery can safely repeat the database statement.

A Redis stream ID has a millisecond part and a sequence part. Compare both as numbers, in that order. Comparing the ID as text would put `100-10` before `100-2`, which is the wrong order. The SQL comparison also has to run as part of the update: a separate Java read and comparison would allow another worker to change the row between the check and the write.

```java
package com.example.rank;

import java.math.BigDecimal;
import java.time.Duration;
import java.util.List;

import org.springframework.data.redis.connection.stream.Consumer;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.connection.stream.ReadOffset;
import org.springframework.data.redis.connection.stream.StreamOffset;
import org.springframework.data.redis.connection.stream.StreamReadOptions;
import org.springframework.data.redis.core.StreamOperations;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

@Service
public class RedisRankProjector {

    private static final String GROUP = "rank-projectors";

    private static final String PROJECT = """
            INSERT INTO display_rank AS existing_rank
                (sku, rank_value, last_event_ms, last_event_seq)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (sku) DO UPDATE
            SET rank_value = EXCLUDED.rank_value,
                last_event_ms = EXCLUDED.last_event_ms,
                last_event_seq = EXCLUDED.last_event_seq
            WHERE (existing_rank.last_event_ms, existing_rank.last_event_seq)
                < (EXCLUDED.last_event_ms, EXCLUDED.last_event_seq)
            """;

    private final JdbcTemplate jdbc;
    private final StreamOperations<String, String, String> streams;

    public RedisRankProjector(JdbcTemplate jdbc, StringRedisTemplate redis) {
        this.jdbc = jdbc;
        this.streams = redis.opsForStream();
    }

    public int poll(String consumerName) {
        return consume(consumerName, ReadOffset.lastConsumed(),
                StreamReadOptions.empty().count(16).block(Duration.ofSeconds(1)));
    }

    public int replayOwned(String consumerName) {
        return consume(consumerName, ReadOffset.from("0-0"),
                StreamReadOptions.empty().count(16));
    }

    private int consume(String name, ReadOffset offset, StreamReadOptions options) {
        List<MapRecord<String, String, String>> records = streams.read(
                Consumer.from(GROUP, name), options,
                StreamOffset.create(QueuedRankUpdates.STREAM_KEY, offset));

        if (records == null) {
            return 0;
        }

        for (MapRecord<String, String, String> record : records) {
            String id = record.getId().getValue();
            String[] parts = id.split("-", 2);
            jdbc.update(PROJECT, record.getValue().get("sku"),
                    Integer.parseInt(record.getValue().get("rank")),
                    new BigDecimal(parts[0]), new BigDecimal(parts[1]));
            streams.acknowledge(QueuedRankUpdates.STREAM_KEY, GROUP, id); // After commit.
        }

        return records.size();
    }
}
```

The lab invokes the worker outside a surrounding transaction, so each successful SQL statement commits before `XACK`, including a no-op for an old or duplicate record. The blocking read waits on the worker’s thread, not the editor’s. The one-second wait applies to searching for new work in Redis; it does not bound how long the database writes for the batch can take.

### See It Yourself

Once the lab is set up, run `MONITOR` in a separate terminal against your local Redis instance. Run the cache-aside demo twice in a row and watch the `GET`, fill, and `DEL` commands. The demo itself deletes the key on each run, so each subsequent run starts with a miss. Run the enqueue and projection demos separately to see the script and the worker commands. Don’t leave `MONITOR` running in production: it streams commands, including their arguments, and adds work to the server.

```bash
redis-cli MONITOR
```

Inspect the rank keys, the stream records, and the group’s pending deliveries without following the entire command feed:

```bash
redis-cli PTTL rank:cache:trail-mug
redis-cli GET 'rank:{display-rank}:accepted:trail-mug'
redis-cli XRANGE 'rank:{display-rank}:events' - +
redis-cli XPENDING 'rank:{display-rank}:events' rank-projectors
```

Use this query after enqueueing, then again after projecting. Compare `rank_value` with the accepted Redis rank and the two ID columns with the stream record’s ID.

```sql
SELECT sku, rank_value, last_event_ms, last_event_seq
FROM display_rank
WHERE sku = 'trail-mug';
```

**Key points**
- A cache hit skips JDBC; a miss adds Redis calls to the database read.
- A new stream record becomes pending on delivery, not when the worker starts its SQL statement.
- Compare stream IDs in the SQL update and acknowledge only after the statement commits.

## Where These Designs Fail Under Load

Updating PostgreSQL before touching Redis avoids publishing a rank that PostgreSQL rejected. Reversing the order fails even with one writer and no network outage. For example, the database rejects a negative rank, but this writer has already put it in Redis:

```java
package com.example.rank;

import java.time.Duration;

import org.springframework.data.redis.core.StringRedisTemplate;

public class WrongRankWriter {

    private final JdbcDisplayRanks database;
    private final StringRedisTemplate redis;

    public WrongRankWriter(JdbcDisplayRanks database, StringRedisTemplate redis) {
        this.database = database;
        this.redis = redis;
    }

    public void replace(String sku, int rank) {
        redis.opsForValue().set("rank:cache:" + sku, Integer.toString(rank),
                Duration.ofSeconds(30)); // Wrong: this value is visible before commit.
        database.replace(sku, rank);
    }
}
```

The database-first methods avoid that failure, but they don’t make the two stores act as one. If the database commits and Redis times out, the edit may be saved even though the caller gets an error. Decide how to report that partial success and how to repair the copy. If you add a database transaction around the edit, run the cache update after commit rather than sending it from inside the transaction.

Database-first ordering also leaves a race with readers already in flight:

```mermaid
sequenceDiagram
    participant R as Reader
    participant C as Redis
    participant P as PG
    participant W as Writer
    R->>C: GET rank
    C-->>R: Missing key
    R->>P: SELECT rank
    P-->>R: Rank 20
    W->>P: UPDATE rank to 14
    P-->>W: Commit confirmed
    W->>C: DEL rank
    C-->>W: Key already absent
    R->>C: SET rank 20 with expiry
    C-->>R: OK
```
1. **Reader** asks **Redis** for the rank. **Redis** reports a miss, so **Reader** queries **PG**. **PG** returns `20`, the committed rank at the time of that read.
2. Before **Reader** fills the cache, **Writer** updates **PG** to `14`. **PG** confirms the commit.
3. **Writer** sends `DEL`. **Redis** reports that the key is already absent. The deletion doesn’t prevent a future fill.
4. **Reader** resumes and puts `20` in **Redis**. **Redis** accepts it because the `SET` carries no information about the newer database commit. Subsequent readers can now receive `20` until that copy expires or is replaced.

With write-through, a delayed reader can overwrite a newer cache fill in much the same way. Two writers can also commit in one order and reach Redis in the opposite order. A short TTL limits the lifetime of each stale copy, but it is not a guarantee of freshness from the moment of the edit. For a synchronous operation that must see the committed rank, call `JdbcDisplayRanks.find` directly. If your page tolerates stale ranks, keep the cache and make that tolerance explicit.

Cache misses aren’t the only source of pressure. If Redis becomes unreachable, sending every failed lookup to PostgreSQL can exhaust the same connections the cache was installed to protect. The lab lets Redis errors surface. If you add fallback in production, limit how many requests can fall back at once and measure whether PostgreSQL has room for them.

Write-behind has a different failure window. Acknowledging a pending event before the SQL commit would remove the worker’s recovery marker. This is the wrong next step after a delivery; `$EVENT_ID` represents the ID of a pending record:

```bash
redis-cli XACK 'rank:{display-rank}:events' rank-projectors "$EVENT_ID" # Wrong before commit.
```

The projector does the reverse. If it commits and stops before acknowledging, replay is safe because the row already holds that ID or a newer one. But asking Redis for new work with `>` alone won’t recover abandoned deliveries. To move sufficiently idle pending records to `worker-a`, use `XAUTOCLAIM`, then run the lab’s `replay` mode, which reads records already owned by that consumer:

```bash
redis-cli XAUTOCLAIM 'rank:{display-rank}:events' rank-projectors \
  worker-a 60000 0-0 COUNT 16
mvn spring-boot:run -Dspring-boot.run.arguments=--demo.mode=replay
```

The 60-second idle threshold is a lab example, not a universal timeout. A production worker should iterate the claim cursor, handle records that repeatedly fail, and give normally slow work time to finish before reclaiming it. Track both unread work and pending deliveries: a small pending list tells you little if the worker hasn’t received a large backlog yet. Put a limit on that backlog and reject or slow new edits before it consumes the memory Redis needs to keep accepting work.

**Key points**
- Database-first ordering avoids uncommitted cache values; it does not prevent delayed fills or reordered writes.
- A fail-open cache policy needs a database capacity limit.
- Write-behind recovery needs both commit-before-ack ordering and a way to reclaim pending work.

## What These Caching Patterns Are NOT

```mermaid
flowchart LR
    A["PostgreSQL commit"] --> B["Database change saved"]
    C["Successful Redis script reply with stream ID"] --> D["Edit accepted by Redis"]
    E["Redis cache hit"] --> F["A stored copy found"]
```
1. **PostgreSQL commit** means **Database change saved** under the database’s configured durability guarantees. It says nothing about whether Redis was updated.
2. **Successful Redis script reply with stream ID** means **Edit accepted by Redis**. It confirms that the append and the accepted-rank update succeeded, not that the worker ran or that Redis could recover the edit after every kind of failure.
3. **Redis cache hit** means **A stored copy found**. It avoids a lookup in PostgreSQL, but does not prove that the copy reflects the latest commit.

### A Cross-System Transaction

A cross-system transaction would coordinate a commit across both PostgreSQL and Redis. Two calls in one Java method do not provide that guarantee. Neither does the write-behind Lua script: it prevents other Redis commands from interleaving with it, but it does not roll back commands that already succeeded. If `XADD` succeeds and a later command in the script fails, the edit can still reach the worker even though the caller got an error. Treat a timeout or a partial script failure as an outcome to investigate or reconcile, not proof that nothing happened.

### An Exactly-Once Queue

A worker can handle the same record more than once. The conditional SQL makes the rank update *idempotent*: applying the same record again leaves the row unchanged. This protects that SQL update, not arbitrary side effects. It also doesn’t deduplicate producer retries. Retrying a timed-out edit can generate a new stream ID and overwrite a more recent edit. If clients must retry safely, use a stable request ID and check it when accepting the edit, before appending another record.

### A Requirement to Cache Every Read

You can cache a display rank and still read directly from the store that owns a decision. In the synchronous design, a confirmation screen that needs the committed rank can query PostgreSQL. In write-behind, PostgreSQL is a projection that may lag: reading it directly doesn’t recover the latest accepted value. If an operation cannot proceed until PostgreSQL durably records a change, keep that operation on a synchronous write path.

**Key points**
- Redis script isolation is not rollback or a PostgreSQL commit.
- Idempotent projection makes redelivery safe for the rank row; it doesn’t deduplicate client requests.
- Bypass a cache when the decision needs a guarantee the cached value cannot provide.

## Putting It All Together

Choose the success condition first. If the editor needs a PostgreSQL commit before continuing, the remaining question is whether the editor or the next reader should pay for the cache fill. If Redis acceptance is enough, first decide how you’ll protect accepted edits and how long PostgreSQL may lag.

```mermaid
flowchart TD
    A{"Must success mean PostgreSQL committed?"}
    A -->|Yes| B{"Is an immediate read likely?"}
    A -->|No| C{"Can you operate and recover a backlog?"}
    B -->|No| D["Start with cache-aside"]
    B -->|Yes| E["Consider write-through"]
    C -->|No| D
    C -->|Yes| F["Consider write-behind"]
```
1. **Must success mean PostgreSQL committed?** If yes, keep the database on the request path and ask **Is an immediate read likely?** If no, ask **Can you operate and recover a backlog?** before accepting Redis as the first destination for the edit.
2. If an immediate read isn’t likely, **Start with cache-aside** and populate only the keys people use. If it is likely, **Consider write-through** so that the edit pays for the fill. Measure whether avoiding the next miss is worth the extra Redis work on every edit.
3. If you cannot recover a backlog, **Start with cache-aside** and don’t promise asynchronous acceptance. If you can, **Consider write-behind**, with a limit on lag, a retention policy that preserves unread and pending records, and a Redis durability setup that matches what acceptance promises.

To run the lab, use this `pom.xml` in the project root:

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
    <artifactId>rank-lab</artifactId>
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
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-redis</artifactId>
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

The runner executes one action and exits. That makes it possible to leave an edit unprojected while you inspect both stores.

```java
package com.example.rank;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class RankLabApplication {

    private static final String SKU = "trail-mug";
    private static final String CONSUMER = "worker-a";

    public static void main(String[] args) {
        SpringApplication.run(RankLabApplication.class, args).close();
    }

    @Bean
    ApplicationRunner rankDemo(CachedDisplayRanks cached, JdbcDisplayRanks database,
            QueuedRankUpdates queued, RedisRankProjector projector,
            @Value("${demo.mode:aside}") String mode) {
        return arguments -> {
            switch (mode) {
                case "aside" -> {
                    System.out.println("Read rank " + cached.read(SKU));
                    cached.setAside(SKU, 14);
                }
                case "through" -> {
                    cached.setThrough(SKU, 9);
                    System.out.println("Read rank " + cached.read(SKU));
                }
                case "enqueue" -> {
                    System.out.println("Accepted record " + queued.accept(SKU, 7));
                    System.out.println("Accepted rank " + queued.readAccepted(SKU).orElseThrow());
                }
                case "project" -> System.out.println("Processed " + projector.poll(CONSUMER));
                case "replay" -> System.out.println("Replayed " + projector.replayOwned(CONSUMER));
                case "fresh" -> System.out.println("Saved rank " + database.find(SKU));
                default -> throw new IllegalArgumentException("Unknown demo mode: " + mode);
            }
        };
    }
}
```

Start with an empty local `ranklab` database owned by the configured user and a clean Redis instance. Initialize the schema and create the group once. The `0-0` starting position lets the group read existing records, and `MKSTREAM` creates the empty stream if it doesn’t exist.

```bash
psql -h localhost -U ranklab -d ranklab -v ON_ERROR_STOP=1 -f schema.sql
redis-cli XGROUP CREATE 'rank:{display-rank}:events' rank-projectors 0-0 MKSTREAM
mvn spring-boot:run -Dspring-boot.run.arguments=--demo.mode=aside
mvn spring-boot:run -Dspring-boot.run.arguments=--demo.mode=through
mvn spring-boot:run -Dspring-boot.run.arguments=--demo.mode=enqueue
```

At this point, the accepted Redis rank is `7`, and PostgreSQL still holds `9` if you ran the commands in order and no worker has run. Run the projector and query PostgreSQL again. The saved rank is now `7`, and the row records the ID that moved it there.

```bash
mvn spring-boot:run -Dspring-boot.run.arguments=--demo.mode=project
mvn spring-boot:run -Dspring-boot.run.arguments=--demo.mode=fresh
```

The lab switches patterns to expose their different guarantees. In production, give a product one active write path. If you move it to write-behind, stop competing synchronous writers, initialize the accepted state, and verify that you can replay pending edits before putting the new path in service. Redis now holds work you cannot reconstruct from PostgreSQL alone, so don’t give those keys the eviction policy of a disposable cache.

**Key points**
- Start with the guarantee the caller needs, then choose who pays for the cache fill.
- Move database writes off the request path only when lag and recovery are acceptable.
- Treat queued edits as application data, not disposable cache entries.
