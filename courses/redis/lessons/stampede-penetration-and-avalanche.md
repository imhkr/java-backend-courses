# Stampede, Penetration and Avalanche

At 09:00, a promotion brings shoppers to `GET /products/42`. The first request after the Redis entry expires asks PostgreSQL for the product. So do the next 79 requests: all 79 read Redis before any request repopulated the key. The database runs 80 queries to produce one answer.

Then a client starts requesting product IDs that do not exist. Each lookup returns `404`, but the application only caches products it finds. Redis cannot tell the next caller that PostgreSQL already checked that ID. When the client sends a different ID each time, there is no previous answer to reuse anyway.

At 09:10, thousands of entries written by a warm-up job reach the end of their ten-minute lifetime together. This time the requests are for different products. Even if the application allows only one database lookup per product, PostgreSQL still has to handle a wave of distinct lookups.

After the fix, requests for product `42` that join the same in-flight lookup share its result. That sharing is local to the `ProductLookup` bean. Repeated requests for the same missing product get a short-lived cached answer. Entries written together expire at different times, and a separate limit caps how many lookups each process can send to PostgreSQL at once.

**A cache stampede is concurrent reloading of one missing entry, cache penetration is repeated access to data that does not exist in the source, and a cache avalanche is a broad loss of usable cached answers that sends many lookups to the source at once.**

## Three Miss Patterns, Three Defenses

A *cache hit* means the cache has an answer you can use. A *cache miss* means it does not. In *cache-aside*, your application checks Redis, loads from PostgreSQL on a miss, and writes the answer back to Redis. The database is the source of truth; Redis holds copies the application can discard and rebuild.

```mermaid
flowchart TD
    M["Database reads rise"] --> H["One popular key misses"]
    M --> N["Unknown IDs miss"]
    M --> W["Many keys miss together"]
    H --> C["Share the reload"]
    N --> A["Cache confirmed absence"]
    W --> S["Spread expiry and cap loads"]
```

1. **Database reads rise** is the symptom. Before changing expiration or buying database capacity, check which requests are reaching PostgreSQL.
2. **One popular key misses** indicates a possible stampede. **Share the reload** lets one request fetch the answer while the others wait for it.
3. **Unknown IDs miss** indicates penetration. **Cache confirmed absence** helps if the same IDs recur. If each ID is new, nothing has been cached for it; you need to limit the incoming traffic or the database work it causes.
4. **Many keys miss together** indicates an avalanche. **Spread expiry and cap loads** tackles both the timing of predictable misses and the amount of work the database accepts when misses still cluster.

The lifetime of a cached answer is its *time to live*, or TTL. When it expires, Redis no longer serves the entry. *Jitter* is a random adjustment to a TTL. If Redis may serve an answer for at most five minutes after the cache write, choose an independent TTL between 240 and 300 seconds on each write. Adding jitter above 300 seconds would exceed that limit. If the five-minute budget starts at the database read, subtract the time already spent before writing the answer to Redis.

A cached answer that says “this product does not exist” is a *negative cache entry*. It is a hit, not a miss. Give it a shorter TTL than a product record: if product `42` is created one second after you cache its absence, callers can get a stale `404` until that entry expires or is cleared. Only a successful database query that returns no row can establish absence. A timeout tells you nothing about whether the row exists.

The patterns overlap. When Redis becomes unavailable, requests for one popular product can stampede while unrelated products also miss. Sharing a lookup for product `42` does nothing for product `43`. That is why the example uses both a per-key map that combines duplicate work and a separate limit on all database loads.

**Key points**
- Share work for one hot key; spread expiry across different keys.
- Cache confirmed absence, never a failed lookup.
- Put a limit on database loads even when Redis is healthy.

## Build the Product Lookup

Use a Spring Boot web application with `spring-boot-starter-webmvc`, `spring-boot-starter-data-redis`, `spring-boot-starter-jdbc`, and the PostgreSQL JDBC driver at runtime. The example assumes one public catalog: product ID alone determines the answer. `ProductLookup` returns `Optional.empty()` for a confirmed missing row; the HTTP endpoint turns that into `404`.

```sql
CREATE TABLE products (
    id bigint PRIMARY KEY CHECK (id > 0),
    name text NOT NULL
);

INSERT INTO products (id, name) VALUES (42, 'Travel mug');
```

The database adapter queries the primary key. Its return value represents “row” or “no row”; a query failure propagates as an exception. That distinction is the basis for safe negative caching.

```java
package com.example.catalog;

import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

@Repository
public class ProductStore {

    private final JdbcTemplate jdbc;

    public ProductStore(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<String> findName(long productId) {
        return jdbc.query(
                "select name from products where id = ?",
                (row, rowNumber) -> row.getString("name"),
                productId).stream().findFirst();
    }
}
```

Here is the tempting first version. It returns correct answers when the dependencies are healthy, but a miss makes each caller independently decide to query PostgreSQL. Notice also that a missing row never gets written, and every cached product receives the same TTL.

```java
package com.example.catalog;

import java.time.Duration;
import java.util.Optional;
import org.springframework.data.redis.core.StringRedisTemplate;

public final class NaiveProductLookup {

    private final StringRedisTemplate redis;
    private final ProductStore store;

    public NaiveProductLookup(StringRedisTemplate redis, ProductStore store) {
        this.redis = redis;
        this.store = store;
    }

    public Optional<String> findName(long productId) {
        String key = "catalog:product:v1:" + productId;
        String cached = redis.opsForValue().get(key);
        if (cached != null) {
            return Optional.of(cached);
        }

        Optional<String> name = store.findName(productId); // Every miss loads.
        name.ifPresent(value ->
                redis.opsForValue().set(key, value, Duration.ofMinutes(5)));
        return name;
    }
}
```

In the revised version, a lookup already in progress is called a *flight*. The first caller to register a flight for a product is its leader. Later callers for that product wait on the same `CompletableFuture`, a Java object that can hold a result or a failure when the work finishes. There is no background executor here: the leader uses its own request thread.

A `Semaphore` holds a fixed number of permits. A leader must take one before using PostgreSQL. `tryAcquire()` rejects immediately when there is no permit instead of turning the JDBC connection pool into a waiting room for arbitrarily many cache misses.

```mermaid
flowchart TD
    R["Read Redis"] -->|Usable cached answer| H["Return name or absence"]
    R -->|Miss, unusable value, or Redis access error| F["Find or register flight"]
    F -->|Existing flight| W["Wait with deadline"]
    F -->|New flight| D["Read Redis again"]
    D -->|Usable cached answer| P["Publish result"]
    D -->|Miss, unusable value, or Redis access error| B["Try database permit"]
    B -->|No permit| J["Publish overload error"]
    B -->|Permit acquired| L["Load from PostgreSQL"]
    L -->|Query succeeds| C["Try caching answer"]
    L -->|Query fails| E["Publish query error"]
    C --> P
```

1. **Read Redis** checks for an answer. A usable cached entry goes straight to **Return name or absence**. A missing key, an unrecognized value, or a Redis `DataAccessException` goes to **Find or register flight**, where callers compete for one slot for that product.
2. An **Existing flight** goes to **Wait with deadline**. The follower gets the leader’s result or failure if it arrives in time. A follower that times out gives up without canceling shared work or starting another query.
3. A **New flight** goes to **Read Redis again**. A previous leader or another application instance may have filled the entry since this caller’s first read. If the second read finds a usable answer, **Publish result** delivers it to the followers without a database query.
4. A second miss or Redis error goes to **Try database permit**. **No permit** leads to **Publish overload error**. **Permit acquired** leads to **Load from PostgreSQL**; the permit is returned when the query call exits.
5. **Query succeeds** leads to **Try caching answer** using a TTL suited to the result. Then **Publish result** delivers the database answer even if a Redis write failed. **Query fails** leads to **Publish query error** with nothing written to Redis. A finished flight is removed on either path.

Redis values use an explicit encoding. `missing` means the database found no row; `name:` followed by text means it found a name. A product named `missing` is stored as `name:missing`. The `v2` in the key keeps the new encoding separate from the first version’s plain strings.

```java
package com.example.catalog;

import java.time.Duration;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.springframework.dao.DataAccessException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

@Service
public final class ProductLookup {

    private static final String MISSING = "missing";
    private static final String NAME_PREFIX = "name:";

    private final StringRedisTemplate redis;
    private final ProductStore store;
    private final Semaphore databaseLoads = new Semaphore(8);
    private final ConcurrentHashMap<Long, CompletableFuture<Optional<String>>>
            flights = new ConcurrentHashMap<>();

    public ProductLookup(StringRedisTemplate redis, ProductStore store) {
        this.redis = redis;
        this.store = store;
    }

    public Optional<String> findName(long productId) {
        String key = "catalog:product:v2:" + productId;
        String cached = read(key);
        if (cached != null) {
            return decode(cached);
        }

        var mine = new CompletableFuture<Optional<String>>();
        var existing = flights.putIfAbsent(productId, mine);
        if (existing != null) {
            return await(existing);
        }

        try {
            String secondRead = read(key); // Close the gap after the first miss.
            Optional<String> answer;
            if (secondRead != null) {
                answer = decode(secondRead);
            } else {
                answer = load(productId);
                write(key, answer);
            }
            mine.complete(answer);
            return answer;
        } catch (RuntimeException | Error failure) {
            mine.completeExceptionally(failure);
            throw failure;
        } finally {
            flights.remove(productId, mine);
        }
    }

    private Optional<String> load(long productId) {
        if (!databaseLoads.tryAcquire()) { // Reject instead of queueing a load.
            throw new Unavailable("Catalog load limit reached");
        }
        try {
            return store.findName(productId);
        } finally {
            databaseLoads.release();
        }
    }

    private String read(String key) {
        try {
            String value = redis.opsForValue().get(key);
            if (MISSING.equals(value)
                    || (value != null && value.startsWith(NAME_PREFIX))) {
                return value;
            }
            return null;
        } catch (DataAccessException failure) {
            return null;
        }
    }

    private void write(String key, Optional<String> answer) {
        long seconds = answer.isPresent()
                ? ThreadLocalRandom.current().nextLong(240, 301)
                : ThreadLocalRandom.current().nextLong(10, 16);
        String value = answer.map(name -> NAME_PREFIX + name).orElse(MISSING);
        try {
            redis.opsForValue().set(key, value, Duration.ofSeconds(seconds));
        } catch (DataAccessException failure) {
            // A cache write failure does not invalidate the database answer.
        }
    }

    private static Optional<String> decode(String cached) {
        return MISSING.equals(cached)
                ? Optional.empty()
                : Optional.of(cached.substring(NAME_PREFIX.length()));
    }

    private static Optional<String> await(
            CompletableFuture<Optional<String>> flight) {
        try {
            return flight.get(300, TimeUnit.MILLISECONDS);
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw new Unavailable("Catalog wait interrupted", failure);
        } catch (TimeoutException failure) {
            throw new Unavailable("Catalog wait timed out", failure);
        } catch (ExecutionException failure) {
            Throwable cause = failure.getCause();
            if (cause instanceof RuntimeException runtimeFailure) {
                throw runtimeFailure;
            }
            if (cause instanceof Error error) {
                throw error;
            }
            throw new IllegalStateException("Unexpected catalog failure", cause);
        }
    }

    public static final class Unavailable extends RuntimeException {

        public Unavailable(String message) {
            super(message);
        }

        public Unavailable(String message, Throwable cause) {
            super(message, cause);
        }
    }
}
```

The endpoint rejects impossible IDs before touching either dependency. That is cheap input validation, not proof that a positive ID exists. An overload rejection, timed-out follower, or failed database read must not be presented as `404`.

```java
package com.example.catalog;

import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public final class ProductController {

    private final ProductLookup lookup;

    public ProductController(ProductLookup lookup) {
        this.lookup = lookup;
    }

    @GetMapping("/products/{id}")
    public ResponseEntity<Product> find(@PathVariable("id") long productId) {
        if (productId <= 0) {
            return ResponseEntity.badRequest().build();
        }

        try {
            return lookup.findName(productId)
                    .map(name -> ResponseEntity.ok(new Product(productId, name)))
                    .orElseGet(() -> ResponseEntity.notFound().build());
        } catch (ProductLookup.Unavailable | DataAccessException failure) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
        }
    }

    public record Product(long id, String name) {}
}
```

Place your Boot application class in `com.example.catalog` or a parent package so it discovers the endpoint, lookup, and store. These Redis timeouts are example values, not suggested defaults for every network.

```yaml
# application.yml
spring:
  data:
    redis:
      host: localhost
      port: 6379
      connect-timeout: 100ms
      timeout: 75ms
```

The follower’s 300-millisecond timed wait starts in `flight.get(300, TimeUnit.MILLISECONDS)`, after its first Redis read and after it obtains the existing future from the map. It is not an end-to-end request deadline and does not bound the leader’s JDBC call. The permit count of eight is an example too. Budget it against measured database capacity, other database users, and the maximum number of application instances.

**Key points**
- Cache a name and confirmed absence as distinct values.
- Recheck Redis after winning the flight; another caller may have filled it.
- Complete the shared future on success and failure, then remove it.
- Return `503` when you cannot obtain an answer, not `404`.

## Under the Hood

At startup, Spring Boot wires `StringRedisTemplate` to a Redis connection factory. With the Redis starter’s default client, that factory is `LettuceConnectionFactory`. Spring injects the template and the JDBC-backed `ProductStore` into one `ProductLookup` bean for the application context. The map and semaphore live on that object. They start empty and full, respectively: eight database permits, no flights. Neither is stored in Redis or shared with another process.

The diagram follows a cold read in one process. `Leader` and `Follower` are two HTTP request threads. `Flight` is the map slot and its shared future, not a third thread.

```mermaid
sequenceDiagram
    participant L as Leader
    participant R as Redis
    participant F as Flight
    participant W as Follower
    participant P as Postgres
    L->>R: GET catalog:product:v2:42
    R-->>L: No entry
    L->>F: Register future
    L->>R: GET catalog:product:v2:42
    R-->>L: No entry
    L->>P: Query product 42
    W->>R: GET catalog:product:v2:42
    R-->>W: No entry
    W->>F: Join future
    P-->>L: Travel mug
    L->>R: SET name with TTL
    R-->>L: Write acknowledged
    L->>F: Complete future
    F-->>W: Travel mug
    L->>F: Remove map entry
```

1. **Leader** calls **Redis** with `GET catalog:product:v2:42`. **Redis** replies **No entry**, so the request cannot return a cached answer.
2. **Leader** calls **Register future** on **Flight**. `ConcurrentHashMap.putIfAbsent` atomically installs a future if no caller has already installed one for that product.
3. **Leader** repeats `GET catalog:product:v2:42` after winning the slot. **Redis** still replies **No entry**. The second read makes the decision to load based on a fresh cache check.
4. **Leader** takes a permit and sends **Query product 42** to **Postgres**. The JDBC call runs on the leader’s request thread.
5. While the query is running, **Follower** sends `GET catalog:product:v2:42` to **Redis** and receives **No entry**. **Join future** finds **Flight** already registered, so the follower waits instead of taking a permit or issuing a query.
6. **Postgres** returns **Travel mug** to **Leader**. The query exits and returns the permit. **Leader** sends **SET name with TTL** to **Redis**, which replies **Write acknowledged**. The new answer can now serve requests that have not yet reached the map.
7. **Leader** calls **Complete future** on **Flight**. **Flight** makes **Travel mug** available to **Follower**. Finally, **Leader** calls **Remove map entry** so a future miss can start new work. A follower that already holds the completed future can read it even after removal.

A call to `redis.opsForValue().get(key)` uses the template’s string serialization for the key. Lettuce sends a Redis `GET` over a connection, and its network I/O runs on Netty event-loop threads. The synchronous template caller waits for the reply. Redis checks whether the key is logically expired before serving its value: an expired entry does not become readable just because the server has not yet cleaned it from memory. An absent value comes back through the template as `null`; the string `missing` is an ordinary non-null value.

The map closes one race, not every race. Without the second Redis read, a caller can observe a miss, pause, and resume after an earlier caller has written the entry and removed its flight. It would win a fresh map slot and query needlessly. The recheck avoids another query if it can still read the newly cached answer. A second Java process can still run the same sequence concurrently, because its `putIfAbsent` acts on a different map.

On a database load, `JdbcTemplate` works with a JDBC connection from the configured `DataSource`. It binds the product ID to a prepared statement, executes it, and maps the result row if one exists. The database permit covers the call to `ProductStore`, including any time spent acquiring a connection, not the later Redis write. A failed query completes the future exceptionally so followers do not need to wait for their own deadlines to discover that the load failed.

The write uses one Redis `SET` with an expiration rather than a `SET` followed by a separate `EXPIRE`. If the client stopped between two separate commands, it could leave a value with no TTL. Even with a single command, a client timeout does not tell you whether Redis applied the write before the reply was lost. The current response can still use the database answer; the next request reads Redis again.

### See It Yourself

After creating the table and starting the application, try these commands against a **local development** Redis instance. Key deletion here is a way to force a miss for the demo. `TTL` reports seconds remaining, `-2` for an absent key, and `-1` for a key with no expiry.

```bash
redis-cli DEL catalog:product:v2:42 catalog:product:v2:999999

curl -i http://localhost:8080/products/42
redis-cli GET catalog:product:v2:42
redis-cli TTL catalog:product:v2:42

curl -i http://localhost:8080/products/999999
redis-cli GET catalog:product:v2:999999
redis-cli TTL catalog:product:v2:999999
```

Expect `name:Travel mug` for `42` and `missing` for `999999`, assuming there is no row with the latter ID. Run the second request for `999999` again before expiry. It should still return `404`, but a breakpoint at `ProductStore.findName` should not fire. For a concurrent test, delete `42` again, then send overlapping requests. Use a thread-only breakpoint at the database call to hold the leader briefly and inspect `flights` from a follower. If you hold the leader long enough for the follower’s 300-millisecond timed `get` to expire, the follower returns `503`; it does not start a second query.

**Key points**
- Redis I/O runs on client event-loop threads; the synchronous caller still waits.
- A flight shares a result within one Java process, not across the fleet.
- A single `SET` with expiration writes both the answer and its TTL.

## Protect the Database Under Load

Preparing for failure means deciding what happens when PostgreSQL cannot answer every caller. A connection pool limits checked-out connections; it does not decide which requests deserve to wait. The semaphore makes that decision before the database call. It bounds active catalog loads, but it does not bound the total number of HTTP requests or the number of followers waiting on a popular key.

```mermaid
flowchart TD
    A["Catalog requests arrive"] --> H["Redis hit returns early"]
    A --> M["Miss or cache error"]
    M --> F["Same key joins flight"]
    M --> L["New load needs permit"]
    L --> P["Permit available: query"]
    L --> S["No permit: return 503"]
    F --> T["Follower deadline caps wait"]
```

1. **Catalog requests arrive** from shoppers and automated clients. **Redis hit returns early** without consuming a database permit, even if all permits are busy.
2. **Miss or cache error** can lead to the database, so it enters the protected path. **Same key joins flight** shares an existing local load rather than making the load count grow with repeated requests for one ID.
3. **New load needs permit** takes the next admission decision. **Permit available: query** sends one lookup to PostgreSQL. **No permit: return 503** sheds work while the service still has a chance to recover.
4. **Follower deadline caps wait** limits how long a request waits for shared work. It does not cancel the leader or provide a limit on how many requests can join at once.

Eight permits across ten instances allow up to 80 simultaneous catalog load calls, assuming one lookup bean per instance. Scaling to 20 instances doubles that ceiling. Count the fleet rather than the JVM, reserve capacity for writes and other endpoints, and bound connection acquisition and database query time separately. A slow query can occupy a permit long after every follower has timed out. Do not turn a `503` into an immediate retry loop: that brings the rejected work back before capacity has recovered.

Jitter helps with synchronized expiry. It does not help when Redis is unreachable or when a deployment starts using an empty key namespace. On an outage the code tries Redis before it can fall back; on a new flight it tries twice. Track Redis errors separately from normal misses and bound the wait on those calls. If outages make repeated cache timeouts costly, a *circuit breaker* can temporarily bypass Redis after persistent failures. Keep the database limit in force while bypassing Redis.

Negative caching only pays for repeated IDs. A client generating unique positive IDs causes lookups and creates short-lived entries that take memory but may never be read again. Apply a request rate limit to the offending traffic where you can identify it. If measurement shows that the negative entries rarely hit, consider disabling negative caching for that path rather than storing a key for each failed probe. Keep input validation and the database limit either way.

Watch positive hits, negative hits, ordinary misses, and cache errors separately. Track database load attempts, rejected permits, follower timeouts, and database latency. A high overall hit rate can hide a flood of negative hits or a costly stream of distinct misses. Do not make raw product IDs metric labels: the label set would grow with every distinct ID. Use sampled logs or traces to identify whether a few hot keys or many different keys explain the load.

**Key points**
- Budget database permits across the fleet, not just one process.
- TTL jitter spreads expiry; it cannot spread a cache outage.
- Bound dependency waits and incoming work separately from database concurrency.
- Measure positive hits, negative hits, misses, and errors separately.

## What These Cache Defenses Are NOT

```mermaid
flowchart TD
    D["Cache miss defenses"] --> L["Not a fleet-wide lock"]
    D --> A["Not proof of absence forever"]
    D --> R["Not a database recovery plan"]
```

1. **Cache miss defenses** change when the application loads from PostgreSQL and how much work it sends there.
2. **Not a fleet-wide lock** means an in-memory flight can merge calls inside one process, but not across replicas.
3. **Not proof of absence forever** means a negative answer represents an earlier successful lookup. A later write can change the answer.
4. **Not a database recovery plan** means limiting cache misses helps preserve capacity but cannot restore a failing database.

### Not a Fleet-Wide Lock

With six instances serving a hot key, there may be six leaders. That may be acceptable: six lookups after expiry can be far cheaper than making the fleet coordinate each refresh. Measure before introducing shared coordination. Cross-process ownership adds its own timeout and failure cases, including what a waiting caller does if the owner stops before filling the cache.

### Not Proof of Absence Forever

Suppose the first read for `42` finds no row, then another request creates it. A cached `missing` entry can keep producing `404`s until its TTL expires, unless it is removed sooner by invalidation, eviction, or another cache operation. Even deleting the key after commit has a race: a concurrent reader might have obtained the old answer and only write it to Redis after that deletion. If the endpoint must immediately see a new product, do not depend on this cache to provide that guarantee. Use the authoritative read path where that guarantee matters.

### Not a Database Recovery Plan

When the database fails, the load limit reduces the work sent to it; the limit does not make a failed query succeed. Some businesses can serve an older catalog answer during an outage. That is a separate freshness decision: you must retain the old answer, record its age, and decide when serving it is worse than returning `503`. The implementation here does not serve expired answers. Do not copy a stale-answer policy from product names to data such as checkout prices without checking what a wrong answer costs.

**Key points**
- Local sharing reduces duplicate work without providing global ownership.
- A cached `404` can go stale just like a cached `200`.
- Serving stale data requires an explicit policy, not just a longer TTL.

## Putting It All Together

Choose the defense by asking what is reaching PostgreSQL and why. Test both a hot key and a burst across many keys: a system that handles one well may still fail on the other.

```mermaid
flowchart TD
    S["Inspect database load"] --> H["Same existing product repeats"]
    S --> N["Requests target missing products"]
    S --> W["Many products reload together"]
    H --> F["Verify one local flight"]
    N --> C["Verify negative hits and distinct-miss admission"]
    W --> G["Verify jitter and load cap"]
```

1. **Inspect database load** by starting with query volume, cache outcomes, and the distribution of requested IDs. A single event can expose several patterns.
2. **Same existing product repeats** after expiry: **Verify one local flight** by forcing a miss and observing overlapping calls within one process. Confirm followers do not issue their own queries when they time out.
3. When **Requests target missing products**, **Verify negative hits and distinct-miss admission** separately. Repeat the same missing ID within its negative TTL and check that the database is queried only once. Then hold eight loads for distinct uncached IDs open and verify that a ninth distinct miss gets `503`. This tests concurrent load admission, not a request-rate limit.
4. **Many products reload together**: **Verify jitter and load cap** by seeding a batch of entries and checking that their TTLs vary. Then test an empty or unavailable Redis separately: the database load cap must still hold when jitter offers no protection.

Finally, force a database failure during a cache miss. The leader and its waiting followers should fail without writing `missing`. Restore the database and verify that a new request can load the product. This checks two properties that a successful request cannot prove: errors do not become cached answers, and a failed flight does not prevent recovery.

**Key points**
- Test one hot key, repeated absence, distinct misses, and Redis failure separately.
- Verify the number of database loads and the HTTP responses under contention.
- Cache answers you know; reject work you cannot safely perform.
