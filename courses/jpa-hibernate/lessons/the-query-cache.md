# The Query Cache

At 9 a.m., shoppers open the shipping page. Each request asks for the enabled delivery methods for `DE` in the same order. The SQL is simple, but PostgreSQL still executes it for every request. The application spends database connections and network round trips to read a list that changes only when an operator edits the catalog.

Your first fix is to cache `ShippingMethod` entities by ID. In Hibernate, that is the job of the second-level entity cache: it shares entity state across sessions in one application or, with the right provider, across application instances. But the shipping page has a country code, not a list of IDs. Hibernate still asks PostgreSQL which methods match and in what order.

Instead, you opt this one query into caching. The first request for `DE` runs the SQL and saves the ordered result data. A later request, in a different Hibernate session, can reuse that data without running the list SQL. A request for `FR` needs its own result.

Then an operator disables pickup. Hibernate tracks that the `shipping_method` table changed, so a later reader cannot reuse an older cached result for that table. That is the trade: the same parameter values make a result reusable, but a write can make many such results unusable at once.

**Hibernate’s query cache stores the result data of an opted-in query for a specific execution key and reuses it only while Hibernate considers the tables that query depends on unchanged.**

## Cache the Result, Not Just the Entity

A Hibernate `Session` is a unit of work with its own persistence context: the set of managed entities Hibernate is tracking for that session. This is the first-level cache. When a query returns an entity that is already managed, Hibernate uses the existing Java object. That does not mean the session remembers the answer to every query it has run.

An optional second-level entity cache answers a different question: “What state do I have for `ShippingMethod` ID `42`?” It cannot answer “Which delivery methods are enabled for `DE`, and which comes first?” A query cache entry answers the second question for one execution. It keeps the order and can even represent an empty result. An empty hit is not a miss: it says the query ran, matched nothing, and its result is still valid.

The example caches a projection, a result that selects just the fields the page needs. Here those fields are a code and a display name. The cache does not hold a shared, mutable list of managed `ShippingMethod` objects. Hibernate saves result data and uses it to produce the requested Java results. That makes a small projection a good first experiment: you can measure whether the list SQL disappears without also diagnosing how Hibernate loads entities.

```mermaid
flowchart TD
    Page["Shipping page"] --> Query["Enabled methods for DE"]
    Query --> Cache["Shipping query region"]
    Cache --> Hit["Valid result found"]
    Cache --> Miss["No valid result"]
    Hit --> Result["Ordered options"]
    Miss --> DB["PostgreSQL"]
    DB --> Hibernate["Hibernate processes the ordered rows"]
    Hibernate -->|Store result data| Cache
    Hibernate -->|Return assembled options| Result
```
1. The **Shipping page** asks for **Enabled methods for DE**, including their display order.
2. **Enabled methods for DE** checks the **Shipping query region**, the named storage area for these results.
3. **Valid result found** means there is a reusable entry for this execution. Hibernate builds **Ordered options** from it without asking PostgreSQL to run the list query.
4. **No valid result** means Hibernate must query **PostgreSQL**. The entry might be absent, evicted to free space, or older than a recorded table change.
5. **PostgreSQL** supplies rows that Hibernate uses both to populate the **Shipping query region** and to return **Ordered options** to the current caller.

**Key points**
- The first-level cache reuses managed objects, not answers to queries.
- The second-level entity cache looks up entity state by ID; the query cache looks up result data by execution key.
- An ordered projection is a useful starting point because a hit does not need to load entities.

## Opt In One Shipping Query

Enable query caching for the `SessionFactory`, Hibernate’s shared, thread-safe factory for sessions, and then opt in individual queries. For this example, use the Maven dependencies `org.springframework.boot:spring-boot-starter-data-jpa`, `org.hibernate.orm:hibernate-jcache`, `org.ehcache:ehcache` with the Maven classifier `jakarta` (exclude Ehcache’s transitive `org.glassfish.jaxb:jaxb-runtime` and use the Jakarta JAXB runtime supplied by Hibernate), and `org.postgresql:postgresql`. Keep `hibernate-jcache` on the same Hibernate ORM version as `hibernate-core`. JCache is a Java cache API; Hibernate’s `JCacheRegionFactory` adapts it to Hibernate’s cache regions, and Ehcache supplies the storage in this example.

In `application.yml`, assume the PostgreSQL connection is already configured. Set the region factory and provider explicitly, and point Hibernate at the provider configuration. This application enables the shared cache infrastructure but does not mark the `ShippingMethod` entity itself as cacheable.

```yaml
spring:
  jpa:
    properties:
      hibernate.cache.use_second_level_cache: true
      hibernate.cache.use_query_cache: true
      hibernate.cache.region.factory_class: jcache
      hibernate.javax.cache.provider: org.ehcache.jsr107.EhcacheCachingProvider
      hibernate.javax.cache.uri: ehcache.xml
      hibernate.javax.cache.missing_cache_strategy: fail
```

The `hibernate.javax.cache.*` keys are literal Hibernate settings for JCache, not Jakarta Persistence imports. With the missing-cache strategy set to `fail`, provision the regions explicitly rather than letting a typo create a new region. For a single-instance example, put this provider configuration on the classpath as `src/main/resources/ehcache.xml`:

```xml
<config xmlns="http://www.ehcache.org/v3">
    <cache alias="default-query-results-region">
        <resources><heap unit="entries">64</heap></resources>
    </cache>
    <cache alias="shipping-options">
        <expiry><ttl unit="minutes">5</ttl></expiry>
        <resources><heap unit="entries">256</heap></resources>
    </cache>
    <cache alias="default-update-timestamps-region">
        <expiry><none/></expiry>
        <resources><heap unit="entries">1024</heap></resources>
    </cache>
</config>
```

The entry limits and five-minute time to live are example settings, not capacity recommendations. The timestamp region records changes by query space, which for this mapping is a table. Do not evict those markers while they may still be needed to validate results. This sample has one mapped table and a timestamp region with ample room for it. If you add mappings, size that region for all tracked spaces, or use provider settings that prevent eviction there. Expiry belongs on the results, not on their validity markers.

Map the catalog table and define the shape of one returned option. Put each public type in its own source file.

```java
package com.example.shipping;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "shipping_method")
public class ShippingMethod {

    @Id
    private Long id;

    @Column(name = "country_code", nullable = false, length = 2)
    private String countryCode;

    @Column(nullable = false)
    private String code;

    @Column(name = "display_name", nullable = false)
    private String displayName;

    @Column(name = "sort_order", nullable = false)
    private int sortOrder;

    @Column(nullable = false)
    private boolean enabled;

    protected ShippingMethod() {
    }
}
```

```java
package com.example.shipping;

public record ShippingOption(String code, String displayName) {
}
```

Use the Jakarta Persistence API to create the typed query, then unwrap it to Hibernate’s `Query` interface to set the provider-specific options. The constructor expression tells Hibernate to build a `ShippingOption` for each row. This query relies on Hibernate HQL to sort by `m.sortOrder` and `m.id` without selecting them. The ID breaks ties when two methods share a `sortOrder`.

```java
package com.example.shipping;

import java.util.List;

import jakarta.persistence.EntityManager;
import org.hibernate.query.Query;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class ShippingOptionReader {

    private final EntityManager entityManager;

    public ShippingOptionReader(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<ShippingOption> findEnabled(String countryCode) {
        return entityManager.createQuery("""
                select new com.example.shipping.ShippingOption(m.code, m.displayName)
                from ShippingMethod m
                where m.countryCode = :country and m.enabled = true
                order by m.sortOrder, m.id
                """, ShippingOption.class)
                .setParameter("country", countryCode)
                .unwrap(Query.class)
                .setCacheable(true) // Opt this result into the query cache.
                .setCacheRegion("shipping-options")
                .getResultList();
    }
}
```

Here the argument should already be a validated, canonical country code, such as `DE`. Do not let `de`, `DE `, and arbitrary user input consume cache entries for the same intended lookup. `readOnly = true` expresses the transaction’s read-only intent; it does not make the query cacheable. Remove `setCacheable(true)` and this query will not use the query cache even though Hibernate has initialized it.

```mermaid
flowchart LR
    Config["Application configuration"] --> Factory["SessionFactory"]
    Factory --> Regions["Named cache regions"]
    Reader["ShippingOptionReader"] --> Query["Hibernate Query"]
    Query --> Regions
    Query --> Options["ShippingOption list"]
```
1. **Application configuration** enables query caching and selects a provider when Hibernate builds the **SessionFactory**.
2. The **SessionFactory** uses the provider’s **Named cache regions** for result data and table-change markers. The `shipping-options` result region is used when this query selects it.
3. **ShippingOptionReader** binds the country and configures the **Hibernate Query** to cache its result.
4. The **Hibernate Query** uses the **Named cache regions** to check for a reusable result and store data on a miss. Either execution path returns a **ShippingOption list**.

**Key points**
- Configure the provider and enable the feature globally, then opt in queries individually.
- Use a named result region so you can give this query its own capacity, expiry, and eviction policy.
- Keep the projection small and the inputs canonical; `readOnly = true` is not a cache switch.

## Under the Hood

At startup, Hibernate builds the `SessionFactory` from the mappings and settings. `JCacheRegionFactory` connects Hibernate to the provider’s cache manager. `org.hibernate.cache.spi.QueryResultsCache` is Hibernate’s abstraction for cached results; `org.hibernate.cache.spi.TimestampsCache` is the abstraction it uses to track changes to query spaces. Those are separate concerns: an entry can still be present in its result region while no longer being safe to return.

At runtime, Spring supplies an `EntityManager` that delegates to the persistence context associated with the current transaction. In an ordinary servlet application, the caller’s request thread executes `findEnabled` and does the cache lookup. The local provider does not turn a miss into a background refresh. The caller waits for the JDBC query on a miss and for result assembly on either path.

At `createQuery()`, Hibernate obtains an interpretation of the query text. At `getResultList()`, it resolves or reuses the executable select plan. The SQL translation supplies the affected query spaces. For this query, `shipping_method` is the only space. Hibernate can reuse a query plan, which describes how to run a query, without caching any of its answers. It also applies the session’s flush rules: pending changes that must be visible to this query cannot be ignored just because a cache entry exists.

In the standard SQL select path, Hibernate uses `org.hibernate.cache.spi.QueryKey` for the result lookup. The key includes the SQL, bound parameter values, pagination bounds, and applicable execution context such as enabled filters. The result region is the namespace for the lookup. In effect, the key for the unpaged `DE` query is different from the key for `FR` or for a request that takes only the first page. Hibernate binds values for execution; it does not need to interpolate `DE` into the SQL text to distinguish those keys.

```mermaid
sequenceDiagram
    participant App as Reader
    participant H as Hibernate
    participant R as Results
    participant T as Timestamps
    participant DB as PostgreSQL
    App->>H: Execute opted-in query
    H->>R: Look up execution key
    R-->>H: Entry or missing
    opt Entry found
        H->>T: Validate query spaces
        T-->>H: Current or stale
    end
    alt Valid hit
        H->>H: Assemble options from cached rows
        H-->>App: Return options
    else Miss or stale
        H->>DB: Run select with DE
        DB-->>H: Ordered rows
        H->>H: Assemble options and collect cacheable row data
        H->>R: Put completed cache entry
        H-->>App: Return options
    end
```
1. **Reader** tells **Hibernate** to execute the opted-in query. Hibernate prepares the select, applies the flush rules, and derives the execution key and query spaces.
2. **Hibernate** looks up the key in **Results**. **Results** returns the stored entry or reports that it is missing.
3. If an entry exists, **Hibernate** checks **Timestamps** for the spaces used by the query. **Timestamps** supplies the change information that lets Hibernate classify the entry as current or stale.
4. On a valid hit, **Hibernate** assembles options from cached row data and returns them to **Reader**. No list select goes to PostgreSQL.
5. On a miss or stale entry, **Hibernate** sends the select with the `DE` binding to **PostgreSQL**. **PostgreSQL** returns rows in the requested order.
6. **Hibernate** assembles the options and collects cacheable row data as it consumes the JDBC result. When consumption finishes, it puts the completed entry in **Results** and returns the options to **Reader**.

A cached result carries a timestamp. To check it, Hibernate compares it with the last known change markers for the spaces involved. When a marker is at least as recent as the result timestamp, the entry is stale. The query cache does not decide whether a changed row actually matched `country_code = 'DE'`. If a write affects `shipping_method`, a cached `DE` result and a cached `FR` result both depend on that space. This is conservative by design: Hibernate can test a small set of change markers without maintaining an index from every changed row to every cached predicate.

When Hibernate writes mapped data, it knows which spaces the actions affect. Its action queue coordinates timestamp invalidation with writes and transaction completion. Hibernate writes a forward-dated preliminary marker so that results timestamped at or before it fail validation. The marker does not track how long the writer remains in flight. At transaction completion, Hibernate records invalidation for the affected spaces again. Hibernate need not scan the result region to delete every key for the table. A later lookup can reject a stale entry that still occupies storage. The timestamps are cache-coordination metadata, not PostgreSQL row versions or a substitute for transaction isolation.

Hibernate’s query result layout matters when the query returns entities rather than scalars. A shallow layout can keep identifiers and leave entity state to the persistence context, second-level entity cache, or database. A full layout can keep entity row state with the query result, which can make each entry larger. Do not apply the old rule that a query cache stores only entity IDs to every Hibernate 7.4 query. With this lesson’s projection, the relevant data is the selected column values, and Hibernate constructs new `ShippingOption` records; there are no entity IDs to resolve.

### See It Yourself

Add these settings to the existing `application.yml` in a local experiment. SQL logs show what went to the database, bind logs show what made the executions different, and Hibernate statistics count query cache hits, misses, and puts. Bind logging can expose real data; do not leave it enabled for production traffic.

```yaml
spring:
  jpa:
    properties:
      hibernate.generate_statistics: true
logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

Break on `org.hibernate.cache.internal.QueryResultsCacheImpl#get` and `org.hibernate.cache.internal.TimestampsCacheEnabledImpl#isUpToDate`. Starting with an empty query region, call the reader with `DE` in two separate completed transactions. The first call should miss and show the list SQL. The second should reach the timestamp check and hit without printing that select. Then call it with `FR`: even if the SQL text is identical, the binding is different, so it should miss. Hibernate’s `SessionFactory#getStatistics()` exposes `getQueryCacheHitCount()`, `getQueryCacheMissCount()`, and `getQueryCachePutCount()` for comparing the runs.

**Key points**
- Hibernate looks up a result by execution key, then validates it against its query spaces.
- Hibernate-tracked writes invalidate by space, not by matched row, country, or query predicate.
- A query hit skips the original select; an entity query can still need more SQL to resolve state.
- Observe cache counters and SQL together, across separate transactions.

## Where It Breaks Under Load

The first production question is who owns writes. Managed entity changes and Hibernate-aware mutations give Hibernate the information it needs to invalidate query spaces. A direct JDBC update, a migration script, or another service writing the same table does not automatically update Hibernate’s timestamp region. PostgreSQL has the new row, but Hibernate can return an old result because it never learned that the table changed.

```mermaid
flowchart TD
    Edit["Change shipping method"] --> Managed["Hibernate-managed write"]
    Edit --> External["JDBC or external write"]
    Managed --> Markers["Change markers updated"]
    Markers --> Recheck["Old result rejected"]
    External --> Unchanged["Change markers unchanged"]
    Unchanged --> Risk["Old result may be returned"]
```
1. **Change shipping method** can happen through a **Hibernate-managed write** or a **JDBC or external write**.
2. With a **Hibernate-managed write**, **Change markers updated** means Hibernate records activity for the affected space. At a later lookup, **Old result rejected** means older entries fail validation and the reader queries the database.
3. With a **JDBC or external write**, **Change markers unchanged** means Hibernate has received no invalidation for that write. **Old result may be returned** until the entry expires, is evicted, or another tracked change makes it stale.

This writer is the wrong fit for a table whose cached readers rely on Hibernate’s automatic invalidation. The database update is valid; the missing part is telling the query cache that the table changed.

```java
package com.example.shipping;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class JdbcShippingMethodWriter {

    private final JdbcTemplate jdbcTemplate;

    public JdbcShippingMethodWriter(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    @Transactional
    public int disable(long methodId) {
        return jdbcTemplate.update(
                "update shipping_method set enabled = false where id = ?",
                methodId);
    }
}
```

For a Hibernate-owned catalog, use a mapped update. This JPQL mutation lets Hibernate identify `shipping_method` as affected. Run it as a standalone admin operation; a JPQL bulk update changes database rows without updating entity instances already managed in the same persistence context.

```java
package com.example.shipping;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class JpaShippingMethodWriter {

    private final EntityManager entityManager;

    public JpaShippingMethodWriter(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public int disable(long methodId) {
        return entityManager.createQuery("""
                update ShippingMethod m
                set m.enabled = false
                where m.id = :methodId
                """)
                .setParameter("methodId", methodId)
                .executeUpdate(); // Hibernate knows the affected mapped space.
    }
}
```

For a native mutation executed through Hibernate, declare the affected spaces when Hibernate cannot infer them. `org.hibernate.query.NativeQuery#addSynchronizedEntityClass` associates a mapped entity’s spaces with the native query. That applies to the query Hibernate executes; it cannot observe a separate JDBC writer or a trigger updating another table you have not declared. If you cannot coordinate all writers, leave the query uncached. Explicit eviction with `SessionFactory#getCache().evictQueryRegion("shipping-options")` is available, but using it as a consistency protocol requires coordinating commits, concurrent readers, and all instances. A single eviction call is not that protocol.

The second question is where the markers live. The example uses in-process heap caches. With two application instances, node A can write through Hibernate and invalidate its local markers while node B still serves its local result. For cross-instance reuse, use a provider configuration that shares or correctly propagates both result data and timestamps, and verify the consistency it offers. A shared result region paired with independent timestamp regions is not a solution. In-process caching is a fine way to prove the mechanism, not proof that a deployment with several replicas is correct.

The third question is how many requests can reuse an entry before it becomes stale. Each distinct combination of country, filter, and page can consume another slot. A query that pages thousands of customer-specific results has many keys and little reuse. At the other extreme, every request may want the same key. If a write or expiry invalidates that key during a traffic burst, multiple request threads can miss together and run the same select. This cache is not a guarantee that one caller reloads while others wait. Test bursts after a write, not just a quiet run with warm entries.

Watch valid hit rate alongside database calls, cache size, and high-percentile latency, such as the time under which 95 percent of requests complete. A remote cache lookup also has a network cost. If a tuned PostgreSQL query is cheap, a remote lookup plus validation and deserialization may not save enough to justify the new dependency. Keep an uncached baseline and measure under representative reads, writes, and restarts.

**Key points**
- A successful database write is not necessarily a cache invalidation.
- Local caches do not communicate changes across application instances.
- Table-wide invalidation and high key cardinality can make a cache cost more than it saves.
- Keep the database path healthy: cold starts, expiry, and writes can send traffic back to it all at once.

## What the Query Cache Is NOT

```mermaid
flowchart TD
    Need["What do you need to reuse?"] --> Id["Entity state by ID"]
    Need --> Plan["Work to prepare a query"]
    Need --> Product["An answer with a freshness policy"]
    Id --> Entity["Second-level entity cache"]
    Plan --> Plans["Query plan reuse"]
    Product --> Policy["Application-owned cache"]
```
1. **What do you need to reuse?** separates three requirements that can sound like “cache the query.”
2. For **Entity state by ID**, the **Second-level entity cache** is the direct match. It stores state for entities whose identifiers you already know.
3. For **Work to prepare a query**, **Query plan reuse** avoids repeating preparation work. It does not remember which rows matched.
4. For **An answer with a freshness policy**, an **Application-owned cache** lets you decide what counts as an acceptable answer and how it gets refreshed.

### Not an Entity Lookup Cache

If you already know the identifier and need one entity, start with `EntityManager.find(ShippingMethod.class, methodId)`. Within the session, Hibernate can reuse the managed instance. Across sessions, a configured entity cache may supply its state. Rewriting the lookup as cacheable JPQL adds a result key and query-space validation without addressing a different need. Conversely, caching the entity by ID cannot tell you whether it still belongs in a specific ordered list.

### Not a Query Plan Cache

Preparing a JPQL query involves interpreting the query and building an executable representation. Reusing that representation avoids preparation work; it still lets PostgreSQL find the matching rows for the current parameters. Turn off result caching and Hibernate can still reuse a query plan. When looking at measurements, do not count faster query preparation as evidence that database round trips disappeared.

### Not a Business Freshness Policy

The five-minute TTL limits how long a stored result can be retrieved from the sample result region; it does not guarantee immediate removal from storage. It does not promise that a disabled option disappears everywhere at commit, nor that Hibernate will refresh every result before it expires. If checkout must enforce current shipping rules, validate the chosen method using the authoritative write-side data when accepting the order. If your product explicitly permits serving a previous snapshot during refresh or outage, that requires an application-owned policy; setting `setCacheable(true)` does not express it.

**Key points**
- Use the cache that fits the lookup: entity state, preparation work, or result data.
- Expiry is a storage policy, not a guarantee about what a user may buy.
- Do not make a cached catalog display the final authority for a checkout decision.

## Putting It All Together

Treat this optimization as something you can disprove. Start with the indexed, uncached shipping query and record its SQL count and latency at expected traffic. Then enable caching only for `findEnabled`. Check that calls for the same canonical country share a result, that a different country misses, and that changing the table makes the old result unusable. Run the same experiment with the production topology, not only against one application instance.

```mermaid
flowchart LR
    Cold["Cold DE read"] --> Warm["Warm DE read"]
    Warm --> Write["Commit disable"]
    Write --> Fresh["Read DE again"]
    Fresh --> Decide["Keep or remove caching"]
```
1. **Cold DE read** starts with an empty result region. It should issue the list select and populate the region.
2. **Warm DE read** repeats the request in a separate transaction. It should return the same ordered options without the list select.
3. **Commit disable** uses the mapped writer to disable a method that appeared in the first response. Committing gives the next transaction a clear point from which to verify the change.
4. **Read DE again** runs in a new transaction. Hibernate should reject the old entry, execute the list select, and omit the disabled option.
5. **Keep or remove caching** compares those correctness checks and the measured latency and database load to the uncached baseline under realistic traffic.

The integration test below checks the cold read, warm read, and read after the committed update. Add `org.springframework.boot:spring-boot-starter-data-jpa-test` in Maven test scope. It expects a PostgreSQL test database with the `shipping_method` schema already applied and the cache configuration from this lesson. Use a dedicated database and do not run tests that share this `SessionFactory` in parallel with it: both eviction and the statistics counters are shared. The test itself is not transactional, so each reader call runs in its own transaction. The `TransactionTemplate` commits the test fixture before the first read and removes it afterward.

```java
package com.example.shipping;

import java.util.List;

import jakarta.persistence.EntityManagerFactory;
import org.hibernate.SessionFactory;
import org.hibernate.stat.Statistics;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;

import static org.junit.jupiter.api.Assertions.assertEquals;

@SpringBootTest
class ShippingQueryCacheTest {

    private final ShippingOptionReader reader;
    private final JpaShippingMethodWriter writer;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final SessionFactory sessionFactory;

    @Autowired
    ShippingQueryCacheTest(ShippingOptionReader reader,
                           JpaShippingMethodWriter writer,
                           JdbcTemplate jdbc,
                           TransactionTemplate transactions,
                           EntityManagerFactory entityManagerFactory) {
        this.reader = reader;
        this.writer = writer;
        this.jdbc = jdbc;
        this.transactions = transactions;
        this.sessionFactory = entityManagerFactory.unwrap(SessionFactory.class);
    }

    @Test
    void reusesResultUntilShippingMethodChanges() {
        long methodId = 900_001L;
        transactions.executeWithoutResult(status -> jdbc.update("""
                insert into shipping_method
                    (id, country_code, code, display_name, sort_order, enabled)
                values (?, 'DE', 'PICKUP', 'Pickup', 10, true)
                """, methodId));

        Statistics statistics = sessionFactory.getStatistics();
        boolean previouslyEnabled = statistics.isStatisticsEnabled();
        try {
            statistics.setStatisticsEnabled(true);
            sessionFactory.getCache().evictQueryRegion("shipping-options");
            statistics.clear();

            List<ShippingOption> expected = List.of(new ShippingOption("PICKUP", "Pickup"));
            assertEquals(expected, reader.findEnabled("DE"));
            assertEquals(1L, statistics.getQueryCacheMissCount());
            assertEquals(1L, statistics.getQueryCachePutCount());

            assertEquals(expected, reader.findEnabled("DE"));
            assertEquals(1L, statistics.getQueryCacheHitCount());

            assertEquals(1, writer.disable(methodId)); // Commit before reading again.
            assertEquals(List.of(), reader.findEnabled("DE"));
            assertEquals(2L, statistics.getQueryCacheMissCount());
        } finally {
            try {
                transactions.executeWithoutResult(status -> jdbc.update(
                        "delete from shipping_method where id = ?", methodId));
            } finally {
                sessionFactory.getCache().evictQueryRegion("shipping-options");
                statistics.setStatisticsEnabled(previouslyEnabled);
            }
        }
    }
}
```

Keep the test catalog otherwise empty for `DE`. The fixture uses direct JDBC deliberately: it clears the query region after setup and again after cleanup, rather than assuming that those JDBC writes invalidate anything. The change under test goes through Hibernate. In a multi-instance deployment, repeat the check by warming node B, committing the update on node A, and then reading on node B. A passing single-instance test says nothing about that last read.

Keep the optimization when the result is small, the same keys get repeated, writes are coordinated, and the database work you avoid is measurable. If those conditions stop holding, remove `setCacheable(true)` from this reader. The query, sort order, and return type stay the same; only the route used to obtain the result changes.

**Key points**
- Prove reuse across transactions, then prove invalidation after a committed write.
- Test cross-instance behavior explicitly if more than one application instance can read cached results.
- Keep caching only when it reduces measured cost without weakening the freshness your callers need.
