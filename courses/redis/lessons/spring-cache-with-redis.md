# Spring Cache with Redis

Every product page in a catalog calls `ProductService.find("A-42")` for the product name and price. The method reads PostgreSQL even when the previous request read the same row a moment ago. A popular product sends a steady stream of identical queries to the database.

The team first keeps recent results in memory. That cuts queries on one application instance, but each instance starts empty after a restart and keeps its own copy of the price. An administrator changes the price, and two shoppers can see different values depending on which instance serves them.

The team moves those copies to Redis and puts the caching rules on the service methods. Now any instance can use a result stored by another. The service still answers two questions explicitly: how long a copy may live, and what to do to that copy when the price changes.

**Spring Cache with Redis uses method annotations to store, reuse, and remove method results in a shared Redis cache while the database remains the source of truth.**

## Decide What a Cache Hit Means

A *cache* stores a copy of a result so later requests can reuse it. A *cache key* identifies that copy. The *source of truth* is the system whose value wins when the copy disagrees with it. In this catalog, PostgreSQL owns the price; Redis holds a copy under a key derived from the product SKU, the catalog's unique product identifier.

A *cache hit* means the key has a usable value. The service returns that value without running the annotated method. A *cache miss* means no usable value exists. The method runs, and Spring can store the returned value. This read pattern is called *cache-aside*: the cache is checked before the database is asked to do the work.

```mermaid
flowchart TD
    Read["Catalog read"] --> Check["Check Redis"]
    Check -->|Hit| Reply["Return product"]
    Check -->|Miss| Load["Read PostgreSQL"]
    Load -->|Product found| Store["Store product in Redis"]
    Store --> Reply
    Load -->|No row| Empty["Return null"]
```
1. **Catalog read** supplies a SKU to **Check Redis**, which looks for a copy associated with that SKU.
2. On a hit, **Check Redis** goes straight to **Return product**. No catalog query runs.
3. On a miss, **Check Redis** goes to **Read PostgreSQL** for the authoritative result.
4. If PostgreSQL finds a product, **Store product in Redis** saves the copy before **Return product**. A later reader can reuse the copy while it is present.
5. If PostgreSQL finds no row, **Return null** returns without writing to Redis.

Only cache a method if skipping its body is acceptable. A method that records a sale or checks whether a caller can see a private price must not skip that work on a hit. Cache the shared product lookup, not the operation that authorizes the request or records the sale.

A *time to live*, or TTL, is how long a Redis entry remains eligible to be read after it is written. Use it to limit how long a particular copy survives, not as a substitute for removing a copy after a price change. This example uses five minutes as a fallback, not as a promise that the price stays current for five minutes.

Start with a key that matches the method's contract. SKU is sufficient only because the sample has one catalog and one price per SKU. If price depends on a customer, market, or currency, either include every relevant input in the key or cache a lower-level result that does not depend on them. An incomplete key doesn't merely lower the hit rate: it returns the wrong result on a successful hit.

**Key points**
- A hit skips the annotated method; cache only work you can safely skip.
- A key must identify every input that affects the cached result.
- PostgreSQL owns the price; a Redis TTL limits the life of a copy.

## Build the Catalog Cache

In a Spring Boot 4.2.0 Maven application, add the following dependencies to the Boot-managed project. The cache starter brings in Spring's cache support, the Redis starter supplies Redis access, and the JDBC starter supplies `JdbcClient` for the PostgreSQL queries. There is no HTTP layer in the example: any controller or other caller would inject `ProductService` and call it.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-cache</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-data-redis</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-jdbc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-jackson</artifactId>
    </dependency>
    <dependency>
        <groupId>org.postgresql</groupId>
        <artifactId>postgresql</artifactId>
        <scope>runtime</scope>
    </dependency>
</dependencies>
```

Put the connection settings in `application.yml`. The defaults connect to a local Redis instance and a local PostgreSQL database named `catalog`. Supply the password through the environment outside a local exercise. The Redis timeouts are example settings, not production targets; they must fit the time the caller is willing to wait.

```yaml
spring:
  data:
    redis:
      host: "${REDIS_HOST:localhost}"
      port: "${REDIS_PORT:6379}"
      connect-timeout: "250ms"
      timeout: "200ms"
  datasource:
    url: "${JDBC_URL:jdbc:postgresql://localhost:5432/catalog}"
    username: "${JDBC_USER:catalog}"
    password: "${JDBC_PASSWORD:catalog}"
```

Run this SQL once in a disposable `catalog` database. The primary key prevents two rows from claiming the same SKU. The price is stored as an integer number of cents so neither database access nor serialization needs floating-point arithmetic.

```sql
CREATE TABLE products (
    sku text PRIMARY KEY,
    name text NOT NULL,
    price_cents integer NOT NULL CHECK (price_cents >= 0)
);

INSERT INTO products (sku, name, price_cents)
VALUES ('A-42', 'Desk lamp', 2499);
```

The cached value is a Java record: a fixed set of fields that describes the result the caller needs. It has no open database connection or persistence state to restore on a hit.

```java
package com.example.catalog;

public record ProductView(String sku, String name, int priceCents) {
}
```

A *cache manager* resolves named caches. A *serializer* turns Java values into bytes and back. Here, `RedisCacheManager` has one fixed cache, `products`, and that cache uses a Jackson 3 serializer configured for exactly `ProductView`. The value bytes are JSON; the keys are strings. Different value types should get different named caches with their own serialization rules.

```java
package com.example.catalog;

import java.time.Duration;
import java.util.Map;

import org.springframework.cache.annotation.EnableCaching;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.cache.RedisCacheConfiguration;
import org.springframework.data.redis.cache.RedisCacheManager;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.serializer.JacksonJsonRedisSerializer;
import org.springframework.data.redis.serializer.RedisSerializationContext;

@Configuration(proxyBeanMethods = false)
@EnableCaching
public class CatalogCacheConfiguration {

    @Bean
    RedisCacheManager cacheManager(RedisConnectionFactory connectionFactory) {
        var serializer = new JacksonJsonRedisSerializer<>(ProductView.class);
        var products = RedisCacheConfiguration.defaultCacheConfig()
                .entryTtl(Duration.ofMinutes(5))
                .disableCachingNullValues()
                .computePrefixWith(name -> "catalog:v1:" + name + "::")
                .serializeValuesWith(
                        RedisSerializationContext.SerializationPair.fromSerializer(serializer));

        return RedisCacheManager.builder(connectionFactory)
                .withInitialCacheConfigurations(Map.of("products", products))
                .disableCreateOnMissingCache()
                .transactionAware() // Defer ordinary puts and evictions until commit when possible.
                .build();
    }
}
```

This configuration builds Redis keys such as `catalog:v1:products::A-42`. The prefix separates this application's keys from other applications' keys and gives incompatible value formats a place to live during a rollout. Use a separate Redis deployment, database where supported, or additional environment prefix if two environments otherwise share the same key space. The cache manager rejects unknown names instead of quietly creating an unintended cache. Because the application supplies its own manager, the per-cache configuration lives in this bean, not in Boot's cache-manager defaults.

```mermaid
flowchart LR
    Find["find"] --> Cache["products cache"]
    Cache -->|Hit| Reply["Return ProductView"]
    Cache -->|Miss| Query["SELECT product"]
    Query -->|Product found| View["ProductView"]
    View --> Put["Store with TTL"]
    Put --> Reply
    Query -->|No row| Empty["Return null"]
    Change["changePrice"] --> Update["UPDATE price"]
    Update -->|Normal return and successful commit| Remove["Attempt to evict SKU entry"]
```
1. **find** uses the SKU to look in **products cache**. If a copy is present, the method body is skipped.
2. On a miss, **products cache** leads to **SELECT product**, the query in the service method.
3. When **SELECT product** finds a row, the service maps it to **ProductView**. **Store with TTL** writes the copy with a five-minute lifetime.
4. When **SELECT product** finds no row, **Return null** signals that there is no product. The method's caching rule skips the write.
5. **changePrice** calls **UPDATE price**. On the normal commit path, **Attempt to evict SKU entry** runs after commit. If eviction succeeds, the next lookup misses unless another reader has already repopulated the key.

`@Cacheable` checks for an existing result and stores a result on a miss. Its `unless` expression is evaluated after the method returns, so it can veto caching a null. `@CacheEvict` removes an entry; by default, it does so after a successful method invocation, not before it. `@Transactional` gives the update a database transaction when a caller enters through the Spring-managed service.

```java
package com.example.catalog;

import org.springframework.cache.annotation.CacheEvict;
import org.springframework.cache.annotation.Cacheable;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProductService {

    private final JdbcClient jdbc;

    public ProductService(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Cacheable(cacheNames = "products", key = "#p0", unless = "#result == null")
    public ProductView find(String sku) {
        return jdbc.sql("""
                SELECT sku, name, price_cents
                FROM products
                WHERE sku = :sku
                """)
                .param("sku", sku)
                .query((row, rowNumber) -> new ProductView(
                        row.getString("sku"),
                        row.getString("name"),
                        row.getInt("price_cents")))
                .optional()
                .orElse(null);
    }

    @Transactional
    @CacheEvict(cacheNames = "products", key = "#p0")
    public void changePrice(String sku, int priceCents) {
        int changed = jdbc.sql("""
                UPDATE products
                SET price_cents = :price
                WHERE sku = :sku
                """)
                .param("price", priceCents)
                .param("sku", sku)
                .update();
        if (changed != 1) {
            throw new IllegalArgumentException("Unknown SKU: " + sku);
        }
    }
}
```

`#p0` means the first method argument. It works without Java parameter-name metadata and identifies the same SKU on reads and writes. A null result is deliberately not stored. This avoids leaving a cached absence after a product is created, but it means repeated requests for nonexistent SKUs still reach PostgreSQL. Handle that traffic at the request boundary before deciding whether to cache absence for a short time.

**Key points**
- Keep cache names, key rules, value types, and TTLs explicit.
- Read and eviction methods must compute the same key for the same SKU.
- Cache the small result object the caller needs, not a live database object.

## Under the Hood

The annotations do not change the bytecode inside `ProductService.find`. Spring uses a *proxy*, an object that receives a method call before deciding whether to forward it to the service. The forwarding decision is where the cache hit can skip the actual query.

At startup, `@EnableCaching` enables proxy-based cache interception. `ProxyCachingConfiguration` registers a `BeanFactoryCacheOperationSourceAdvisor`, a `CacheOperationSource`, and a `CacheInterceptor`. An *advisor* pairs a method-selection rule with code to run around a matched call. The operation source describes the caching operations found on a method; the interceptor carries them out.

Spring's auto-proxy infrastructure checks eligible beans for matching advisors. `ProductService` has matching methods and does not implement a service interface, so the container exposes a class-based proxy for it. The service itself is still constructed with its `JdbcClient`. Separately, the manager builds the named `RedisCache` for `products` during initialization. This setup creates Java objects containing rules, not Redis entries for the catalog.

```mermaid
sequenceDiagram
    participant Caller as Caller
    participant Proxy as Proxy
    participant Decorator as TransactionAwareCacheDecorator
    participant Cache as RedisCache
    participant Writer as RedisCacheWriter
    participant Redis as Redis
    participant Service as ProductService
    Caller->>Proxy: find A-42
    Proxy->>Decorator: get A-42
    Decorator->>Cache: get A-42
    Cache->>Writer: Look up serialized Redis key
    Writer->>Redis: GET product key
    alt Cache hit
        Redis-->>Writer: JSON bytes
        Writer-->>Cache: JSON bytes
        Cache-->>Decorator: ValueWrapper containing ProductView
        Decorator-->>Proxy: Same ValueWrapper
    else Cache miss
        Redis-->>Writer: No value
        Writer-->>Cache: No value
        Cache-->>Decorator: Null wrapper reference
        Decorator-->>Proxy: Cache miss
        Proxy->>Service: Run find A-42
        Service-->>Proxy: ProductView or null
        alt Product found
            Proxy->>Decorator: Put ProductView
            Decorator->>Cache: Put immediately (no active synchronization)
            Cache->>Writer: Write key and JSON bytes with TTL
            Writer->>Redis: SET with expiry
        else No row
            Note over Proxy: unless vetoes the put
        end
    end
    Proxy-->>Caller: Return ProductView or null
```
1. **Caller** invokes `find` with `A-42` on **Proxy**. The call enters the interceptor instead of immediately entering `ProductService.find`.
2. The cache advice resolves `products` and evaluates `#p0`. The logical key is the SKU. The **TransactionAwareCacheDecorator** forwards the lookup to **RedisCache**.
3. **RedisCache** prefixes and serializes the key. **RedisCacheWriter** uses a Redis connection to send `GET`.
4. On a hit, **RedisCache** deserializes the JSON to a `ProductView`. The cache returns a `Cache.ValueWrapper` through the decorator, and the advice unwraps it without calling the service.
5. On a miss, the cache returns no wrapper. The advice calls **ProductService**, which executes the SQL and returns a `ProductView` if there is a row or `null` otherwise.
6. The advice evaluates `unless`. A null result skips the put. Otherwise, the decorator forwards the put immediately when no transaction synchronization is active, and **RedisCache** serializes the value for the writer to store with expiry. With active synchronization, the decorator defers the put until after commit.
7. **Proxy** returns the cached or freshly loaded `ProductView`, or `null` if the lookup found no row.

`CacheInterceptor` delegates the caching workflow to `CacheAspectSupport`. The operation metadata describes the cache name, key expression, and result rule. Spring can reuse that metadata across calls, but it evaluates `#p0` against each call's arguments. With the default resolution mechanism, `SimpleCacheResolver` uses the configured manager to resolve the `products` cache. The result lookup then uses the cache abstraction, so the interceptor does not need to understand Redis commands.

On the Redis side, `RedisCache` translates between logical keys and values and their byte representations. `RedisCacheWriter` performs the Redis operations using connections from `RedisConnectionFactory`. A conventional Boot Redis setup uses Lettuce, the client that exchanges commands with Redis. Lettuce handles socket I/O on event-loop threads; the service call here is synchronous, so the caller waits for the result. A hit avoids the SQL query, not serialization, the network trip, or waiting on Redis.

In Redis, the value is stored as a string containing JSON bytes under the composite key. The expiry is attached to that key. An ordinary hit in this configuration reads the value without resetting the TTL. When Redis treats the key as expired, a subsequent `GET` no longer returns the value, and the next successful load can establish a new copy.

The transaction-aware manager wraps `RedisCache` in `TransactionAwareCacheDecorator` when it initializes the named cache. At runtime, ordinary `evict` registers an after-commit callback if Spring transaction synchronization is active; otherwise it delegates immediately. If cache advice wraps transaction advice, it requests eviction after the inner advice returns normally. If that advice started and committed the database transaction, eviction can run immediately. If it joined an outer transaction, the decorator defers eviction until the outer commit. A normal return is not itself proof of commit: a transaction marked rollback-only locally can roll back without throwing. The order of annotations in the source does not control the order of the interceptors.

After commit, the Redis writer can remove the key. That removal is a different operation from committing PostgreSQL. A Redis failure at this point cannot undo the database commit, and a process that stops between the two operations can leave the old value in Redis. Transaction awareness fixes when an eviction is allowed to happen; it does not guarantee that the eviction arrives.

### See It Yourself

In a local debugging session, set a breakpoint in `CacheInterceptor.invoke` and one at the first line of `ProductService.find`. Call the injected service twice with `A-42`, starting with no cached entry. The first call reaches both breakpoints. The second reaches only the interceptor. Set a third breakpoint in `RedisCache.lookup` to see which cache handles each read.

These commands assume the application and `redis-cli` use the same local Redis instance and logical database. After the first call, `GET` lets you inspect the serialized product and `PTTL` shows the remaining lifetime in milliseconds. Between two hits the lifetime should decrease, not refresh. After a successful price change, and before another reader repopulates the cache, `EXISTS` returns `0`. Use this inspection against a disposable environment, not customer data.

```bash
redis-cli EXISTS 'catalog:v1:products::A-42'
redis-cli GET 'catalog:v1:products::A-42'
redis-cli PTTL 'catalog:v1:products::A-42'
```

**Key points**
- Spring prepares the proxy and named cache at startup, then evaluates the key at runtime.
- A hit returns a deserialized value without entering `ProductService.find`.
- Transaction-aware eviction can wait for commit; it cannot make Redis and PostgreSQL commit together.

## Handle Failure and Load

The most common local bug is *self-invocation*: one method calls another method on the same target object. The call never enters the proxy, so it does not execute the cache rule. Subclass-based proxies do not make this safe. They also cannot advise a final method, and Spring cannot create such a proxy for a final class.

The following class illustrates the wrong arrangement. To run it in an isolated test, register it as a Spring bean with a database-backed loader and explicitly configure its `brokenProducts` cache. Then an external call to `find` can use the cache, while `displayName` calls `find` on the target itself and still queries PostgreSQL. With the lesson's unchanged cache manager, an external call to `find` would fail because `brokenProducts` is not configured.

```java
package com.example.catalog;

import java.util.function.Function;

import org.springframework.cache.annotation.Cacheable;

public class DirectCallProductLabels {

    private final Function<String, ProductView> loadFromDatabase;

    public DirectCallProductLabels(Function<String, ProductView> loadFromDatabase) {
        this.loadFromDatabase = loadFromDatabase;
    }

    public String displayName(String sku) {
        ProductView product = find(sku); // Wrong: this call never crosses the proxy.
        return product == null ? "Unknown product" : product.name();
    }

    @Cacheable(cacheNames = "brokenProducts", key = "#p0", unless = "#result == null")
    public ProductView find(String sku) {
        return loadFromDatabase.apply(sku);
    }
}
```

Put the caller in a separate Spring bean and inject `ProductService`. The call to `find` now crosses the proxy. It also gives the lookup and display formatting separate responsibilities.

```java
package com.example.catalog;

import org.springframework.stereotype.Service;

@Service
public class ProductLabels {

    private final ProductService products;

    public ProductLabels(ProductService products) {
        this.products = products;
    }

    public String displayName(String sku) {
        ProductView product = products.find(sku); // Right: call the injected service proxy.
        return product == null ? "Unknown product" : product.name();
    }
}
```

A second pitfall is treating a Redis error as a cache miss. A miss is a successful lookup that found no entry. An error is an unsuccessful lookup or write, for example because Redis didn't respond by the configured timeout. Spring's default cache error handler propagates cache-operation exceptions. A read can therefore fail before reaching PostgreSQL, or after PostgreSQL has returned the row but the attempt to cache it has failed.

```mermaid
flowchart TD
    Read["Read product"] --> Outcome["Redis lookup"]
    Outcome -->|Hit| Cached["Return cached product"]
    Outcome -->|Missing key| Database["Query PostgreSQL"]
    Outcome -->|Error| Policy["Apply error policy"]
    Policy -->|Default| Fail["Report cache error"]
    Policy -->|Allowed fallback| Limit["Check database capacity"]
    Limit -->|Admitted| Database
    Limit -->|Not admitted| Busy["Reject excess work"]
```
1. **Read product** starts with **Redis lookup**, which can succeed with a value, succeed without one, or fail.
2. A hit goes to **Return cached product** because there's no reason to query PostgreSQL for this lookup.
3. A missing key goes to **Query PostgreSQL** because the service still needs a result.
4. A failed lookup goes to **Apply error policy**. The default path is **Report cache error**, not an automatic database query.
5. An application that explicitly permits fallback can reach **Check database capacity**. Admitted requests go to **Query PostgreSQL**; the rest go to **Reject excess work** before they can saturate the database.
6. The diagram covers lookup decisions. A failure while storing or evicting a value is separate and needs its own policy.

For a public catalog, you can choose to keep serving database reads during a Redis outage. Spring's `CacheErrorHandler` lets you distinguish get, put, eviction, and clear failures. If you suppress get failures to permit fallback, bound the number of database calls and decide how to handle the put attempt that may follow. Don't silently swallow eviction failures under the same policy: reads could recover while price changes still leave stale copies. Also handle failures from deferred operations separately. An after-commit callback runs later than the interceptor's ordinary cache call and does not pass back through that call's error handler.

Before adding fallback, verify that PostgreSQL can serve the allowed miss traffic. An empty cache, a Redis outage, and many popular keys expiring together can all raise demand abruptly. Watch Redis latency and error rate alongside database query rate and connection-pool wait time. A high hit ratio during steady traffic tells you little about whether the database survives a cold cache.

A *cache stampede* happens when many callers see the same absent key and independently load the same result. If 50 requests for `A-42` reach an empty cache before the first one stores its value, they can all issue the query. Redis sharing helps after the value is written; it does not make the ordinary check, load, and put sequence indivisible. Set a limit on expensive loads and test expiry during peak-like traffic. If you need to coordinate who loads a hot key across instances, design and test that separately rather than assuming a cache annotation guarantees it.

Finally, version the prefix when old and new versions cannot read one another's JSON. Do not switch prefixes without planning the write path: during a rolling deployment, eviction of `catalog:v2:products::A-42` does not evict `catalog:v1:products::A-42`. Either keep formats compatible through the rollout, coordinate a nonoverlapping reader cutover and switch every active writer's invalidation to match, or arrange invalidation for both key versions while both versions serve traffic.

**Key points**
- Enter annotated methods through a Spring proxy; calls within the same target bypass it.
- Redis errors and ordinary misses need different operational policies.
- Plan for cold caches, concurrent misses, and overlapping deploys.

## What Spring Cache with Redis Is NOT

```mermaid
flowchart LR
    Feature["Spring Cache with Redis"] --> Data["Not the source of truth"]
    Feature --> Commit["Not an atomic commit"]
    Feature --> Loader["Not a global loader lock"]
```
1. **Spring Cache with Redis** leads to **Not the source of truth** because Redis holds derived results, not the authoritative product price.
2. **Spring Cache with Redis** leads to **Not an atomic commit** because PostgreSQL and Redis finish separate operations, even if one is scheduled after the other.
3. **Spring Cache with Redis** leads to **Not a global loader lock** because a shared value does not prevent simultaneous callers from loading a missing value.

### Not the Source of Truth

The service can rebuild an expired or deleted Redis entry from PostgreSQL. There should be no administrative workflow that permanently changes a price by editing the Redis key. Use the cached price for display if temporary staleness is acceptable. When checkout commits a purchase, use the authoritative price path required by the business rules.

### Not an Atomic Commit

An *atomic commit* would make both changes succeed or fail together. After-commit eviction doesn't do that. Even if eviction succeeds, a miss can read the old row before the update commits and put it into Redis after the eviction. For example, a reader loads `2499`, the writer commits `2799` and removes the key, and the delayed reader stores `2499` with a fresh TTL. If stale reads must never happen, bypass the cache for those reads. If eventual correction is acceptable but losing an eviction is not, record the intent to invalidate in the database transaction and deliver it reliably after commit. Reliable delivery alone does not prevent a stale reader from writing late.

### Not a Global Loader Lock

A *global loader lock* would coordinate which application instance is allowed to load a missing value for a key. The sample deliberately uses an ordinary read, query, and put. Spring's `sync` option asks the cache implementation to synchronize result loading, but the behavior depends on the provider and setup. It also cannot be combined with `unless`, so it is not a drop-in change for this method's null-result policy. Verify any stronger guarantee with concurrent requests against multiple application instances.

**Key points**
- Treat cached prices as copies, not records of business decisions.
- After-commit eviction still leaves failure windows and read/write races.
- Shared Redis data does not by itself coordinate concurrent loads.

## Putting It All Together

Test the behavior at the same boundary where you use it: call the Spring-managed bean, connect it to disposable PostgreSQL and Redis instances, and inspect both the returned price and the stored key. Constructing `ProductService` with `new` tests its SQL behavior, not the annotation behavior.

```mermaid
flowchart LR
    Empty["Start with empty cache"] --> First["Read 2499"]
    First --> Repeat["Read 2499 again"]
    Repeat --> Change["Commit price 2799"]
    Change --> Missing["Verify key absent before its original expiry"]
    Missing --> Fresh["Read 2799"]
```
1. **Start with empty cache** means `catalog:v1:products::A-42` is absent and PostgreSQL contains the fixture price of `2499`.
2. **Read 2499** calls `find` through the proxy, loads the database row, and creates the expiring Redis entry.
3. **Read 2499 again** returns the same price from Redis. Check that the second call did not execute another catalog query; matching return values alone do not prove a hit.
4. **Commit price 2799** calls `changePrice` through the proxy and lets the database transaction finish successfully.
5. **Verify key absent before its original expiry** checks Redis before another read can recreate the key and while the original TTL would still have time left. Measure `PTTL` before the update to rule out natural expiry.
6. **Read 2799** calls `find` again. It fetches the committed price and rebuilds the cached copy with its own TTL.

Add a failed update case while the key is warm. Attempt to set `price_cents` to `-1` and verify that PostgreSQL rejects the write and the existing cached product is still present. Do not wrap the whole success-path test in a transaction that rolls back at test completion: your assertion would then run inside a transaction that has not committed, precisely when a transaction-aware cache is supposed to defer the eviction.

For the production decision, compare the work saved with the work added. The first read does a Redis lookup, a PostgreSQL query, and a Redis write. A hit does the Redis lookup and JSON decoding but skips the query. If most keys are read once or the indexed query is already cheap, the extra network calls and invalidation rules may not pay for themselves. Start with a read-heavy method, an explicit freshness tolerance, and a verified plan for the traffic that reaches the database when Redis doesn't answer.

**Key points**
- Verify cache hits, committed evictions, and failed writes through the Spring-managed bean.
- Measure cold-cache behavior as well as steady-state hit rate.
- Cache where avoided database work justifies the extra dependency and freshness rules.
