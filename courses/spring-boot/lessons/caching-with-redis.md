# Caching with Redis

At 9 a.m., the catalog page starts loading the same product summaries over and over. Every request for product `42` runs the same PostgreSQL query. The query is indexed and fast on its own, but repeated reads occupy database connections that other requests need.

You move the summary lookup behind a Spring service. The first request still queries PostgreSQL. It also saves a copy of the summary in Redis, a separate server that keeps its working data in memory. The next request can return that copy without borrowing a database connection.

Now you run two copies of the Java application. A request handled by the first copy can warm the cache for the second. That sharing is why you chose Redis instead of keeping a separate map in each application process.

Then someone renames product `42`. The database has the new name, but the cached copy still has the old one. To make this design useful, you need to decide how long a copy can live, when to remove it, and what happens when Redis cannot answer.

**Redis caching is the practice of storing short-lived, reusable copies of application data in Redis so multiple application instances can skip expensive reads without making Redis the source of truth.**

## Choose What to Cache

Start with one question: can two requests use the same answer? For the catalog, `GET /products/42` returns a public summary with an identifier, a name, and a price in cents. The answer does not depend on the caller. PostgreSQL remains the *source of truth*: the system you consult for the authoritative product state and the only place where a rename is committed.

A *cache key* identifies one reusable answer. A *cache hit* means that key has a usable value. A *cache miss* means it does not. This lesson uses *cache-aside*: Spring checks Redis first and invokes the database-backed method only on a miss. After a successful load, Spring stores the result for later requests.

```mermaid
flowchart LR
    Request["Product request"] --> Lookup["Redis lookup"]
    Lookup -->|Hit| Response["Product summary"]
    Lookup -->|Miss| Database["PostgreSQL read"]
    Database --> Store["Redis store"]
    Store --> Response
```

1. The **Product request** identifies the summary to load. Requests for product `42` use the same key.
2. **Redis lookup** checks that key. On a hit, the application returns the **Product summary** without querying PostgreSQL.
3. On a miss, **PostgreSQL read** loads the authoritative summary. If the row does not exist, the application returns an error and does not cache a summary.
4. After a successful read, **Redis store** writes the copy. The application then returns the **Product summary**. With default error handling, a failed store can still fail the request.

A key describes the answer, not just the database row. If you later localize the summary, product `42` in English and product `42` in French are different answers. If each tenant can set its own price, the tenant must be part of the key too. A key that omits either dimension can return a perfectly valid value to the wrong caller.

Give every entry a *time to live* (TTL), the time Redis may keep it after a write. Use 45 seconds for this example. That is a policy choice, not a performance target. An ordinary hit does not renew the TTL. Expiration limits the lifetime of a particular stored copy; it does not guarantee that every response reflects a database write within exactly 45 seconds, because an older read can populate the cache after that write commits.

Redis adds a network round trip and the work of converting Java objects to bytes and back. If your query is cheap and every request has a different key, you may add a remote call to nearly every request without avoiding many queries. Pick a read with repeated keys, a result small enough to move cheaply, and callers that can tolerate an older copy.

**Key points**
- Cache an answer that multiple requests can reuse, not a row just because it exists.
- Include every input that changes the answer in the key.
- A TTL limits the life of a stored copy; it does not make Redis consistent with PostgreSQL.

## Build a Product Summary Cache

Use `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, `spring-boot-starter-cache`, `spring-boot-starter-data-redis`, and `org.postgresql:postgresql` with runtime scope in a Boot-managed Maven build. The Redis starter supplies Lettuce, the client that sends commands to Redis. All Java files in this example use the `com.example.catalog` package.

For a local run, start Redis and PostgreSQL with Docker. The ports bind to loopback so these development services are not exposed on every network interface. The credentials are for this local example only.

```bash
docker run --rm -d --name catalog-redis \
  -p 127.0.0.1:6379:6379 redis:8

docker run --rm -d --name catalog-db \
  -p 127.0.0.1:5432:5432 \
  -e POSTGRES_DB=catalog \
  -e POSTGRES_USER=catalog \
  -e POSTGRES_PASSWORD=catalog-local postgres:19
```

Put the table and seed row in `src/main/resources/schema.sql`. Boot runs the script when the application starts with the local configuration below. In a deployed service, manage schema changes through migrations instead.

```sql
CREATE TABLE IF NOT EXISTS products (
    id bigint PRIMARY KEY,
    name text NOT NULL,
    price_cents integer NOT NULL CHECK (price_cents >= 0)
);

INSERT INTO products (id, name, price_cents)
VALUES (42, 'Desk Lamp', 3499)
ON CONFLICT (id) DO NOTHING;
```

Set the addresses and cache policy in `src/main/resources/application.yml`. The application name and cache version in the prefix distinguish this cache from unrelated caches and give you a way to isolate incompatible payloads.

```yaml
spring:
  application:
    name: catalog
  datasource:
    url: jdbc:postgresql://localhost:5432/catalog
    username: catalog
    password: ${CATALOG_DB_PASSWORD:catalog-local}
  sql:
    init:
      mode: always
  data:
    redis:
      host: localhost
      port: 6379
      timeout: 250ms
  cache:
    type: redis
    cache-names:
      - productSummaries
    redis:
      time-to-live: 45s
      cache-null-values: false
      key-prefix: "catalog:v1:"
```

Use a *cache manager*, the Spring component that supplies named caches, to apply one value format to this cache. Serialization converts an object to bytes for storage; deserialization reconstructs it on a hit. Boot applies the YAML policy to its Redis configuration before invoking the builder customizer. Deriving a configuration from the builder’s defaults lets you change the value format without discarding the configured TTL or prefix.

```mermaid
flowchart LR
    Settings["application.yml"] --> Boot["Boot cache setup"]
    Boot --> Builder["Redis cache builder"]
    Json["Typed JSON serializer"] --> Builder
    Builder --> Manager["RedisCacheManager"]
    Manager --> Cache["productSummaries"]
```

1. **application.yml** sets the cache name, TTL, null policy, and prefix used by **Boot cache setup**.
2. **Boot cache setup** applies those defaults to the **Redis cache builder**.
3. The application attaches the **Typed JSON serializer** to `productSummaries` through the **Redis cache builder**, keeping the configured defaults for the other settings.
4. The builder creates the **RedisCacheManager**. It supplies the named **productSummaries** cache. Creating the cache object does not query PostgreSQL or fill Redis.

`JacksonJsonRedisSerializer` is the Jackson 3 serializer for a known result type. Here every value in `productSummaries` is a `ProductSummary`; the application does not need to embed arbitrary Java type names in the payload.

```java
package com.example.catalog;

public record ProductSummary(long id, String name, int priceCents) {
}
```

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.cache.autoconfigure.RedisCacheManagerBuilderCustomizer;
import org.springframework.cache.annotation.EnableCaching;
import org.springframework.context.annotation.Bean;
import org.springframework.data.redis.serializer.JacksonJsonRedisSerializer;
import org.springframework.data.redis.serializer.RedisSerializationContext;

@SpringBootApplication
@EnableCaching
public class CatalogApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(CatalogApplication.class, arguments);
    }

    @Bean
    RedisCacheManagerBuilderCustomizer productSummaryValues() {
        return builder -> {
            var serializer = new JacksonJsonRedisSerializer<>(ProductSummary.class);
            var values = RedisSerializationContext.SerializationPair
                    .fromSerializer(serializer);
            var configuration = builder.cacheDefaults()
                    .serializeValuesWith(values);
            builder.withCacheConfiguration("productSummaries", configuration);
        };
    }
}
```

Put the read annotation on a public service method. `@Cacheable` means a hit can skip the method body. The expression `#p0` selects the first argument by position, so it works without relying on Java parameter names being available at runtime. The cache name identifies the kind of answer; the argument identifies which product. With this configuration, product `42` uses the Redis key `catalog:v1:productSummaries::42`.

```java
package com.example.catalog;

import org.springframework.cache.annotation.Cacheable;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class ProductQueries {

    private final JdbcClient jdbc;

    public ProductQueries(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Cacheable(cacheNames = "productSummaries", key = "#p0") // One public summary per product.
    public ProductSummary find(long productId) {
        return jdbc.sql("""
                SELECT id, name, price_cents
                FROM products
                WHERE id = :id
                """)
                .param("id", productId)
                .query((row, rowNumber) -> new ProductSummary(
                        row.getLong("id"),
                        row.getString("name"),
                        row.getInt("price_cents")))
                .optional()
                .orElseThrow(() -> new ResponseStatusException(
                        HttpStatus.NOT_FOUND, "Product " + productId + " not found"));
    }
}
```

Call the service from another bean. The controller receives Spring’s wrapped reference to `ProductQueries`, not an instance that the controller constructed itself.

```java
package com.example.catalog;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ProductController {

    private final ProductQueries queries;

    public ProductController(ProductQueries queries) {
        this.queries = queries;
    }

    @GetMapping("/products/{productId}")
    public ProductSummary get(@PathVariable("productId") long productId) {
        return queries.find(productId);
    }
}
```

Start the application with `mvn spring-boot:run`, then call the endpoint twice. Both responses contain the same summary. The response bodies alone cannot prove that the second call skipped SQL; you will verify that next.

```bash
curl -fsS http://localhost:8080/products/42
curl -fsS http://localhost:8080/products/42
```

**Key points**
- Apply the cache policy and the value format together; changing one should not reset the other.
- Use a predictable key and one well-defined value type per cache.
- Call the annotated method through another Spring bean so the cache can intercept it.

## Under the Hood

At startup, `@EnableCaching` enables Spring’s annotation-based cache infrastructure. In the default proxy mode, `ProxyCachingConfiguration` registers a `BeanFactoryCacheOperationSourceAdvisor`, an `AnnotationCacheOperationSource`, and a `CacheInterceptor`. The operation source reads cache annotations as metadata: which method is cacheable, which cache it names, and which expression supplies the key. The advisor connects matching methods to the interceptor, the component that runs before and after the target method.

Spring exposes `ProductQueries` through a *proxy*, an object that accepts calls and can run extra work before passing them to the target. The controller holds that proxy reference. Spring builds the proxy and the named cache at startup, but it computes the key and looks up the value at request time. No startup step knows which product the first request will ask for.

```mermaid
sequenceDiagram
    participant Web as Controller
    participant Advice as Cache interceptor
    participant Cache as Redis cache
    participant Store as Redis
    participant Load as Product queries
    Web->>Advice: find 42 through proxy
    Advice->>Cache: get key 42
    Cache->>Store: GET prefixed key
    Store-->>Cache: Bytes or no value
    Cache-->>Advice: Summary or miss
    alt Hit
        Advice-->>Web: Cached summary
    else Miss
        Advice->>Load: Invoke find 42
        Load-->>Advice: Loaded summary
        Advice->>Cache: Put summary
        Cache->>Store: SET key with expiry
        Store-->>Cache: Write reply
        Cache-->>Advice: Put completed
        Advice-->>Web: Loaded summary
    end
```

1. The **Controller** calls `find(42)` through the proxy, so the **Cache interceptor** runs before the method body.
2. The **Cache interceptor** resolves the named **Redis cache** and evaluates `#p0` to obtain `42`. It asks the cache for that key.
3. The **Redis cache** adds the prefix and sends a `GET` to **Redis**. **Redis** returns bytes or indicates that there is no value.
4. The **Redis cache** turns found bytes into a `ProductSummary` and returns it to the **Cache interceptor**; if there are no bytes, it reports a miss.
5. On a hit, the **Cache interceptor** returns the cached summary to the **Controller**. It does not call **Product queries**.
6. On a miss, the **Cache interceptor** invokes **Product queries**. That method executes the JDBC query and returns the loaded summary. If the method throws, the later put does not run.
7. The **Cache interceptor** asks the **Redis cache** to put the returned value. The cache serializes it and sends `SET` with an expiration to **Redis**, which replies to acknowledge the write.
8. The **Redis cache** finishes the put. The **Cache interceptor** then returns the loaded summary to the **Controller**. The picture shows a successful write, not the default error path.

On the read path, `CacheInterceptor.invoke` delegates to the execution logic in `CacheAspectSupport`. That logic uses a `CacheResolver` to obtain the cache for the operation. The usual resolver looks up the named cache through the `CacheManager`; here, `RedisCacheManager` supplies a `RedisCache`. Spring evaluates the expression against the method arguments for this invocation. The logical key is a number, but the cache converts it to text, adds the configured prefix and cache name, and serializes the resulting string into bytes.

`RedisCache` delegates the byte-level access to a `RedisCacheWriter`. The writer obtains a connection through the `RedisConnectionFactory`. Here the factory is `LettuceConnectionFactory`, and Lettuce handles the network exchange. Redis looks up the prefixed key in its keyspace, the set of keys in the selected Redis database. The entry stores the JSON bytes as a Redis string value, with expiration information maintained by Redis. Neither PostgreSQL nor the Redis server knows that those bytes represent a Java record.

The Java request is synchronous. The servlet request thread waits for the Redis reply and performs the value conversion on the calling path. Lettuce uses Netty event-loop threads to handle socket I/O; those are not the threads that execute `ProductQueries.find`. On a miss, the request thread also waits for JDBC and the subsequent Redis write. A slow hit can therefore occupy a request thread even when the database is idle.

The miss path is a read, a load, and a write. Redis does not hold a lock across those steps. Two application instances can both receive a miss, both query PostgreSQL, and both write the result. Likewise, a cache manager existing at startup says nothing about Redis availability when an actual request arrives.

### See It Yourself

Enable JDBC statement logging for the local run. The Redis `TTL` command reports how many seconds remain for a key; `-2` means the key does not exist. Run the two requests close together so the key does not expire between them.

```yaml
logging:
  level:
    org.springframework.jdbc.core.JdbcTemplate: DEBUG
```

```bash
docker exec catalog-redis redis-cli DEL catalog:v1:productSummaries::42
curl -fsS http://localhost:8080/products/42
docker exec catalog-redis redis-cli GET catalog:v1:productSummaries::42
docker exec catalog-redis redis-cli TTL catalog:v1:productSummaries::42
curl -fsS http://localhost:8080/products/42
```

Look for the product `SELECT` in the application log on the first request, not the second. To watch proxy behavior directly, set breakpoints in `CacheInterceptor.invoke` and `ProductQueries.find`. Both requests reach the interceptor; only the miss reaches the method body. After the TTL expires, the next request reaches both again.

**Key points**
- Startup builds the proxy and cache objects; requests compute keys and move bytes.
- A hit skips the target method, but still pays for Redis I/O and deserialization.
- A miss is a `GET`, a load, and a `SET`, not one atomic operation.

## Invalidate After a Committed Write

*Invalidation* removes a cached answer so the next read rebuilds it. Rename the product in PostgreSQL rather than trying to maintain its authoritative state in Redis. The important question is not whether the update statement ran. It is whether the transaction committed, making the new name visible to other database transactions.

This first version deletes the cache entry while the transaction is still open. Do not wire it into the application. Explicit eviction makes the ordering problem visible without depending on the order of Spring’s cache and transaction advice.

```java
package com.example.catalog;

import java.util.Objects;
import org.springframework.cache.CacheManager;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.annotation.Transactional;

public class PrematureProductRenames {

    private final JdbcClient jdbc;
    private final CacheManager caches;

    public PrematureProductRenames(JdbcClient jdbc, CacheManager caches) {
        this.jdbc = jdbc;
        this.caches = caches;
    }

    @Transactional
    public void rename(long productId, String name) {
        jdbc.sql("UPDATE products SET name = :name WHERE id = :id")
                .param("name", name)
                .param("id", productId)
                .update();
        Objects.requireNonNull(caches.getCache("productSummaries"))
                .evict(productId); // Wrong: the database transaction has not committed.
    }
}
```

With PostgreSQL’s normal `READ COMMITTED` isolation, a plain `SELECT` from another transaction can still see the previously committed row after that premature deletion. It can fill Redis with `Desk Lamp` before the new name, `Reading Lamp`, becomes visible. The writer then commits, but the old copy is back.

```mermaid
flowchart TD
    Update["Update product in PostgreSQL"] --> Decision{"When is the key deleted?"}
    Decision -->|Before commit| DropEarly["Delete old cache key"]
    DropEarly --> ReadOld["Reader loads old committed row"]
    ReadOld --> RefillOld["Reader stores old summary"]
    RefillOld --> CommitLate["Writer commits after refill"]
    Decision -->|After commit| CommitFirst["Writer commits before delete"]
    CommitFirst --> DropAfter["Delete cached summary"]
    DropAfter --> Reload["Later miss loads new summary"]
```

1. **Update product in PostgreSQL** changes the row inside an open transaction. **When is the key deleted?** determines what another request can load after the key disappears.
2. In the before-commit branch, **Delete old cache key** creates a miss before the new row is visible. **Reader loads old committed row** because its plain query only sees committed data.
3. **Reader stores old summary** puts the stale answer back. **Writer commits after refill**, but nothing in this branch removes the refilled value.
4. In the after-commit branch, **Writer commits before delete** makes the new row visible first. **Delete cached summary** then removes the key, so **Later miss loads new summary** when its query starts after the commit.

Publish a local application event inside the transaction. A *transactional event listener* is a Spring listener that runs at a specified transaction phase. Use `AFTER_COMMIT` so a rollback does not delete a valid cached copy. This event is not a durable message; it coordinates work within the Java process handling the write.

```java
package com.example.catalog;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class ProductRenames {

    public record ProductRenamed(long productId) {
    }

    private final JdbcClient jdbc;
    private final ApplicationEventPublisher events;

    public ProductRenames(JdbcClient jdbc, ApplicationEventPublisher events) {
        this.jdbc = jdbc;
        this.events = events;
    }

    @Transactional
    public void rename(long productId, String name) {
        int updated = jdbc.sql("UPDATE products SET name = :name WHERE id = :id")
                .param("name", name)
                .param("id", productId)
                .update();

        if (updated == 0) {
            throw new ResponseStatusException(
                    HttpStatus.NOT_FOUND, "Product " + productId + " not found");
        }

        events.publishEvent(new ProductRenamed(productId));
    }
}
```

```java
package com.example.catalog;

import java.util.Objects;
import org.springframework.cache.Cache;
import org.springframework.cache.CacheManager;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

@Component
public class ProductSummaryInvalidation {

    private final Cache summaries;

    public ProductSummaryInvalidation(CacheManager cacheManager) {
        this.summaries = Objects.requireNonNull(
                cacheManager.getCache("productSummaries"));
    }

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void removeSummary(ProductRenames.ProductRenamed event) {
        summaries.evict(event.productId()); // Delete only after PostgreSQL commits.
    }
}
```

After-commit eviction closes the early-delete window; it does not give strict freshness. A reader can miss, read the old row, and pause before writing Redis. A writer can then commit and evict, after which the paused reader can put the old value back. Another failure is simpler: the process exits after the commit and before the delete, or Redis cannot accept the delete. Nothing rolls back the committed rename in those cases.

For this public summary, accept those limits and retain the TTL. If a missed invalidation must be delivered even after a restart, persist an invalidation record in the same database transaction as the rename and have a separate worker retry delivery. That fixes the lost-notification problem, not the stale-refill race. If a reader must see the committed price before charging a customer, perform that read against the authoritative store instead.

**Key points**
- Delete a cached product summary after the database transaction commits.
- After-commit eviction does not stop an earlier reader from refilling an old value.
- Keep a TTL because a write can commit even when invalidation fails.

## What Redis Caching Is NOT

Caching changes the read path. It does not move ownership of the data, cover every Java call, or give the application unlimited capacity during a failure. Treat those as three separate decisions.

```mermaid
flowchart TD
    Request["A read needs an answer"] --> Fresh{"Can it use an older copy?"}
    Fresh -->|No| Source["Query PostgreSQL"]
    Fresh -->|Yes| Proxy["Call the proxied service"]
    Proxy --> Redis{"Does Redis answer?"}
    Redis -->|Yes| Normal["Use normal hit or miss path"]
    Redis -->|No| Policy["Apply the outage policy"]
```

1. **A read needs an answer** starts with **Can it use an older copy?** This is a business requirement, not a cache setting.
2. If it cannot, **Query PostgreSQL** directly so Redis does not decide which version the caller sees.
3. If it can, **Call the proxied service** so Spring intercepts the call and evaluates **Does Redis answer?** by making the cache request.
4. If Redis replies, **Use normal hit or miss path**: a reply can contain a value or report that the key is absent.
5. If Redis cannot answer, **Apply the outage policy**. A timeout is an error, not a miss, unless the application explicitly chooses to handle it as one.

### Not the Source of Truth

A catalog page can display a recently replaced price. An order submission cannot charge that price just because Redis returned it. Keep those operations on distinct read paths. In the example, `ProductQueries.find` is for display. A checkout operation should load the current price from PostgreSQL as part of its own business operation, not reuse the cached display method.

Redis can also remove a key before its TTL. *Memory eviction* is Redis removing entries when memory reaches a configured limit and the selected policy permits removal. Under a policy that does not permit eviction, writes that need more memory can fail instead. Set a memory limit and policy deliberately for a cache workload; do not assume all entries survive until expiration.

### Not an Interceptor for Every Java Call

Self-invocation means an object calls another method on itself. A call through `this` does not go back through Spring’s proxy. The following class illustrates the problem; it is not part of the running application. Even if registered as a Spring bean, calling `findForDisplay` would execute `load` without applying the annotation on `load`.

```java
package com.example.catalog;

import org.springframework.cache.annotation.Cacheable;

public class SelfInvokingProductQueries {

    public ProductSummary findForDisplay(long productId) {
        return this.load(productId); // Wrong: this call bypasses Spring's proxy.
    }

    @Cacheable(cacheNames = "productSummaries", key = "#p0")
    public ProductSummary load(long productId) {
        return new ProductSummary(productId, "Desk Lamp", 3499);
    }
}
```

The right boundary is the call already shown in `ProductController`: inject `ProductQueries` and call `queries.find(productId)`. The same rule applies if the caller is another service instead of a controller. With a class-based proxy, keep the advised method non-final; Spring cannot intercept a final method by overriding it.

### Not a Shield Against Overload

A *cache stampede* is a burst of concurrent loads for the same answer after a popular entry expires. The cache is healthy, but many callers miss before any of them finishes writing the replacement. The same pressure can appear across many keys at once after a deploy that changes the key prefix. Start with bounded database concurrency; for a known set of hot keys, consider spreading out expiration or warming only a measured set of keys. Do not assume a cache annotation provides one loader across application instances.

Outages create a different load pattern. With Spring’s default `SimpleCacheErrorHandler`, a cache access error is propagated. A failed `GET` can stop the read before it reaches JDBC, and a failed `SET` can turn a successful database read into a failed request. You can configure a `CacheErrorHandler` to treat selected read errors as misses or ignore selected put errors. Do that only after deciding how many fallback reads PostgreSQL can absorb. Otherwise, a Redis outage converts cache hits into database work exactly when request threads are already waiting on timeouts. Measure Redis errors separately from misses and do not silently ignore eviction failures.

**Key points**
- Read authoritative data for decisions that cannot tolerate stale values.
- Proxy interception depends on how the method is called, not just where the annotation appears.
- Plan for both a healthy cache with synchronized misses and an unhealthy cache that cannot reply.

## Putting It All Together

For the catalog, the contract is narrow: one public summary per product, keyed by product ID, stored as typed JSON for 45 seconds, and invalidated after a committed rename. The write path owns the authoritative row. The cache is a read optimization, with a failure policy you can test before sending production traffic to it.

```mermaid
flowchart LR
    Read["GET product 42"] --> Cache["Shared summary cache"]
    Cache -->|Hit| Return["Return summary"]
    Cache -->|Miss| Load["Load from PostgreSQL"]
    Load --> Fill["Store with 45 second TTL"]
    Fill --> Return
    Rename["Rename product 42"] --> Commit["Commit in PostgreSQL"]
    Commit --> Delete["Delete product 42 key"]
    Delete -->|Removes entry| Cache
```

1. **GET product 42** checks the **Shared summary cache**, which both application instances use. On a hit, **Return summary** completes the read without SQL.
2. On a miss, **Load from PostgreSQL** retrieves the row. **Store with 45 second TTL** fills the cache, then **Return summary** completes the read.
3. **Rename product 42** takes the separate write path. **Commit in PostgreSQL** makes the new name authoritative.
4. **Delete product 42 key** removes the entry from the **Shared summary cache**. For a later read, that sends the request down the miss path unless another request has already filled the key.

Verify behavior by looking at side effects, not just response bodies. On a cold read, observe one product query and a Redis key with a positive TTL. On a warm read, observe the same summary without the query. Invoke `ProductRenames.rename` through its Spring bean and check that the next read returns the new name. A manual SQL `UPDATE` does not exercise the listener; it bypasses the application write path entirely.

Check what happens when Redis is unavailable before deciding to fall back. In the local setup, stopping the container and making one request shows the default failure path. Restart Redis with the original command to continue; because this disposable container does not preserve the example’s cache data, the next read fills a cold cache.

```bash
docker stop catalog-redis
curl -sS -i http://localhost:8080/products/42
```

Before rolling the cache out, measure the share of cache lookups that hit, Redis latency and errors, database query volume, and high-percentile request latency. Compare those signals under similar traffic, including a cold-cache run. A good hit rate is not enough if request latency rises or the database cannot survive a set of simultaneous misses.

Keep deployments in mind as well. If a release changes the JSON in a way old and new instances cannot both read, use a new prefix such as `catalog:v2:` rather than sharing incompatible bytes during a rolling deploy. A new prefix means a cold cache, and overlapping versions use different keys. Keep the database load within capacity during that overlap, and remember that an eviction in one namespace does not clear entries in the other.

**Key points**
- Verify cold reads, warm reads, committed renames, and Redis outages separately.
- Judge success by database work avoided and request latency under load, not by hit rate alone.
- Treat a payload-version change as both a compatibility decision and a cold-cache event.
