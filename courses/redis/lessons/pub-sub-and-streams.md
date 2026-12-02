# Pub/Sub and Streams

At 10:00, your catalog service changes the price of `sku-42`. Three Java application instances still hold the old price in their local caches. You want all three to remove that entry without waiting for their cache entries to expire.

At 10:01, one instance loses its Redis connection. The other two receive the next invalidation and remove the old price. The disconnected instance receives nothing. When it reconnects, Redis does not send it the message it missed.

The same price change also needs to update a search index. This time, losing the message is not acceptable: nothing else will correct the indexed price until another change arrives. You want Redis to retain the work so an index worker can pick it up later.

These are different contracts. The cache needs a fast signal sent to every connected listener, with another way to recover if a signal is lost. The index needs a record that survives a worker disconnect, plus a way to retry unfinished work without letting an old update overwrite a new one.

**Redis Pub/Sub sends a message on a named channel to current subscribers without keeping a copy for replay, while Redis Streams retain entries in an ordered log that consumers can read later or process as a group.**

## Start With the Delivery Contract

A Pub/Sub **channel** is a name that publishers and subscribers agree on. A publisher calls `PUBLISH` with the channel and a message. Each currently connected client subscribed to that channel can receive a copy. The channel is not a Redis key: publishing does not create a stored message, and subscribing does not give you a cursor into past messages.

A **stream** is a Redis key containing entries. Each entry has an ID and field-value pairs. `XADD` appends an entry; `XREAD` reads entries after a supplied ID. That supplied ID is the reader's **cursor**, its position in the stream. Two independent readers can keep separate cursors and read the same entries.

A **consumer group** is a named set of workers that share a stream position. Within one group, Redis hands each new entry to one worker on its first delivery. A separate group has its own position and can process the same entry independently. An **acknowledgment** tells Redis that a group no longer needs to track an entry as unfinished; it does not delete that entry from the stream.

```mermaid
flowchart LR
    EDIT["Price change"] --> CHANNEL["Invalidation channel"]
    CHANNEL --> CACHE_A["Catalog A"]
    CHANNEL --> CACHE_B["Catalog B"]
    EDIT --> STREAM["Price stream"]
    STREAM --> GROUP["Search group"]
    GROUP --> WORKER_A["Worker A"]
    GROUP --> WORKER_B["Worker B"]
```
1. **Price change** sends a signal to **Invalidation channel** so connected catalog instances can discard a cached value.
2. **Invalidation channel** gives **Catalog A** and **Catalog B** their own copies. Neither instance takes the message away from the other.
3. **Price change** appends a record to **Price stream** so index work can wait for a worker.
4. **Search group** reads from **Price stream** and tracks the work it has handed out but not yet acknowledged.
5. **Search group** gives each new entry to either **Worker A** or **Worker B**. If that worker stops before acknowledgment, another worker can take over the unfinished entry.

Try both contracts against a disposable Redis 8 instance. In one terminal, subscribe and leave the command running:

```bash
redis-cli SUBSCRIBE catalog:cache:invalidate
```

In another terminal, publish a signal and append a record:

```bash
redis-cli PUBLISH catalog:cache:invalidate sku-42
redis-cli XADD catalog:price-events '*' sku sku-42 priceCents 1299 version 17
redis-cli XRANGE catalog:price-events - +
```

Stop the subscriber, publish again, and then restart it. The second signal does not appear. Run `XRANGE` again and the stream entry still appears, provided it has not been removed. Unlike a subscription, `XRANGE` queries stored data. The `-` and `+` arguments select the full ID range; use bounded reads on a production stream.

**Key points**
- Use Pub/Sub when connected listeners each need a signal and missing one is recoverable.
- Use a stream when consumers must be able to read work later.
- A consumer group shares work among its members; separate groups read independently.

## Wire the Two Paths in Java

Use Spring Boot's `spring-boot-starter-data-redis` for the Redis connection and add `spring-boot-starter-jdbc` with the PostgreSQL JDBC driver for the search projection. A **projection** is a stored view of source data prepared for a particular read path. Here it is a PostgreSQL table that the search endpoint can query without reading the catalog's write model. Keep these examples in separate files under `com.example.catalog`, in the same component-scan scope as your Boot application.

```yaml
spring:
  data:
    redis:
      host: localhost
      port: 6379
  datasource:
    url: jdbc:postgresql://localhost:5432/catalog
    username: catalog
    password: ${CATALOG_DB_PASSWORD}
```

The publisher uses `StringRedisTemplate`, which sends string keys and values. It exposes two methods because publishing a notification and appending a record have different outcomes. Call them only after the catalog transaction commits: evicting before commit can cause a reader to refill its cache with the old price. Calling them after commit fixes that timing problem, not the problem of a crash between commit and publication.

```java
package com.example.catalog;

import java.util.Map;

import org.springframework.data.redis.connection.stream.RecordId;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

@Component
public class PriceSignals {
    public static final String CHANNEL = "catalog:cache:invalidate";
    public static final String STREAM = "catalog:price-events";

    private final StringRedisTemplate redis;

    public PriceSignals(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public void invalidateLocalCaches(String sku) {
        redis.convertAndSend(CHANNEL, sku);
    }

    public RecordId appendPrice(String sku, int priceCents, long version) {
        return redis.opsForStream().add(STREAM, Map.of(
                "sku", sku,
                "priceCents", Integer.toString(priceCents),
                "version", Long.toString(version)));
    }
}
```

Use a `RedisMessageListenerContainer` for the subscription. It manages the Redis subscription connection and dispatches incoming messages to a listener. This listener removes only a local cache entry; it does not query PostgreSQL or make another network call. The small `LocalPriceCache` below shows the eviction boundary, not a full cache implementation. In a real application, wire this listener to the cache used by the price read path and give entries a finite time to live.

```java
package com.example.catalog;

import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import org.springframework.stereotype.Component;

@Component
public class LocalPriceCache {
    private final ConcurrentMap<String, Integer> prices = new ConcurrentHashMap<>();

    public Integer get(String sku) {
        return prices.get(sku);
    }

    public void put(String sku, int priceCents) {
        prices.put(sku, priceCents);
    }

    public void evict(String sku) {
        prices.remove(sku);
    }
}
```

```java
package com.example.catalog;

import java.nio.charset.StandardCharsets;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;

@Configuration(proxyBeanMethods = false)
public class CacheSubscription {
    private final LocalPriceCache cache;

    public CacheSubscription(LocalPriceCache cache) {
        this.cache = cache;
    }

    @Bean
    RedisMessageListenerContainer cacheInvalidations(RedisConnectionFactory connections) {
        var container = new RedisMessageListenerContainer();
        container.setConnectionFactory(connections);
        container.addMessageListener(
                (message, pattern) -> cache.evict(
                        new String(message.getBody(), StandardCharsets.UTF_8)),
                new ChannelTopic(PriceSignals.CHANNEL));
        return container;
    }
}
```

For search, provision the group before starting workers. `0-0` starts the group before the first entry so it can process existing history. `$` starts it at the current end, skipping entries already present. `MKSTREAM` creates an empty stream if needed. Run group creation as a provisioning step, not as a command you expect every worker to succeed at during startup.

```bash
redis-cli XGROUP CREATE catalog:price-events search-index 0-0 MKSTREAM
```

Create a projection row per SKU. The catalog assigns a strictly increasing version per SKU; that is a business version, not a Redis stream ID. The worker uses the business version to reject an update that arrives after a newer one.

```sql
CREATE TABLE catalog_search_price (
    sku text PRIMARY KEY,
    price_cents integer NOT NULL,
    version bigint NOT NULL
);
```

Call `readNewBatch` repeatedly from a dedicated worker, not from a request thread. Give each live worker a distinct consumer name, such as its pod name. This method reads new deliveries only; recovering unfinished entries is a separate operation. No surrounding database transaction should defer the commit past `acknowledge`: this example assumes a normal autocommit JDBC connection for its single SQL statement.

```java
package com.example.catalog;

import java.time.Duration;
import java.util.List;

import org.springframework.data.redis.connection.stream.Consumer;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.connection.stream.ReadOffset;
import org.springframework.data.redis.connection.stream.StreamOffset;
import org.springframework.data.redis.connection.stream.StreamReadOptions;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
public class SearchPriceWorker {
    public static final String GROUP = "search-index";

    private final StringRedisTemplate redis;
    private final JdbcTemplate jdbc;

    public SearchPriceWorker(StringRedisTemplate redis, JdbcTemplate jdbc) {
        this.redis = redis;
        this.jdbc = jdbc;
    }

    public int readNewBatch(String consumerName) {
        List<MapRecord<String, String, String>> entries =
                redis.<String, String>opsForStream().read(
                        Consumer.from(GROUP, consumerName),
                        StreamReadOptions.empty().count(16).block(Duration.ofSeconds(2)),
                        StreamOffset.create(PriceSignals.STREAM, ReadOffset.lastConsumed()));
        if (entries == null) {
            return 0;
        }
        for (var entry : entries) {
            applyAndAcknowledge(entry);
        }
        return entries.size();
    }

    public void applyAndAcknowledge(MapRecord<String, String, String> entry) {
        var fields = entry.getValue();
        jdbc.update("""
                INSERT INTO catalog_search_price (sku, price_cents, version)
                VALUES (?, ?, ?)
                ON CONFLICT (sku) DO UPDATE
                SET price_cents = EXCLUDED.price_cents, version = EXCLUDED.version
                WHERE catalog_search_price.version < EXCLUDED.version
                """, fields.get("sku"), Integer.parseInt(fields.get("priceCents")),
                Long.parseLong(fields.get("version")));
        redis.opsForStream().acknowledge(PriceSignals.STREAM, GROUP, entry.getId());
    }
}
```

The `WHERE` clause makes repeating the same update harmless. This property is called **idempotence**: doing the operation again does not change the result. It also makes a late delivery of version `17` harmless after version `18` has committed. A zero-row update in either case still counts as handled. If parsing or SQL execution fails, the exception prevents acknowledgment. Entries later in that batch can also remain unfinished because Redis recorded their delivery before Java began the loop.

```mermaid
flowchart LR
    READ["Read batch"] --> SQL["Version-checked SQL"]
    SQL --> DONE["Commit or no change"]
    DONE --> ACK["Acknowledge entry"]
    SQL --> FAIL["Exception"]
    FAIL --> PENDING["Entry remains pending"]
```
1. **Read batch** gives the worker up to 16 entries and records them as delivered to that worker.
2. **Version-checked SQL** inserts a new SKU or updates a SKU only when its stored version is older.
3. **Commit or no change** means the intended version is stored or the row is already at least that recent. The worker can now **Acknowledge entry**.
4. An **Exception** from SQL skips acknowledgment, so **Entry remains pending**. Recovery, not another read for new work, must revisit it.

**Key points**
- Publish invalidations only after the source commit; use an additional mechanism if publication must survive a crash.
- Assign versions per SKU and apply them in the database, not with a read-then-write check in Java.
- Acknowledge after the effect commits. Reading new entries does not recover earlier failures.

## Under the Hood

At startup, Spring Boot configures a `RedisConnectionFactory` and a `StringRedisTemplate`; with the default Redis client, the factory is a `LettuceConnectionFactory`. Spring creates the `RedisMessageListenerContainer` bean and registers the `ChannelTopic` and its listener. When the container starts as a lifecycle bean, it establishes the subscription and sends `SUBSCRIBE` through a Redis connection it manages. That subscription is independent of a request thread calling the publisher.

At run time, `StringRedisTemplate.convertAndSend` serializes the channel name and the SKU and issues `PUBLISH`. On the Redis server handling publication, Redis looks up the channel's subscriber set and queues a message for each matching client. On the Java side, Lettuce reads and decodes messages using its network event loop, and the listener container dispatches listener work through its task executor. The callback removes a key from a `ConcurrentHashMap`; the thread that handled the original price edit does not wait for that removal.

A `PUBLISH` reply reports a receiver count, not a business outcome. Even if it reports a receiver, the listener can fail to run, or the process can exit before its callback completes. There is no server-side record saying that **Catalog A** evicted `sku-42`, so Redis has nothing to consult on reconnect. A slow subscriber can also accumulate output in Redis's client buffer; if the configured limit is exceeded and Redis disconnects it, the missed messages are not replayed.

The stream path starts with `StringRedisTemplate.opsForStream()` and `StreamOperations.add`. The call becomes `XADD` with the stream key, an auto-generated ID request, and the fields. Redis stores stream entries in compact blocks called **listpacks**, indexed by a radix tree. A **radix tree** locates blocks by shared prefixes in their keys; a **listpack** packs multiple entries into a contiguous block. This layout lets Redis seek to the part of the stream it needs and then walk entries in order rather than storing a separate full object and index entry for every event.

Auto-generated stream IDs have two parts, milliseconds and a sequence number, and increase within a stream. That order is the order in which Redis appended entries, not necessarily the order in which your catalog committed changes or workers finished indexing them. The projection therefore uses `version`, not the stream ID, to decide which price wins.

```mermaid
sequenceDiagram
    participant App as Publisher
    participant Redis as Redis
    participant Worker as Worker
    participant DB as PostgreSQL
    Worker->>Redis: XREADGROUP with block
    App->>Redis: XADD price entry
    Redis-->>App: Return stream ID
    Redis-->>Worker: Deliver and track entry
    Worker->>DB: Insert missing SKU or update if newer
    DB-->>Worker: Autocommit transaction completed
    Worker->>Redis: XACK entry ID
    Redis-->>Worker: Return ack count
```
1. **Worker** calls `StreamOperations.read` with a `Consumer` and `ReadOffset.lastConsumed()`. In this group read, the offset is `>`: request entries not yet delivered to the group. With no new entries, **Redis** holds the request open for the requested block interval rather than making the worker poll in a tight loop.
2. **Publisher** calls `XADD`. **Redis** appends the price entry and returns its stream ID to **Publisher**. That reply confirms the append on the server that handled it, not that **Worker** indexed it or that it is safe across every failover.
3. The append makes a waiting read eligible to complete. Before replying to **Worker**, **Redis** advances the group's last-delivered ID and records the delivery in the **pending entries list**, or PEL. The PEL is bookkeeping for unacknowledged deliveries: it tracks the entry ID, its owner, the last delivery time, and a delivery count. Redis maintains pending indexes for the group and its individual consumers.
4. **Worker** sends the version-checked upsert to **PostgreSQL**. **PostgreSQL** inserts a missing SKU, updates an existing row only if the incoming version is newer, and otherwise leaves the row unchanged. With autocommit, the successful statement completes its transaction before **Worker** proceeds, even if it changes no row.
5. **Worker** calls `acknowledge`, which sends `XACK` with the stream key, group, and ID. **Redis** removes the pending record from the group's and consumer's bookkeeping and returns the number acknowledged. The underlying stream entry remains available to other groups and to range reads.

The reply arrows represent what each client observes, not a promise about which client receives its network response first. Redis stores and updates the stream and its group metadata while executing commands on the server. A blocked stream read does not stop that command processing. The synchronous `readNewBatch` call does, however, occupy a Java worker thread while waiting, and the blocking command occupies its Redis connection while it is outstanding. Budget those resources separately from the HTTP request path.

A crash after delivery but before SQL leaves a pending entry with no projection change. A crash after SQL but before `XACK` leaves a pending entry whose change may already be committed. Redis cannot distinguish those cases because it does not participate in the PostgreSQL transaction. Recovery has to allow the operation to run again; the SQL version check is what makes either case safe.

### See It Yourself

Use a fresh disposable key and leave the entry unacknowledged on purpose. The first read asks for new group deliveries. The second asks for entries already pending for `worker-a`; it does not ask for somebody else's pending entries. The angle bracket is quoted to stop the shell from treating it as redirection.

```bash
redis-cli XGROUP CREATE catalog:trace search-index 0-0 MKSTREAM
redis-cli XADD catalog:trace '*' sku sku-42 priceCents 1299 version 17
redis-cli XREADGROUP GROUP search-index worker-a COUNT 1 STREAMS catalog:trace '>'
redis-cli XPENDING catalog:trace search-index - + 10
redis-cli XREADGROUP GROUP search-index worker-a COUNT 1 STREAMS catalog:trace 0
```

Copy the ID from `XADD` and pass it as the first argument to this shell function. Compare the pending list with the stream before and after acknowledgment.

```bash
ack_trace() {
  redis-cli XACK catalog:trace search-index "$1"
  redis-cli XPENDING catalog:trace search-index
  redis-cli XRANGE catalog:trace - +
}
```

`XPENDING` shows the group has stopped tracking the acknowledged entry. `XRANGE` still finds it. In Java, a breakpoint on the `jdbc.update` line of `applyAndAcknowledge` lets you inspect the pending record before the database statement runs; a breakpoint on `acknowledge` lets you check the database row while the entry is still pending.

**Key points**
- Pub/Sub dispatches live messages; it stores no delivery history for reconnects.
- An `XREADGROUP` read of new entries with `>` and without `NOACK` advances the group's delivery position and records those deliveries as pending before returning them.
- `XACK` clears pending bookkeeping, not the stream entry.
- PostgreSQL commit and Redis acknowledgment are separate operations.

## Design for Disconnects and Backlogs

Recover pending deliveries explicitly. `XPENDING` shows ownership and idle time; `XAUTOCLAIM` transfers sufficiently idle pending entries to another consumer and returns entries to process. **Idle time** here means time since Redis last delivered or claimed the entry, not proof that its current worker has stopped.

```bash
redis-cli XPENDING catalog:price-events search-index - + 10
redis-cli XAUTOCLAIM catalog:price-events search-index worker-recovery 60000 0-0 COUNT 16
```

This claim starts scanning at `0-0` and uses a 60-second minimum idle time as an example, not a universal setting. In an automated recovery loop, pass the returned scan cursor into the next call until it returns `0-0`, then scan again on a later pass. Feed each claimed entry through the same apply-then-acknowledge path as new work. These commands also let an operator inspect and take ownership, but claiming by itself does not run the Java handler.

The wrong recovery strategy is to keep reading `>` and assume abandoned deliveries will reappear. The wrong claim threshold is one shorter than legitimate processing time: with a batch of 16, the last entry is already pending while the first 15 are processed. A database stall can make a healthy worker look idle, and a claim does not stop the original worker. Account for time spent waiting inside the batch as well as SQL latency, and make retries safe even if two workers overlap.

The most damaging shortcut is to acknowledge first. Compare the call order in these two versions; both fit inside a handler with an `entry`, a `redis` template, and the projection `worker`.

```java
package com.example.catalog;

import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.core.StringRedisTemplate;

public final class AckOrderExamples {
    private AckOrderExamples() {
    }

    public static void wrong(StringRedisTemplate redis, SearchPriceWorker worker,
                             MapRecord<String, String, String> entry) {
        redis.opsForStream().acknowledge(
                PriceSignals.STREAM, SearchPriceWorker.GROUP, entry.getId()); // Clears recovery first.
        worker.applyAndAcknowledge(entry);
    }

    public static void right(SearchPriceWorker worker,
                             MapRecord<String, String, String> entry) {
        worker.applyAndAcknowledge(entry); // SQL completes before acknowledgment.
    }
}
```

```mermaid
flowchart LR
    PENDING["Pending deliveries"] --> CLAIM["Run XAUTOCLAIM with minimum idle time"]
    CLAIM -->|Not idle enough| WAIT["Leave with owner"]
    CLAIM -->|Deleted payload reported| LOST["Replay or rebuild"]
    CLAIM -->|Claimed with payload| RETRY["Retry handler"]
    RETRY --> RESULT{"Processing result"}
    RESULT -->|Success| ACK["Acknowledge"]
    RESULT -->|Transient failure| LATER["Retry later"]
    RESULT -->|Permanent failure| QUAR["Quarantine then acknowledge"]
```
1. **Run XAUTOCLAIM with minimum idle time** scans pending deliveries. Redis leaves retained entries that are not idle enough with their current owners. Entries already acknowledged are no longer pending.
2. If Redis encounters a pending ID whose payload was deleted, it removes the stale pending reference and reports the ID separately. **Replay or rebuild** from another source; there is no payload for the handler to retry.
3. For each claimed entry returned with a payload, **Retry handler** runs the normal processing path. The claim changed ownership but did not cancel work still running on the old owner.
4. On **Success**, **Acknowledge** clears the pending record. On **Transient failure**, **Retry later** leaves the record pending for a later recovery pass.
5. On **Permanent failure**, **Quarantine then acknowledge** saves the failed event and its error durably before clearing the pending record.

A quarantine write and acknowledgment can also fail between operations. Key the quarantine record by stream and original entry ID so repeating the move does not create duplicate records. Treat a dependency outage differently from bad input: if PostgreSQL is unavailable, slow down recovery and restore the dependency rather than quarantining every valid price that arrives.

Retention is a capacity decision. Keeping entries forever grows the stream; retaining too little can remove the payload before a lagging group or recovery worker reads it. For example, Redis's default `KEEPREF` trim behavior can remove an entry while leaving its pending reference. Seeing an ID in `XPENDING` is not proof the payload still exists. If trimming overtakes a group, claiming work is no longer enough: rebuild the affected projection from the source of truth or use another retained copy.

```bash
redis-cli XINFO GROUPS catalog:price-events
redis-cli XLEN catalog:price-events
redis-cli XPENDING catalog:price-events search-index - + 10
```

Watch group **lag**, the entries estimated not yet delivered, separately from **pending**, the entries delivered but not acknowledged. Rising lag can mean producers are outpacing readers; rising pending can mean workers are reading faster than they can commit, or repeatedly failing. Track the age of the oldest unfinished work as well. A flat count can hide one entry that has been stuck for hours.

Pub/Sub has a different load failure: increasing the number of subscribers increases the number of copies Redis must send. A slow Java callback executor can accumulate work even when the Redis connection remains healthy. Keep callbacks short, configure the executor deliberately, and monitor disconnects and dispatch delay. Give entries a finite lifetime or provide another recovery mechanism that works even if the subscriber stays connected. Clearing the cache after resubscribing can speed recovery from a disconnect, but does not cover callback failures on a healthy connection. Do not retry a failed local eviction by assuming Redis remembers the message.

**Key points**
- Use both a new-delivery loop and a pending-recovery loop.
- Claiming after an idle threshold does not prove the old worker stopped.
- Size retention for the oldest work you still need to replay, not just the usual processing rate.
- Monitor subscriber disconnects for Pub/Sub; monitor lag, pending work, and age for Streams.

## What Pub/Sub and Streams Are NOT

```mermaid
flowchart LR
    CHANGE["Committed price"] --> GAP["Publication gap"]
    GAP -->|Process exits before send| LOST["Change left unpublished"]
    GAP -->|PUBLISH| SIGNAL["Live channel signal"]
    GAP -->|XADD| ENTRY["Stored stream entry"]
    SIGNAL -->|If received and handled| CACHE["Independent local cache"]
    ENTRY --> CONSUMER["Consumer effect"]
    CONSUMER --> ACK["Separate group acknowledgment"]
```
1. **Committed price** exists in PostgreSQL before anything is sent to Redis. In the **Publication gap**, the process can exit before sending the change.
2. `PUBLISH` sends a **Live channel signal**; `XADD` appends a **Stored stream entry**. Neither command performs the other.
3. For stream work, **Consumer effect** updates the projection and **Separate group acknowledgment** clears the pending record later. A crash between the two can cause a repeated effect attempt.
4. The **Independent local cache** can keep an old value when it misses the signal or when a concurrent read refills it with an old value. There is no Redis Pub/Sub acknowledgment for the eviction.

### Not an Atomic Database-to-Redis Write

Putting `XADD` after a database update does not make the two writes atomic. If the application exits after PostgreSQL commits but before Redis sees the append, the price changed and no worker knows about it. A lost reply creates the opposite uncertainty: the append may have succeeded even though the caller thinks it failed.

A **transactional outbox** is a table of messages to be sent, written in the same database transaction as the business change. A relay reads those rows, appends the messages to Redis, and records progress after it gets a reply. A relay crash after append may cause a duplicate append, so the event needs a stable identity or business version. The outbox costs database writes, cleanup, and a relay to operate. Use it for the search projection if every committed price change must be recoverable; it may not be worth the cost for a cache with a short expiry.

### Not Exactly-Once Side Effects

`XACK` cannot tell whether the worker updated PostgreSQL. Likewise, a committed PostgreSQL update cannot clear a Redis pending entry. The worker shown here can make repeated attempts without corrupting its projection, but an arbitrary side effect, such as billing a customer, needs its own deduplication contract. A Redis consumer group does not supply that contract.

Retained also does not mean indestructible. Stream entries are Redis data, subject to deletion, trimming, persistence configuration, and what survives a failover. An append reply does not by itself prove the entry made it to durable storage. If losing the retained entry matters, define the recovery source and test the failure conditions against your actual Redis deployment.

### Not a Cache Consistency Protocol

An invalidation is not proof that every reader sees version `18`. Even with a healthy subscriber, a request can read version `17` just before the commit, get delayed, and write it into the local cache after the invalidation arrives. A finite lifetime bounds how long that particular stale fill can remain after insertion; it does not prevent the race.

If a price must be current at the moment you accept an order, validate it against the authoritative store on that write path. Use Pub/Sub to make cached browsing prices converge faster, not to make a correctness promise the cache cannot keep.

**Key points**
- A transactional outbox closes the database-to-publication crash gap, but its relay can still publish twice.
- Acknowledgments are not exactly-once execution and do not make stream data indestructible.
- Cache eviction is an instruction to discard a value, not proof that a reader saw a fresh one.

## Putting It All Together

For this catalog, keep the two contracts visible in design and operations. On the cache side, send the SKU on `catalog:cache:invalidate` after commit, evict locally on each connected instance, and set an expiry based on how long browsing can tolerate an old price. On the search side, make the committed price change recoverable through an outbox, then append its versioned event to `catalog:price-events`. The search worker keeps reading new work and separately recovers abandoned work.

```mermaid
flowchart LR
    COMMIT["Catalog commit"] --> NOTICE["Cache signal"]
    NOTICE --> EVICT["Local eviction"]
    COMMIT --> OUTBOX["Outbox row"]
    OUTBOX --> RELAY["Relay"]
    RELAY --> STREAM["Price stream"]
    STREAM --> APPLY["Versioned projection"]
    APPLY --> ACK["Group acknowledgment"]
```
1. **Catalog commit** makes the new price authoritative. Only after it succeeds does the application send **Cache signal**.
2. **Cache signal** prompts each connected listener to perform **Local eviction**. A missed signal falls back to the cache's expiry or reconnect policy.
3. **Catalog commit** also makes **Outbox row** visible because the price and the outbox row were written in the same database transaction.
4. **Relay** reads **Outbox row** and appends its price version to **Price stream**. Retrying publication can append the same business version again.
5. The search group reads **Price stream**, and its worker updates **Versioned projection** without allowing an older price to overwrite a newer one.
6. After **Versioned projection** commits or needs no change, **Group acknowledgment** clears the pending record. Unacknowledged entries go through recovery instead.

Before shipping, exercise the failures the design claims to handle. Disconnect one catalog subscriber, change the price, reconnect it, and verify that expiry or reconnect handling removes the stale entry without replay. Stop an index worker after delivery and verify that a different consumer claims the entry. Then stop a worker after SQL but before acknowledgment and verify that retrying produces no additional projection change. Finally, deliver version `18` before `17` and confirm the stored row stays at `18`.

You do not always need both mechanisms. If cache expiry alone meets the freshness requirement, Pub/Sub adds a connection and another operational path for little gain. If the projection can be rebuilt on schedule and delay is acceptable, a periodic rebuild may be easier than operating a stream and its recovery loop. Choose based on what must happen during a disconnect, not on how quickly the happy-path demo runs.

**Key points**
- Match the mechanism to the failure you must survive, not just the normal message flow.
- Use live notifications for recoverable cache staleness and retained work for recoverable processing.
- Test disconnects, abandoned work, duplicate delivery, and out-of-order completion before relying on either path.
