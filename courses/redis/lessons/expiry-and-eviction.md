# Expiry and Eviction

A Java catalog service caches product cards in Redis. When someone opens product `42`, the service checks Redis before querying PostgreSQL. A **cache hit** means Redis has the card; a **cache miss** means the service must get it from PostgreSQL, which holds the authoritative copy.

The team first stores cards without a deadline. Then a merchant changes a product title, and the storefront keeps showing the old title. The team gives each card a **time to live**, or **TTL**: the amount of time Redis should keep treating the card as valid.

That fixes one problem. During a promotion, traffic touches thousands of products in less than a minute. Even with a five-minute TTL, all those cards can be valid at once. A deadline limits how long a card can be served; it does not limit how much memory the cards use in the meantime.

The team gives Redis a memory budget and chooses what Redis may discard to stay within it. Now a miss can mean the card was never cached, its deadline passed, or Redis discarded it early. The Java service handles all three the same way: it reads PostgreSQL.

**Expiry makes a Redis key unavailable when its deadline passes; eviction removes an eligible key to reclaim memory under a configured limit. Eviction can remove a key before its deadline or, under an allkeys policy, when it has no deadline at all.**

## Two Rules for Keeping a Key

Start with two questions: “How long can I serve this card?” and “What can I afford to keep?” The first answer belongs to the key. The second belongs to the Redis instance, the running Redis server that holds the key.

Suppose you cache product `42` at noon with a TTL of 300 seconds. Once the deadline at 12:05 passes, Redis must not serve that copy on a subsequent `GET` from the primary, the server that accepts writes. A read at 12:03 does not restart the timer. If the instance needs memory at 12:02, however, the configured eviction policy may remove the card while it is still valid.

```mermaid
flowchart TD
    Card["Product 42 is cached with a deadline"] --> Removed["Has Redis already removed the key?"]
    Removed -->|"Yes"| Miss["GET returns no value"]
    Removed -->|"No"| Deadline["Has its deadline passed?"]
    Deadline -->|"Yes"| Expiry["GET treats the key as expired"]
    Expiry --> Miss
    Deadline -->|"No"| Hit["GET returns the card"]
```
1. **Product 42 is cached with a deadline** starts with the original write. Assume the server clock stays on track and nothing explicitly deletes or replaces the card. The diagram describes a later read on the primary, not a deletion schedule.
2. If Redis has already removed the key, **GET returns no value**. The read cannot tell whether eviction or expiry cleanup removed it.
3. If the key is still present, **Has its deadline passed?** determines whether it can be served. If **Yes**, **GET treats the key as expired** and returns no value. If **No**, **GET returns the card**.

You can inspect a key’s lifetime with `TTL`, which reports in seconds, or `PTTL`, which reports in milliseconds. Both use `-1` to mean the key exists without a deadline and `-2` to mean the key does not exist. A `-2` does not tell you why the key is absent. The key could have expired, been evicted, been explicitly deleted, or never been written.

```bash
redis-cli SET catalog:card:42 "Desk lamp" EX 300  # Set value and TTL together.
redis-cli TTL catalog:card:42
redis-cli PTTL catalog:card:42

redis-cli SET catalog:card:43 "Floor lamp"
redis-cli TTL catalog:card:43                    # -1: no deadline.
redis-cli DEL catalog:card:43
redis-cli TTL catalog:card:43                    # -2: key is absent.
```

A TTL starts when Redis applies the write, not when PostgreSQL last changed the product. A five-minute TTL therefore does not prove the data is five minutes old or less. For example, if the service reads an old title just before a PostgreSQL update and finishes writing the card just after it, Redis starts the timer on an already stale copy. Choose the TTL as a rule for reusing a cached copy, not as proof of when the source was last read or changed.

**Key points**
- A TTL limits reuse of one key; it does not reserve memory or guarantee a hit.
- A plain `GET` does not extend a key’s lifetime.
- `TTL` and `PTTL` distinguish a missing key from a key with no deadline, not one cause of a miss from another.

## Give Every Product Card a Deadline

Set the value and its deadline in the same Redis command. If Java sends `SET` and then `EXPIRE`, the service can lose its connection after Redis applies the first command. Redis then has the new value, but no deadline. With `SET` plus `EX` or `PX`, Redis applies the two changes as one command.

```mermaid
flowchart LR
    Loaded["Java has loaded the card"] --> Split["Two commands: SET then EXPIRE"]
    Split --> Failure["SET succeeds, but the connection drop prevents EXPIRE from running"]
    Failure --> Persistent["Card is left without a deadline"]
    Loaded --> Atomic["One command: SET with a TTL"]
    Atomic --> Timed["Applied card has a deadline"]
```
1. **Java has loaded the card** means the service already has the title from PostgreSQL and is ready to cache it.
2. **Two commands: SET then EXPIRE** makes the value and the deadline separate operations. If `SET` succeeds but the connection drop prevents `EXPIRE` from running, the **Card is left without a deadline**. If `EXPIRE` already ran and only its reply was lost, the deadline is in place.
3. **One command: SET with a TTL** removes that gap. If Redis applies the command, the **Applied card has a deadline**. A lost reply can still leave Java unsure whether the command ran, but it cannot leave the new value installed without its deadline.

Here is the failure at the command line. A plain `SET` clears the previous deadline when it replaces a value. Even if the old card had a TTL, the replacement can become persistent, meaning it has no expiry deadline.

```bash
redis-cli SET catalog:card:42 "Desk lamp" EX 300
redis-cli SET catalog:card:42 "Reading lamp"         # Wrong: clears the old TTL.
redis-cli TTL catalog:card:42                       # -1

redis-cli SET catalog:card:42 "Reading lamp" EX 300  # Right: starts a new TTL.
redis-cli TTL catalog:card:42
```

When the business rule calls for preserving the *existing* deadline, Redis offers `SET` with `KEEPTTL`. Do not use it as a substitute for `EX` when every card must have a deadline. If the key is missing or has no TTL, there is no deadline for `KEEPTTL` to preserve.

In the Java service, add the Spring Boot starter `org.springframework.boot:spring-boot-starter-data-redis`. Configure the local connection in `application.yml`. The example stores just the title so you can inspect the value directly with `redis-cli`.

```yaml
spring:
  data:
    redis:
      host: localhost
      port: 6379
```

`StringRedisTemplate` is Spring Data Redis’s Redis client-facing API for string keys and values. Constructor injection gives this component the template configured by Spring Boot. The two `put` methods illustrate the choice; use `put` in application code.

```java
package com.example.catalog;

import java.time.Duration;
import java.util.Optional;

import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

@Component
public final class ProductCardCache {

    private static final Duration CARD_TTL = Duration.ofMinutes(5);
    private final StringRedisTemplate redis;

    public ProductCardCache(StringRedisTemplate redis) {
        this.redis = redis;
    }

    public Optional<String> find(long productId) {
        return Optional.ofNullable(redis.opsForValue().get(key(productId)));
    }

    public void putWithSeparateCommands(long productId, String title) {
        String cacheKey = key(productId);
        redis.opsForValue().set(cacheKey, title);
        redis.expire(cacheKey, CARD_TTL); // Wrong: a separate command can fail or arrive late.
    }

    public void put(long productId, String title) {
        redis.opsForValue().set(key(productId), title, CARD_TTL); // Value and TTL in one SET.
    }

    private static String key(long productId) {
        return "catalog:card:" + productId;
    }
}
```

The two-command version also has a race even if the connection works. If another writer replaces the card between `SET` and `EXPIRE`, the late `EXPIRE` attaches the deadline to the other writer’s value. Keeping the value and deadline in one command fixes that particular race. It does not ensure the newest PostgreSQL value wins when two requests load different versions of a card.

`find` returns an empty `Optional` for a Redis miss. A connection failure is different: the caller did not get a Redis answer at all. If your service can continue without the cache, handle connection failures at the cache boundary and record them separately. Do not turn arbitrary application errors into ordinary misses.

**Key points**
- Set the value and TTL with one Redis command; separate commands leave a failure gap and a race.
- Plain `SET` clears a previous deadline; `KEEPTTL` preserves one but does not create one.
- An empty Redis result and a failed Redis request are different outcomes.

## Under the Hood

Follow `ProductCardCache.put(42, "Reading lamp")`, then a `GET` after the deadline. At startup, Spring Boot uses the connection settings to configure a `RedisConnectionFactory` and a `StringRedisTemplate` when you have not supplied replacements. The cache component is built with that template. Redis already has its in-memory database structures; starting Spring does not create a Redis key or begin a timer for any product.

```mermaid
sequenceDiagram
    participant App as Catalog
    participant Cache as ProductCardCache
    participant Api as Template
    participant R as Redis primary
    participant M as Key and expiry data
    App->>Cache: put product 42 and title
    Cache->>Api: set the key and title with a five-minute TTL
    Api->>R: SET card with expiry
    R->>M: Store value and deadline
    R-->>Api: Acknowledge write
    Api-->>Cache: set returns
    Cache-->>App: put returns
    App->>Cache: find product 42 after deadline
    Cache->>Api: get the key
    Api->>R: GET card
    R->>M: Look up the key's expiry timestamp
    M-->>R: Stored expiry timestamp
    R->>M: Remove the expired key and its deadline
    R-->>Api: Return missing value
    Api-->>Cache: get returns null
    Cache-->>App: find returns empty Optional
```
1. **Catalog** calls `ProductCardCache.put`, which calls `set` on the **Template**’s value operations with a five-minute TTL. There is no Java timer for this card.
2. **Template** serializes the string key and value and uses the configured connection to send `SET` with expiry to the **Redis primary**. In this example, the caller waits for the result.
3. **Redis** stores the value and its absolute expiry timestamp, then acknowledges the write. The template’s `set` returns to the cache component, and the component’s `put` returns to **Catalog**.
4. After the deadline, **Catalog** calls `ProductCardCache.find`. The component calls the template’s `get`, which sends `GET` to **Redis**.
5. In this trace, the key has not yet been removed. **Redis** checks the stored deadline while handling `GET` and removes the expired key.
6. **Redis** replies that the key is missing. The template’s `get` returns `null` to the cache component, which returns an **empty Optional** to **Catalog**. If active expiry had already removed the key, the caller would get the same result.

On the Spring side, `opsForValue()` exposes `ValueOperations`. The overload of `set` that takes a `Duration` carries the expiry down to the Redis string command API instead of issuing a separate `EXPIRE`. The template’s string serializers turn the key and value into bytes before the client sends the request. Nothing about the Java object’s lifetime controls when Redis stops serving the title.

On the Redis side, the command execution path runs on the main server thread. Redis keeps the value in its keyspace, the collection of keys and values in a database, and keeps expiry metadata for keys with deadlines. The timestamp is an absolute wall-clock time, not a counter that decrements every second. Redis can compare the current time to that timestamp when it needs to. A system clock jump can therefore move a key closer to expiry or farther away.

The cleanup in the sequence is called **passive expiry**: accessing the expired key makes Redis detect it. Relying only on reads would leave expired cards occupying memory if shoppers never request those products again. Redis also uses **active expiry**: periodic server work inspects keys with deadlines in batches and removes ones it finds expired, subject to a work budget. It does not create a thread or scheduled job per key, and it does not need to scan all keys on every read. Redis can also defer freeing the value’s memory when asynchronous freeing is configured. Removing a key from lookup and returning all of its memory are separate events.

Eviction follows a different path. With `maxmemory` set, Redis checks memory pressure as it processes commands. When its eviction accounting is over the limit, it can select and remove eligible keys according to `maxmemory-policy`. The limit is not a per-write reservation: a command can grow memory past the limit, and Redis can reclaim memory during subsequent command processing. If there is no way to reclaim enough, Redis can reject commands that are not allowed under that condition, including a cache `SET`.

For `allkeys-lru`, *least recently used* means Redis favors removing keys that have gone longer without access. It is an approximation: Redis samples candidates instead of maintaining and searching a perfectly ordered list of every key. Approximation saves bookkeeping work, but it also means you should not predict the exact victim in a test. A command that reads a live key normally affects how recently it was used; that is separate from its expiry timestamp, which a plain read does not change.

### See It Yourself

Run these commands against a disposable Redis instance. The first pair lets you observe expiry without requiring any particular internal cleanup schedule. The second checks the configured memory rules and reads server-wide event counters. Those counters are cumulative, so take a reading before and after your experiment.

```bash
redis-cli SET catalog:card:expiry-demo "Reading lamp" PX 500
sleep 1
redis-cli GET catalog:card:expiry-demo
redis-cli PTTL catalog:card:expiry-demo  # -2, regardless of how the key was cleaned up.

redis-cli CONFIG GET maxmemory maxmemory-policy
redis-cli INFO stats | rg '^(expired_keys|evicted_keys):'
```

`expired_keys` counts expiry deletions. It does not tell you whether this specific key was removed during periodic work or during `GET`. `evicted_keys` counts eviction removals. Watching the counters alongside the commands lets you separate the two reasons for deletion without assuming that either counter explains an individual miss in a busy instance.

**Key points**
- Redis stores absolute deadlines and checks them during access and periodic cleanup.
- A key can be unavailable before all memory associated with it has been reclaimed.
- Eviction uses a memory check and a policy; it is not a shorter TTL.

## Set a Memory Budget for Production

Use a dedicated cache instance when every key it holds can be rebuilt. For the catalog, the product cards can be rebuilt from PostgreSQL, so `allkeys-lru` is a reasonable starting point. Set the memory limit explicitly rather than letting the workload determine how much memory Redis uses.

Run this `compose.yaml` locally with `docker compose up -d`. The `redis:8` tag selects the Redis 8 image family for the exercise. The `64mb` limit is an example for this lab, not a production sizing recommendation.

```yaml
services:
  redis:
    image: redis:8
    ports:
      - "127.0.0.1:6379:6379"
    command:
      - redis-server
      - --maxmemory
      - 64mb
      - --maxmemory-policy
      - allkeys-lru
```

The main choice is not which eviction algorithm sounds best. It is which keys Redis is allowed to delete. A **volatile policy** only considers keys with expiry deadlines. An **allkeys policy** can consider any key. `noeviction` tells Redis not to remove keys to make room; writes that need memory may then fail, even while reads of keys that still exist succeed.

```mermaid
flowchart TD
    Full["Redis needs to reclaim memory"] --> Policy["Which policy is configured?"]
    Policy -->|"Allkeys policy"| Any["Keys with or without TTL are eligible"]
    Policy -->|"Volatile policy"| Timed["Only keys with TTL are eligible"]
    Policy -->|"Noeviction"| Refuse["Redis may reject a growing write"]
    Any --> Reclaim["Remove candidates to reclaim memory"]
    Timed -->|"Candidates exist"| Reclaim
    Timed -->|"No candidates"| Refuse
    Reclaim -->|"Not enough memory reclaimed"| Refuse
```
1. **Redis needs to reclaim memory** means it is over the configured limit under its eviction accounting. **Which policy is configured?** determines the eligible set and how candidates are chosen.
2. On the **Allkeys policy** branch, **Keys with or without TTL are eligible**. Redis can **Remove candidates to reclaim memory** even if they have no deadline or their deadline is far away.
3. On the **Volatile policy** branch, **Only keys with TTL are eligible**. If **Candidates exist**, Redis can **Remove candidates to reclaim memory**. With **No candidates**, **Redis may reject a growing write** rather than remove a key that the policy excludes.
4. On the **Noeviction** branch, **Redis may reject a growing write** because eviction is disabled. The same outcome is possible if there is **Not enough memory reclaimed** after removing eligible keys.

A tempting wrong configuration is to choose a volatile policy and assume all cache writes set a TTL. The first forgotten TTL is now both a freshness problem and a capacity problem: that card can outlive its usefulness and does not qualify for eviction. Keep TTLs on cards for freshness, and use `allkeys-lru` on a dedicated cache so a missing TTL cannot make a key ineligible for eviction. Do not make that switch on an instance that also contains keys the application cannot afford to lose.

You can see the difference with Java’s cache namespace in a disposable instance. This loop inserts bounded, distinct keys without TTLs to model a writer that forgot to set them. It switches the policy on the lab instance, so do not run it against a shared server.

```bash
redis-cli CONFIG SET maxmemory-policy volatile-lru
payload=$(head -c 65536 /dev/zero | tr '\000' 'x')

for index in $(seq 1 2000); do
    redis-cli SET "catalog:card:pressure:$index" "$payload"
done

redis-cli INFO stats | rg '^(expired_keys|evicted_keys):'
redis-cli CONFIG SET maxmemory-policy allkeys-lru

for index in $(seq 2001 4000); do
    redis-cli SET "catalog:card:pressure:$index" "$payload"
done

redis-cli SET catalog:card:42 "Reading lamp" EX 300
redis-cli INFO stats | rg '^(expired_keys|evicted_keys):'
redis-cli INFO memory | rg '^(used_memory|used_memory_rss|maxmemory|mem_not_counted_for_evict):'
```

With the lab limit and enough writes, the loop can reach a point where Redis refuses new writes under `volatile-lru`: these pressure keys have no deadline and cannot be evicted. After the switch, the same keys are eligible. Observe the eviction counter rather than asserting which key disappears. When you finish, stop the disposable instance with `docker compose down`.

Do not set the container memory limit equal to `maxmemory`. The latter controls Redis eviction, not the whole process’s resident memory, the memory its pages occupy in RAM. Allocator fragmentation can raise resident memory, and some memory, such as certain replication or persistence buffers, is excluded from eviction accounting. Leave headroom and observe `used_memory_rss` as well as `used_memory`. A process killed by the host’s memory limit never gets a chance to turn the next `SET` into a clean error.

The costly failure under load is often outside Redis. If the application frequently touches more cards than Redis can retain, it may evict a card just before the next request needs it. That request queries PostgreSQL, writes another card, and displaces something else. Compare the rate of change in `evicted_keys` and `expired_keys` with the service’s miss rate and PostgreSQL query load. High expiry with low eviction tells a different story from high eviction while most cards should still have minutes left to live. Collect Redis write errors too: failed fills can leave the service paying for the same database read repeatedly.

**Key points**
- Use an allkeys policy only where every key is safe to lose.
- A volatile policy cannot evict keys that lack a TTL.
- `maxmemory` is an eviction threshold, not a process memory limit.
- Judge cache pressure by event rates, miss rates, and downstream load together.

## What Expiry and Eviction Is NOT

```mermaid
flowchart TD
    Rules["TTL and eviction policy"] --> NoSchedule["Not a job schedule"]
    Rules --> NoSync["Not source synchronization"]
    Rules --> NoGuarantee["Not a retention guarantee"]
```
1. **TTL and eviction policy** decide when Redis can stop serving a cached card and which cards Redis may remove for space.
2. **Not a job schedule** means neither rule promises that your application will execute work at the expiry deadline.
3. **Not source synchronization** means neither rule tells Redis that PostgreSQL changed or what the new title is.
4. **Not a retention guarantee** means a future deadline does not promise that Redis will preserve the card until then.

### Not a Job Schedule

If product `42` should go on sale at 12:05, do not use a Redis key expiring at 12:05 to trigger the price change. A read after the deadline must not serve an expired key, but cleanup is work Redis can perform later. Those are different promises. Store the effective time with the price in the source of record and use a scheduler designed for work that must execute and be retried.

### Not Source Synchronization

A title update at 12:02 does not tell Redis to discard a card that is valid until 12:05. If a business operation needs to stop serving the previous value before the deadline, explicitly remove or replace the cached card as part of the application’s update design. That decision is called **cache invalidation**. Using a shorter TTL narrows the window for reusing a copy and can increase database reads, but it does not coordinate concurrent readers and writers.

### Not a Retention Guarantee

A card with 290 seconds left can be evicted on the next bout of memory pressure. Do not store the only copy of an unsubmitted customer order in the same evictable cache and expect its TTL to protect it. Conversely, `noeviction` does not guarantee that a key will exist: the key can still expire, and the write that would have created it can fail. Store data that must survive in a system designed for that requirement.

**Key points**
- Use a scheduler for work that must run, not a Redis expiry deadline.
- Use an explicit invalidation design when source changes must be reflected sooner.
- Keep irreplaceable data out of an evictable cache.

## Putting It All Together

For the catalog, start with one clear contract: PostgreSQL owns the product, and Redis holds a copy that the service can afford to lose. Write each title with a five-minute TTL. Use `allkeys-lru` on a Redis instance dedicated to replaceable cache entries. When a value is absent, ask PostgreSQL rather than trying to infer why Redis no longer has it.

```mermaid
flowchart TD
    Request["Request product 42"] --> Read["GET card from Redis"]
    Read -->|"Hit"| Return["Return the card"]
    Read -->|"Miss"| Load["Load card from PostgreSQL"]
    Load -->|"Card found"| Fill["Try SET with a five-minute TTL"]
    Load -->|"No card found"| NotFound["Return not found"]
    Load -->|"Database read fails"| SourceError["Handle the database error without filling the cache"]
    Fill -->|"Stored"| Return
    Fill -->|"Cache write fails"| Report["Record the cache write failure"]
    Report --> Return
```
1. **Request product 42** begins a Java request. The service tries **GET card from Redis** to avoid a database query when it can reuse a cached title.
2. On a **Hit**, the service can **Return the card** directly. On a **Miss**, it must **Load card from PostgreSQL**; a missing cache entry is not a missing product.
3. After a successful load, **Try SET with a five minute TTL** gives another request a chance to reuse the card. If **Stored**, **Return the card** from the value already loaded; another Redis read would add work and could miss anyway.
4. If the **Cache write fails**, **Record the cache write failure**, then **Return the card** that PostgreSQL supplied. This branch assumes a successful source read and that caching is optional. It does not treat a PostgreSQL failure or a nonexistent product as a cache write failure.

Verify the contract in two separate experiments. First, on an instance with memory to spare, write a card with a short deadline, make no further writes to it, and confirm that a later lookup misses. Next, use long TTLs in the memory-pressure lab and confirm that eviction counts rise before those deadlines arrive. Separate experiments give you evidence about the two mechanisms instead of a single ambiguous observation that a key disappeared.

In production, start with a TTL the product team can tolerate, then size the cache against the cards people actually access. If Redis reports frequent expiry and PostgreSQL has spare capacity, that may simply be the cost of the freshness requirement. If eviction rises and database load rises with it, look at memory headroom, card size, and which cards are worth caching before increasing the TTL. Extending a deadline does not create room for another card.

**Key points**
- Write the value and its TTL together, and keep the authoritative copy elsewhere.
- Design for misses before the deadline as well as after it.
- Verify expiry and eviction independently; measure their impact at Redis and PostgreSQL.
