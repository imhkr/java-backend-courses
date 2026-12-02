# Caching Abstraction

The catalog page shows a product’s name. Every time someone opens product `42`, the Java application asks PostgreSQL for `Trail Bottle`. The name changes occasionally, but even a hundred requests for the same unchanged name cause a hundred reads.

You could add a map to the controller. That would save reads, but now the controller has to decide how long to keep each name, how many names fit in memory, and what happens when an editor renames a product. The next controller that needs the same name would have to share those rules or write its own.

Instead, you put the reuse rule on `ProductSummaries.find`. The first request reads PostgreSQL and saves the result. The next request for product `42` can return that saved result without running `find` at all.

When an editor renames the product, the write still goes to PostgreSQL. The application removes the saved copy so the next read can fetch the new name. The catalog gets cheaper reads; the checkout path, which needs current information, stays out of this cache.

**Spring’s caching abstraction lets you declare which method results to reuse and when to discard them, while a separate provider stores the copies.**

## Choose What to Reuse

A *cache* stores copies that the application can rebuild. In this example, PostgreSQL is the *source of truth*: if the database and the cache disagree, the database decides what the product is called. That makes it safe to start with an empty cache or to lose every cached entry when the application restarts.

A *cache key* identifies one entry within a named cache. The name `product-summaries` identifies the group of entries, and the product ID `42` identifies one entry in that group. The stored value is a `ProductSummary` containing the ID and display name. A *hit* means the entry is available; a *miss* means the application must fetch it.

This approach is called *cache-aside*: the application checks for a copy, reads the source on a miss, and saves the result for a later request. Spring can perform those steps around your method, leaving the method itself responsible only for loading the data.

```mermaid
flowchart TD
    A["Read summary"] --> B["Look up product ID"]
    B -->|"Hit"| E["Return summary"]
    B -->|"Miss"| C["Read PostgreSQL"]
    C --> D["Save copy"]
    D --> E
```

1. **Read summary** starts with a product ID supplied by the caller.
2. **Look up product ID** checks the `product-summaries` cache for that ID.
3. On a **Hit**, **Return summary** gives the caller the saved copy without reading PostgreSQL.
4. On a **Miss**, **Read PostgreSQL** fetches the row because there is no copy to reuse.
5. **Save copy** stores the successful result under that product ID, then **Return summary** gives the caller that same result.

The useful question is not “Is this query slow?” It is “Will we ask the same question again before the answer changes?” A cheap query called repeatedly for a small set of products can be a good candidate. A search whose filters vary on nearly every request can fill memory with entries that never get a second hit.

A key must include every input that changes the answer. A bare product ID works here because IDs are global and every caller sees the same display name. If product IDs are only unique within a tenant, the key must include the tenant ID as well, and the database query must use both IDs. Otherwise a hit can return a different tenant’s data without ever running the query.

Spring separates this identity decision from storage. `org.springframework.cache.Cache` is the interface for operations on one named cache, such as looking up, storing, and removing an entry. `CacheManager` resolves a cache by name. The *provider* supplies the actual storage and policies such as how many entries to keep. Here, Caffeine stores entries in the memory of one Java process.

**Key points**
- Cache a result when callers repeat the same lookup and can tolerate a slightly old answer.
- A cache key identifies the whole answer, not just its most obvious argument.
- Spring defines the cache operations; the provider decides how entries are stored and retained.

## Cache Product Lookups

Use Spring Boot dependency management with `org.springframework.boot:spring-boot-starter-webmvc`, `org.springframework.boot:spring-boot-starter-jdbc`, and `org.springframework.boot:spring-boot-starter-cache`. Add `com.github.ben-manes.caffeine:caffeine` and the PostgreSQL driver, `org.postgresql:postgresql`. The web starter exposes the example over HTTP, while the JDBC starter supplies `JdbcClient` for running SQL.

The application class enables annotation-driven caching. Adding Caffeine to the classpath is not enough: `@EnableCaching` tells Spring to process the cache annotations on your beans.

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cache.annotation.EnableCaching;

@SpringBootApplication
@EnableCaching
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }
}
```

In `application.yml`, declare the named cache and its storage policy. *Expiration* makes a copy unavailable once it reaches a configured age. `expireAfterWrite=60s` measures that age from when Caffeine inserts or replaces the cache entry, not from when the row changed in PostgreSQL.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/catalog
    username: catalog
    password: ${CATALOG_DB_PASSWORD}
  cache:
    type: caffeine
    cache-names:
      - product-summaries
    caffeine:
      spec: "maximumSize=10000,expireAfterWrite=60s"
```

Create a local PostgreSQL database named `catalog`, owned by a login named `catalog`. Save this script as `catalog-schema.sql` to initialize it. The primary key makes the meaning of product ID `42` unambiguous across the example.

```sql
CREATE TABLE catalog_product (
    product_id bigint PRIMARY KEY,
    display_name text NOT NULL
);

INSERT INTO catalog_product (product_id, display_name)
VALUES (42, 'Trail Bottle'), (43, 'Camp Mug');
```

The returned value is an immutable snapshot: neither component can change after construction. That matters for an in-process cache because callers can receive the same object reference. A mutable object would let one caller accidentally edit what the next caller sees without changing PostgreSQL.

```java
package com.example.catalog;

public record ProductSummary(long productId, String displayName) {
}
```

`ProductSummaryStore` owns the SQL. PostgreSQL’s `RETURNING` clause hands back the row affected by the update, so a rename does not need a second query. Both methods expect exactly one row; a missing ID raises an exception rather than producing a summary that could be mistaken for a successful lookup.

```java
package com.example.catalog;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class ProductSummaryStore {

    private final JdbcClient jdbc;

    public ProductSummaryStore(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public ProductSummary find(long productId) {
        return jdbc.sql("""
                SELECT product_id, display_name
                FROM catalog_product
                WHERE product_id = :productId
                """)
                .param("productId", productId)
                .query((row, rowNumber) -> new ProductSummary(
                        row.getLong("product_id"), row.getString("display_name")))
                .single();
    }

    public ProductSummary rename(long productId, String displayName) {
        return jdbc.sql("""
                UPDATE catalog_product
                SET display_name = :displayName
                WHERE product_id = :productId
                RETURNING product_id, display_name
                """)
                .param("productId", productId)
                .param("displayName", displayName)
                .query((row, rowNumber) -> new ProductSummary(
                        row.getLong("product_id"), row.getString("display_name")))
                .single();
    }
}
```

Place the cache rules on the service. `@Cacheable` can return a stored value without calling the method. `@CacheEvict` removes an entry; by default it does so after a successful method return. Both use `#p0`, a Spring Expression Language expression for the first argument. It works without needing the Java parameter name at run time.

```java
package com.example.catalog;

import org.springframework.cache.annotation.CacheEvict;
import org.springframework.cache.annotation.Cacheable;
import org.springframework.stereotype.Service;

@Service
public class ProductSummaries {

    private final ProductSummaryStore store;

    public ProductSummaries(ProductSummaryStore store) {
        this.store = store;
    }

    @Cacheable(cacheNames = "product-summaries", key = "#p0")
    public ProductSummary find(long productId) {
        return store.find(productId);
    }

    @CacheEvict(cacheNames = "product-summaries", key = "#p0") // Remove the read key.
    public ProductSummary rename(long productId, String displayName) {
        return store.rename(productId, displayName);
    }
}
```

The controller depends on the Spring-managed service through constructor injection. These endpoints are for a local exercise; a real write endpoint would need authorization and input validation.

```java
package com.example.catalog;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/products")
public class CatalogController {

    private final ProductSummaries summaries;

    public CatalogController(ProductSummaries summaries) {
        this.summaries = summaries;
    }

    @GetMapping("/{productId}/summary")
    public ProductSummary find(@PathVariable("productId") long productId) {
        return summaries.find(productId);
    }

    @PutMapping(path = "/{productId}/display-name", consumes = "text/plain")
    public ProductSummary rename(
            @PathVariable("productId") long productId, @RequestBody String displayName) {
        return summaries.rename(productId, displayName);
    }
}
```

```mermaid
flowchart TD
    A["CatalogController"] --> B["ProductSummaries"]
    B -->|"Cache rules"| C["product-summaries"]
    B -->|"Load or change"| D["ProductSummaryStore"]
    D --> E["PostgreSQL"]
```

1. **CatalogController** turns an HTTP request into a read or rename call on **ProductSummaries**.
2. The cache rules on **ProductSummaries** tell Spring to look up or remove an entry in **product-summaries**.
3. **ProductSummaries** calls **ProductSummaryStore** on a read miss or whenever a rename executes. A read hit skips that call.
4. **ProductSummaryStore** sends the selected SQL to **PostgreSQL**, which owns the product row.

The most common mistake on the write path is matching the cache name but not the key. Without an explicit key, the default generator uses both rename arguments, so the eviction targets a different entry from the one the read saved. The following class shows that mistake alongside `@CachePut`, a valid alternative that always executes its method and stores the returned value. These are alternatives to inspect, not a second bean in the running application.

```java
package com.example.catalog;

import org.springframework.cache.annotation.CacheEvict;
import org.springframework.cache.annotation.CachePut;

public class ProductRenameAlternatives {

    private final ProductSummaryStore store;

    public ProductRenameAlternatives(ProductSummaryStore store) {
        this.store = store;
    }

    @CacheEvict(cacheNames = "product-summaries") // Wrong: the key includes displayName.
    public ProductSummary renameWithWrongKey(long productId, String displayName) {
        return store.rename(productId, displayName);
    }

    @CachePut(cacheNames = "product-summaries", key = "#p0") // Publish the returned row.
    public ProductSummary renameAndRefresh(long productId, String displayName) {
        return store.rename(productId, displayName);
    }
}
```

Use eviction when a write can affect what later reads compute or when no one may read the result again. Use `@CachePut` when the write already returns exactly what the read would cache and you want to avoid the next miss. Here, `RETURNING` makes that possible without an extra query. Neither annotation makes the database write and cache change one atomic operation.

**Key points**
- `@Cacheable` can skip the method, `@CacheEvict` removes a copy, and `@CachePut` executes the method and saves its result.
- A read and its corresponding eviction must use the same cache name and the same key.
- Cache immutable return values so callers cannot change a copy that other callers share.

## Under the Hood

A *proxy* is an object Spring supplies in place of a direct reference to a bean. It can run extra code, called *advice*, around a method call. For `ProductSummaries`, the cache advice can decide whether to call the underlying object, called the *target*.

### What Spring Builds at Startup

`@EnableCaching` imports `CachingConfigurationSelector`. In the default proxy mode, the selector brings in `AutoProxyRegistrar` and `ProxyCachingConfiguration`. The registrar enables automatic proxy creation. The configuration registers a `BeanFactoryCacheOperationSourceAdvisor`, an `AnnotationCacheOperationSource`, and a `CacheInterceptor`.

The *advisor* pairs a method-matching rule with the code to run on matching calls. `AnnotationCacheOperationSource` reads annotations such as `@Cacheable` and describes their operations: cache names, key expressions, and whether to read, put, or evict. Spring can reuse this method metadata across calls. It is separate from the product entries and contains no product data.

As Spring creates beans, the automatic proxy creator checks which ones match the advisor. `ProductSummaries` has annotated public methods and implements no service interface, so Spring creates a subclass proxy. The controller receives that proxy. Boot also configures a `CaffeineCacheManager` for the selected provider, and the named cache is available without querying PostgreSQL. Starting the application does not populate it.

### What Happens on a Call

The following trace is for the plain, synchronous `find` method in the running example. The caller waits for a result on the same request thread; enabling caching does not hand the query to a background thread.

```mermaid
sequenceDiagram
    participant U as Controller
    participant P as Proxy
    participant A as Cache advice
    participant C as Caffeine cache
    participant T as Target
    U->>P: Find product 42
    P->>A: Intercept find
    A->>C: Get key 42
    alt Cache hit
        C-->>A: Stored summary
    else Cache miss
        C-->>A: No entry
        A->>T: Invoke find
        T-->>A: Return loaded summary
        A->>C: Put key 42
    end
    A-->>P: Return summary
    P-->>U: Return summary
```

1. **Controller** calls `find(42)` on **Proxy**, the object it received through constructor injection.
2. **Proxy** passes the call to **Cache advice**. `CacheInterceptor.invoke` receives a `MethodInvocation`, which describes the call and can proceed to the target. The interceptor delegates cache decisions to `CacheAspectSupport`.
3. **Cache advice** resolves `product-summaries` through `SimpleCacheResolver`, which calls `CacheManager.getCache`. It evaluates `#p0` to the first argument, a boxed `Long` with value `42`, then calls `Cache.get` on **Caffeine cache**. The Spring `CaffeineCache` adapter checks the native cache with `getIfPresent`.
4. On a **Cache hit**, **Caffeine cache** returns the stored summary to **Cache advice** via a `Cache.ValueWrapper`. The advice does not proceed to the target.
5. On a **Cache miss**, **Caffeine cache** returns no wrapper to **Cache advice**. The absence of a wrapper signals that no entry exists.
6. **Cache advice** proceeds to **Target**. The target calls `ProductSummaryStore.find`; `JdbcClient` binds `42` to the SQL parameter, runs the query, and maps the returned row.
7. **Target** returns the loaded summary to **Cache advice**. If the query throws instead, there is no successful result to store.
8. **Cache advice** calls `Cache.put` on **Caffeine cache** with key `42`. The next read on this process can find the saved result.
9. **Cache advice** hands the summary to **Proxy**, whether it came from the cache or from the target.
10. **Proxy** returns the summary to **Controller**. The controller can produce the same HTTP response on both paths; the database work is what changes.

If you omit `key`, Spring’s default `SimpleKeyGenerator` uses `SimpleKey.EMPTY` for no arguments, the argument itself for one non-null, non-array argument, and a `SimpleKey` built from the arguments otherwise. It does not add the method name. That explains both the failed two-argument eviction and another possible mistake: two methods using the same cache can collide if they use the same key for different kinds of results.

The rename follows a different path through the same interception machinery. The advice lets the target execute first. On a normal return, it removes key `42`; if the target throws, that default after-invocation eviction does not run. A normal Java return and a database commit are different moments when the call participates in a larger transaction.

### See It Yourself

Export `CATALOG_DB_PASSWORD` with the password for your local PostgreSQL login. Then initialize the database once and start the application with cache and JDBC logging turned up:

```bash
PGPASSWORD="$CATALOG_DB_PASSWORD" \
  psql -h localhost -U catalog -d catalog -v ON_ERROR_STOP=1 -f catalog-schema.sql

mvn spring-boot:run \
  '-Dspring-boot.run.arguments=--logging.level.org.springframework.cache.interceptor=TRACE --logging.level.org.springframework.jdbc.core=DEBUG'
```

Set breakpoints in `CacheInterceptor.invoke`, `CaffeineCache.lookup`, and `ProductSummaryStore.find`. Request `/products/42/summary` twice on a fresh process, before the entry expires. Both calls reach the interceptor and lookup. Only the first reaches the store. The JDBC log gives you a second way to check for the `SELECT`.

**Key points**
- Startup creates the proxy, cache rules, and storage; the first miss creates the product entry.
- A hit skips the target method, not just the SQL inside it.
- A correct-looking HTTP response does not prove caching works; check whether the load executes.

## Run the Cache in Production

### Budget for Memory and Misses

`maximumSize=10000` is an entry-count limit, not a heap budget. Ten thousand small summaries cost less than ten thousand object graphs with lists and child records. Because this cache is in the Java process, each application instance holds its own entries and pays its own memory cost. Restarting an instance leaves it with an empty cache.

Expiration sets the age of the copy, not the age of the source data. A Caffeine entry written at noon can be reused for up to 60 seconds unless it is removed earlier. If the load itself read old data, its copy can still be old when that timer starts. Choose a duration from what the page can tolerate when explicit invalidation fails, not from the hit rate you want to report.

A *cache stampede* happens when many requests miss for the same entry at once and each does the same expensive work. The default `@Cacheable` path checks, loads, and stores in separate steps. If three requests miss before the first query finishes, all three can query PostgreSQL. On a busy restart or at expiration, that extra work can fill the JDBC connection pool and make unrelated requests wait.

For a hot key in the Caffeine example, `sync = true` changes the access path. Instead of a separate read and put, Spring uses `Cache.get` with a value-loading callback. Caffeine coordinates concurrent loads for the same key in that cache instance. To try this without changing the controller, apply the annotation from this alternative to `ProductSummaries.find`.

```java
package com.example.catalog;

import org.springframework.cache.annotation.Cacheable;

public class CoalescingProductSummaries {

    private final ProductSummaryStore store;

    public CoalescingProductSummaries(ProductSummaryStore store) {
        this.store = store;
    }

    @Cacheable(cacheNames = "product-summaries", key = "#p0", sync = true)
    public ProductSummary find(long productId) {
        return store.find(productId); // Concurrent callers can share one load.
    }
}
```

Those callers still wait for the load. This trades duplicate database work for waiting on the same result; it does not make a slow query faster. And because each process has its own Caffeine cache, a fleet of fresh instances can still load product `42` once per instance. A shared cache such as Redis can give instances a common set of entries, but it adds network latency, serialization, and another dependency that can fail. Sharing entries does not by itself give you coordination for every read and write.

### Invalidate After Commit, Then Account for Races

*Invalidation* means removing a copy that may no longer be correct. In the local example, in the absence of an enclosing transaction, the update runs in auto-commit mode before the eviction. If you later call that same method inside a larger transaction, its successful return no longer proves the database committed. Removing the copy too early gives readers a chance to refill it from the still-committed old row.

If the write participates in a larger Spring-managed transaction, one option is a transaction-bound application event: publish an event during the write, then handle it only after commit. Route the edit through an injected `TransactionalProductRenames` bean instead of `ProductSummaries.rename` when using this variant.

```java
package com.example.catalog;

import java.util.Objects;

import org.springframework.cache.CacheManager;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

@Service
public class TransactionalProductRenames {

    private final ProductSummaryStore store;
    private final ApplicationEventPublisher events;
    private final CacheManager cacheManager;

    public TransactionalProductRenames(
            ProductSummaryStore store,
            ApplicationEventPublisher events,
            CacheManager cacheManager) {
        this.store = store;
        this.events = events;
        this.cacheManager = cacheManager;
    }

    @Transactional
    public ProductSummary rename(long productId, String displayName) {
        ProductSummary updated = store.rename(productId, displayName);
        events.publishEvent(new ProductRenamed(productId));
        return updated;
    }

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void invalidate(ProductRenamed event) {
        Objects.requireNonNull(
                cacheManager.getCache("product-summaries"), "Missing product-summaries cache")
                .evict(event.productId()); // Run after commit, not after the inner method returns.
    }

    public record ProductRenamed(long productId) {
    }
}
```

This listener does not run on rollback. It is also local to the application; it does not clear Caffeine entries on other instances. If invalidation fails after commit, the database change is already permanent. Use this approach to fix the ordering of the local eviction, not as a promise of delivery or cross-instance consistency.

There is a second race even if you get the commit ordering right. A reader that fetched the old row before the writer committed can save its result after the writer removes the entry.

```mermaid
sequenceDiagram
    participant R as Reader
    participant C as Cache
    participant W as Writer
    participant D as PostgreSQL
    R->>C: Get key 42
    C-->>R: Miss
    R->>D: Select product 42
    D-->>R: Old display name
    W->>D: Update and commit product 42
    D-->>W: Commit succeeds
    W->>C: Evict key 42
    R->>C: Put old summary
```

1. **Reader** looks up key `42` in **Cache**.
2. **Cache** reports a **Miss**, so **Reader** cannot reuse a copy.
3. **Reader** selects product `42` from **PostgreSQL**.
4. **PostgreSQL** returns the **Old display name** because the new one has not been committed. **Reader** has the result but has not put it in the cache yet.
5. **Writer** updates product `42` and commits in **PostgreSQL**.
6. **PostgreSQL** confirms that the commit succeeds, so the new name is now available to subsequent reads of the row.
7. **Writer** evicts key `42` from **Cache**. That removes any entry already there, not a result still held by **Reader**.
8. **Reader** puts its **Old summary** in **Cache**, recreating an outdated entry after the eviction.

For display names, accepting that race with a short expiration may be the right trade. For a decision that requires a current value, read the source instead of relying on this pattern. Coordinating duplicate loads with `sync = true` is not a protocol for ordering cache updates with database commits.

Watch the cache and database together under load. Measure hits, misses, and cache access failures along with SQL volume and connection-pool wait time. By default, Spring’s `SimpleCacheErrorHandler` rethrows provider errors: a failed lookup is not automatically treated as a miss. If you choose to fall back to PostgreSQL on lookup failure, size that fallback for an outage rather than assuming every request can suddenly take the database path. A failed eviction is a different problem: serving the old copy can outlast the provider error.

**Key points**
- Size the cache for the objects it retains and the database for cold-cache traffic.
- Coalescing loads can reduce duplicate SQL without making a slow load faster.
- Invalidate after commit when a transaction surrounds the write, but expect races with in-flight reads.
- Decide separately what to do when lookups fail and when invalidation fails.

## What the Caching Abstraction Is NOT

### Not Advice on Every Method Call

A bean calling one of its own methods is making a *self-invocation*. The call stays on the target object and does not pass through the proxy. In this example, Spring can proxy `WrongProductComparison.find`, but `compare` never crosses that proxy when it calls `this.find`.

```java
package com.example.catalog;

import java.util.List;

import org.springframework.cache.annotation.Cacheable;
import org.springframework.stereotype.Service;

@Service
public class WrongProductComparison {

    private final ProductSummaryStore store;

    public WrongProductComparison(ProductSummaryStore store) {
        this.store = store;
    }

    public List<ProductSummary> compare(long leftId, long rightId) {
        return List.of(this.find(leftId), this.find(rightId)); // Both calls bypass advice.
    }

    @Cacheable(cacheNames = "product-summaries", key = "#p0")
    public ProductSummary find(long productId) {
        return store.find(productId);
    }
}
```

Keep the cacheable operation on `ProductSummaries` and inject it into a separate comparison bean. The service reference now points to the proxy instead of the comparison object calling itself.

```java
package com.example.catalog;

import java.util.List;

import org.springframework.stereotype.Service;

@Service
public class ProductComparison {

    private final ProductSummaries summaries;

    public ProductComparison(ProductSummaries summaries) {
        this.summaries = summaries;
    }

    public List<ProductSummary> compare(long leftId, long rightId) {
        return List.of(summaries.find(leftId), summaries.find(rightId)); // Cross the proxy.
    }
}
```

```mermaid
flowchart TD
    A["WrongProductComparison.compare"] --> B["this.find without advice"]
    B --> C["ProductSummaryStore"]
    D["ProductComparison.compare"] --> E["ProductSummaries proxy"]
    E -->|"Hit"| F["Stored summary"]
    E -->|"Miss"| C
```

1. **WrongProductComparison.compare** calls **this.find without advice** on its own target object.
2. **this.find without advice** calls **ProductSummaryStore** on every lookup, even if the cache already holds the answer.
3. **ProductComparison.compare** calls the injected **ProductSummaries proxy**, giving Spring a chance to apply the cache rules.
4. On a **Hit**, **ProductSummaries proxy** returns the **Stored summary** without calling the store.
5. On a **Miss**, **ProductSummaries proxy** lets the target call **ProductSummaryStore** and caches the successful result.

With class-based proxies, keep the advised method and the class non-final. A `final` method cannot be overridden, so it is silently not advised. A `final` class that needs a subclass proxy prevents that bean from being created.

### Not a Source of Truth

The product cache is disposable. Do not put a change only in the cache and expect PostgreSQL to catch up. Restarting an instance, losing the provider, or removing entries to make room can erase those changes. `rename` writes the row first because a successful catalog edit must outlive the Java process.

### Not an HTTP Cache

An HTTP cache reuses responses according to HTTP rules such as `Cache-Control`. Spring’s method cache reuses a Java return value. A hit here still runs the controller and writes an HTTP response. A request made outside HTTP can use the same service cache, which is why the comparison bean gets the same benefit as the controller.

**Key points**
- Proxy-based caching applies when calls cross the proxy, not when a method calls `this`.
- Cached copies must be disposable; durable edits belong in the database.
- Method caching avoids service work, while HTTP caching can avoid making a request to the service at all.

## Putting It All Together

Run the following requests on a fresh application process. Send the first two within the expiration window so that time does not explain a second database read. Use a new display name so you can distinguish a refreshed read from an old copy.

```bash
curl -fsS -w '\n' http://localhost:8080/products/42/summary
curl -fsS -w '\n' http://localhost:8080/products/42/summary

curl -fsS -w '\n' -X PUT \
  -H 'Content-Type: text/plain' \
  --data-binary 'Alpine Bottle' \
  http://localhost:8080/products/42/display-name

curl -fsS -w '\n' http://localhost:8080/products/42/summary
```

```mermaid
flowchart TD
    A["First GET misses"] --> B["SELECT loads Trail Bottle"]
    B --> C["Second GET hits"]
    C --> D["PUT writes Alpine Bottle"]
    D --> E["Evict key 42"]
    E --> F["Next GET misses"]
    F --> G["SELECT loads Alpine Bottle"]
```

1. **First GET misses** because the new process has no entry for key `42`.
2. **SELECT loads Trail Bottle** from PostgreSQL and Spring saves the returned summary.
3. **Second GET hits** and returns `Trail Bottle` without issuing another `SELECT`.
4. **PUT writes Alpine Bottle** by running the store’s `UPDATE ... RETURNING`.
5. **Evict key 42** removes the old copy after the successful write call.
6. **Next GET misses** because that same key is no longer in the cache.
7. **SELECT loads Alpine Bottle** from the database and fills the cache with the new summary.

The two initial responses should agree, but agreement is not evidence of a hit. Check that there is one `SELECT` for the first two reads, then a new `SELECT` after the rename. If you see no new `SELECT` after the edit and still get the old name, compare the write’s eviction key with the read’s lookup key. A successful `PUT` response reports what the write returned; it does not prove the next reader sees it.

This design earns its keep when a small set of display summaries accounts for repeated reads and a short-lived old name is acceptable. Start with that boundary. If a feature needs stricter freshness, keep it on the authoritative read path rather than inheriting a caching policy just because it uses the same product ID.

**Key points**
- Verify the cold read, warm read, and first read after an edit separately.
- Count source queries as well as checking returned values.
- Reuse results where the freshness trade is acceptable; keep correctness-critical reads out of that cache.
