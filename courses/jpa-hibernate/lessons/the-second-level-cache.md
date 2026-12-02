# The Second-Level Cache

Your shipping API looks up the label for zone `EU` on every quote request. The label changes a few times a year, but each request opens a new transaction and runs the same `SELECT`. When quote traffic rises, those small reads compete for database connections with the orders you need to write.

You try loading `EU` twice in one transaction. The second lookup issues no SQL. That is the *first-level cache* at work: Hibernate's persistence context tracks the Java object it already loaded for that row. The next request gets a new persistence context, so it still runs the `SELECT`.

Now you let Hibernate keep the zone's field values across transactions. The first request reads `EU` from PostgreSQL. A later request can build its own `ShippingZone` object from the saved values instead of selecting the row again. The two requests never share a managed Java object.

That fixes the repeated read, but it changes what happens when someone renames the zone. A rename made through Hibernate can update the cache. A rename made from a SQL console can leave the old label in use after the database commits. Before enabling the cache, you need to know both who reads the row and who writes it.

**Hibernate's second-level cache is an optional store of mapped data that lets separate persistence contexts reuse entity or collection state without reading it from the database again.**

## Start With Repeated Reads by ID

Start with a lookup whose answer Hibernate can locate directly: `EntityManager.find(ShippingZone.class, "EU")`. An entity identifier is the value that distinguishes one entity of a given type from another. Here, `EU` is the identifier, stored in the `code` column. Hibernate already knows which row you want before it talks to PostgreSQL.

A persistence context is Hibernate's record of the entities managed by one `EntityManager`. For this example, its lifetime is one transaction. It keeps an *identity map*: for a given entity type and identifier, Hibernate can find the managed Java object it already has. That is why a repeat lookup in the same context can return the same object, including changes you have made to it but have not yet written to the database.

The second-level cache serves a different scope. The `EntityManagerFactory` creates entity managers; Hibernate's implementation is a `SessionFactory`. Entity managers from that factory can consult the same configured cache. A *region* is a named area in that cache. The `shipping-zones` region holds the values Hibernate needs to reconstruct a zone, including its version, rather than the object you got back from `find`.

```mermaid
flowchart LR
    A["Transaction A"] --> C["Context A"]
    B["Transaction B"] --> D["Context B"]
    C -->|Cold lookup of EU| P["PostgreSQL"]
    C -->|Store loaded state| R["shipping-zones"]
    D -->|Warm lookup of EU| R
    R -->|Supply cached state| D
```

1. **Transaction A** uses **Context A** to manage the objects it loads for the first request.
2. **Transaction B** uses **Context B**, a separate persistence context, so it cannot reuse objects managed by **Context A**.
3. **Context A** makes a cold lookup of `EU`: it has no managed object, the region has no usable entry, and Hibernate reads **PostgreSQL**.
4. **Context A** gives Hibernate the loaded values to store in **shipping-zones**, so a later lookup does not have to fetch those values again.
5. **Context B** looks up `EU` after **shipping-zones** has been populated. That makes this a warm lookup.
6. **shipping-zones** supplies the cached state to **Context B**. Hibernate constructs and manages a new object in that context; it does not hand over the object from **Context A**.

The win is narrow and useful: repeated reads of the same IDs in different contexts can avoid row selects. If every request reads a different ID, you pay for the lookup and often a cache write without getting reuse. If you already read an ID only once per long-lived job and reuse the same managed object throughout, the first-level cache may already do the work you need.

Collections have separate cache entries. A cached `ShippingZone` would not automatically cache a collection of countries you later map on it. A cached collection of entities normally records its membership, such as country identifiers; those identifiers do not guarantee the country entities themselves are cached. Measure the load you want to remove rather than assuming that caching one entity caches everything reachable from it.

**Key points**
- The first-level cache shares managed objects within one persistence context.
- The second-level cache shares mapped state across persistence contexts.
- Start with one entity type whose identifiers are read repeatedly across transactions.

## Build a Cache You Can Measure

This lab keeps the experiment small: one row, one entity region, one process, and two transactions. A *cache provider* supplies the storage and policies for a region. Here, Caffeine stores entries in the application's own heap, and Hibernate's JCache integration connects Hibernate to that store. Nothing in this configuration shares entries with another process.

```mermaid
flowchart LR
    A["Evict EU"] --> B["First find in context A"]
    B --> C["Repeat find in context A"]
    C --> D["Commit transaction A, then close context A"]
    D --> E["Find in context B"]
    E --> F["Compare counters"]
```

1. **Evict EU** removes that identifier's shared entry so the next read does not inherit a warm cache.
2. **First find in context A** loads the row and gives Hibernate state to cache.
3. **Repeat find in context A** returns the same managed object. This is the wrong way to demonstrate a second-level hit.
4. **Commit transaction A, then close context A** is the helper's successful completion sequence. The helper commits the transaction before closing its entity manager, and the second helper call starts with a new persistence context.
5. **Find in context B** asks a new persistence context to load the same identifier. This lookup can use the second-level region.
6. **Compare counters** checks for both a region hit and the absence of a second prepared select, rather than relying on object identity alone.

Use this `pom.xml`. The Hibernate integration must use the same version as Hibernate itself; use the Boot dependency management rather than pinning `hibernate-jcache` separately.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>shipping-cache-lab</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-jpa</artifactId>
        </dependency>
        <dependency>
            <groupId>org.hibernate.orm</groupId>
            <artifactId>hibernate-jcache</artifactId>
        </dependency>
        <dependency>
            <groupId>com.github.ben-manes.caffeine</groupId>
            <artifactId>jcache</artifactId>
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

Put `application.yml`, `application.conf`, and `schema.sql` in `src/main/resources`. The bracketed keys in `application.yml` pass the full property names to Hibernate. The `hibernate.javax.cache.*` names are Hibernate's JCache settings, not Java imports or Jakarta Persistence properties.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/cache_lab
    username: cache_lab
    password: cache_lab
  sql:
    init:
      mode: always
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
    properties:
      "[jakarta.persistence.sharedCache.mode]": ENABLE_SELECTIVE # Only opted-in entities.
      "[hibernate.cache.use_second_level_cache]": true
      "[hibernate.cache.use_query_cache]": false
      "[hibernate.cache.region.factory_class]": jcache
      "[hibernate.javax.cache.provider]": com.github.benmanes.caffeine.jcache.spi.CaffeineCachingProvider
      "[hibernate.javax.cache.missing_cache_strategy]": fail
      "[hibernate.generate_statistics]": true
logging:
  level:
    org.hibernate.SQL: DEBUG
```

Caffeine reads the region configuration from `application.conf`. This region can hold up to 1,000 entries; the cap is an example for the lab, not a recommendation for your workload. With the missing-cache strategy set to `fail`, a misspelled region name fails at startup instead of silently creating a cache with different policies.

```hocon
caffeine.jcache {
  shipping-zones {
    policy.maximum.size = 1000
  }
}
```

```sql
CREATE TABLE IF NOT EXISTS shipping_zone (
    code varchar(8) PRIMARY KEY,
    label varchar(120) NOT NULL,
    version bigint NOT NULL
);

INSERT INTO shipping_zone (code, label, version)
VALUES ('EU', 'Europe', 0)
ON CONFLICT (code) DO NOTHING;
```

Put the Java classes in `src/main/java/com/example/shipping`. `@Cacheable` opts the entity into the selective policy. Hibernate's `@Cache` names the region and specifies a *concurrency strategy*: the rules Hibernate uses to read and change entries when transactions overlap. `READ_WRITE` fits a mutable reference row that your application updates through Hibernate. `@Version` is separate: Hibernate uses it to detect conflicting database updates.

```java
package com.example.shipping;

import jakarta.persistence.Cacheable;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import org.hibernate.annotations.Cache;
import org.hibernate.annotations.CacheConcurrencyStrategy;

@Entity
@Table(name = "shipping_zone")
@Cacheable
@Cache(usage = CacheConcurrencyStrategy.READ_WRITE, region = "shipping-zones")
public class ShippingZone {
    @Id
    @Column(length = 8)
    private String code;

    @Column(nullable = false, length = 120)
    private String label;

    @Version
    @Column(nullable = false)
    private long version;

    protected ShippingZone() {
    }

    public String label() {
        return label;
    }

    public void rename(String newLabel) {
        this.label = newLabel;
    }
}
```

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CacheLessonApplication {
    public static void main(String[] args) {
        SpringApplication.run(CacheLessonApplication.class, args);
    }
}
```

The runner uses `EntityManagerFactory.callInTransaction` to open and close an entity manager for each transaction. Hibernate's factory-wide statistics count cache operations and prepared statements. Reset them here because the process is a disposable experiment with no concurrent request traffic.

```java
package com.example.shipping;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import java.util.Objects;
import org.hibernate.SessionFactory;
import org.hibernate.stat.Statistics;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

@Component
public class CacheWalkthrough implements ApplicationRunner {
    private static final String ZONE_CODE = "EU";

    private final EntityManagerFactory factory;

    public CacheWalkthrough(EntityManagerFactory factory) {
        this.factory = factory;
    }

    @Override
    public void run(ApplicationArguments arguments) {
        Statistics statistics = factory.unwrap(SessionFactory.class).getStatistics();
        factory.getCache().evict(ShippingZone.class, ZONE_CODE);
        statistics.clear();

        ShippingZone first = factory.callInTransaction(manager -> {
            ShippingZone loaded = load(manager);
            ShippingZone repeated = load(manager); // Wrong evidence: same context.
            System.out.println("Same object in one context: " + (loaded == repeated));
            return loaded;
        });
        report("After cold transaction", statistics);

        ShippingZone second = factory.callInTransaction(CacheWalkthrough::load); // New context.
        report("After warm transaction", statistics);
        System.out.println("Same object across contexts: " + (first == second));
        System.out.println("Warm label: " + second.label());
    }

    private static ShippingZone load(EntityManager manager) {
        return Objects.requireNonNull(manager.find(ShippingZone.class, ZONE_CODE));
    }

    private static void report(String stage, Statistics statistics) {
        System.out.printf("%s: hits=%d misses=%d puts=%d prepared=%d%n",
                stage,
                statistics.getSecondLevelCacheHitCount(),
                statistics.getSecondLevelCacheMissCount(),
                statistics.getSecondLevelCachePutCount(),
                statistics.getPrepareStatementCount());
    }
}
```

Start a disposable PostgreSQL database or use an existing one with matching credentials. Run Maven after PostgreSQL reports that it accepts connections.

```bash
docker run --rm --name hibernate-cache-db \
  -e POSTGRES_DB=cache_lab \
  -e POSTGRES_USER=cache_lab \
  -e POSTGRES_PASSWORD=cache_lab \
  -p 127.0.0.1:5432:5432 \
  -d postgres:19

docker exec hibernate-cache-db pg_isready -h 127.0.0.1 -U cache_lab -d cache_lab
mvn spring-boot:run
```

Look at the change between the two reports. The cold transaction should record a miss, a put, and a prepared select. The repeated call within that transaction should not add a second-level hit. The warm transaction should add a hit without adding a prepared select, and the Java objects from the two contexts should be distinct. A warm hit proves that Hibernate skipped this row select, not that transaction management did no work or never obtained a database connection.

**Key points**
- Enable caching selectively and bound the region in the provider.
- Use separate persistence contexts to prove cross-transaction reuse.
- Check cache counters alongside SQL, not instead of SQL.

## Under the Hood

### What Hibernate builds at startup

Spring Boot builds the JPA `EntityManagerFactory` during application startup. Hibernate builds the underlying `SessionFactory` from mapping metadata. For `ShippingZone`, that metadata tells Hibernate how to map `code`, `label`, and `version`, and that the entity is eligible for the `shipping-zones` region.

`JCacheRegionFactory` obtains a JCache `CacheManager` from the configured Caffeine provider. The manager supplies the named storage region. Hibernate attaches an `EntityDataAccess` strategy to the entity's mapping so that reads, puts, and updates follow `READ_WRITE` rules. The provider stores entries; Hibernate decides which entries are usable for an entity load. Startup builds those structures without reading the `EU` row into the region.

### What happens on `find`

In this lab, the application runner does the work on the thread that calls `find`. In a request-driven application, the load runs on the thread executing that transaction. Hibernate does not dispatch a cold cache fill to a separate worker; the caller waits for the select on a miss.

```mermaid
sequenceDiagram
    participant A as App
    participant S as Session
    participant L as Load Listener
    participant R as Cache Region
    participant H as SQL Loader and Entity Initializer
    participant D as PostgreSQL
    A->>S: Find ShippingZone EU
    S->>L: Dispatch LoadEvent
    L->>L: Check persistence context
    alt No managed instance
        L->>R: Read by cache key
        alt No usable entry
            R-->>L: No usable entry
            L->>H: Load entity by ID
            H->>D: Select row by code
            D-->>H: Return row values
            H->>H: Materialize entity in the persistence context
            H->>R: Offer loaded state via putFromLoad
            H-->>L: Return resolved instance
        else Usable entry
            R-->>L: Return cached state
            L->>L: Assemble managed instance
        end
    else Managed instance found
        L->>L: Reuse managed instance
    end
    L-->>S: Return managed instance
    S-->>A: Return ShippingZone
```

1. **App** calls `find` for `ShippingZone` and `EU`. **Session**, implemented by Hibernate's `SessionImpl`, handles the call for the current entity manager.
2. **Session** dispatches a `LoadEvent`. **Load Listener**, Hibernate's `DefaultLoadEventListener`, handles the identifier load using the entity mapping.
3. **Load Listener** checks the persistence context. Hibernate uses an `EntityKey` for this lookup, so it can find the managed object for that entity identity without a region read.
4. If there is no managed instance, **Load Listener** consults **Cache Region** through `EntityDataAccess`. The cache key distinguishes the entity identity and, when applicable, the tenant. It is not a key made from the SQL string.
5. If there is no usable entry, **Load Listener** delegates to Hibernate's SQL loader. The loader queries **PostgreSQL** through JDBC, using `code` as the lookup column for `EU`.
6. **PostgreSQL** returns the row values. Hibernate's entity initializer materializes the entity in the current persistence context and, during row processing, offers its loaded state to **Cache Region** via `putFromLoad`. The access strategy can reject the offer. The loader returns the resolved instance to **Load Listener**.
7. If **Cache Region** instead returns usable cached state, Hibernate assembles a managed instance from that state in this persistence context. The cached entry contains values in a form Hibernate can reassemble, plus the version for this mapping; it does not contain an object managed by some other session.
8. If **Load Listener** found a managed instance at step 3, it reuses it. In this ordinary `find` without an explicit lock, neither **Cache Region** nor **PostgreSQL** is needed for that repeat lookup.
9. **Load Listener** returns the resolved instance to **Session**, and **Session** returns it to **App**. When the transaction helper closes the entity manager, the caller can still hold the Java object, but that persistence context no longer manages it.

### What happens on a Hibernate update

Changing `label` on a managed object does not immediately update the database or the region. A *flush* is the point at which Hibernate synchronizes pending entity changes to the database. During flush, Hibernate detects the changed field and runs an `EntityUpdateAction`. The flush can happen before commit; the diagram shows a transaction whose update is flushed as part of committing.

```mermaid
sequenceDiagram
    participant A as App
    participant H as Hibernate
    participant R as Cache Region
    participant D as PostgreSQL
    A->>H: Commit rename
    H->>R: Soft lock entry
    H->>D: Update with expected version
    H->>D: Commit transaction
    D-->>H: Confirm commit
    H->>R: Complete cache update
```

1. **App** returns from the transaction's work after calling `rename`. **Hibernate** flushes the managed change as the transaction commits.
2. **Hibernate** asks **Cache Region** to soft-lock the entry. A *soft lock* is a marker in the cache that tells other Hibernate readers not to use that entry. It is not a PostgreSQL row lock. A reader that encounters the marker can fall back to PostgreSQL instead of waiting for the cache entry to become readable.
3. **Hibernate** sends the version-checked `UPDATE` to **PostgreSQL**. If another writer changed the version first, the old version no longer matches, so the update cannot silently overwrite that change.
4. **Hibernate** asks **PostgreSQL** to commit. An update statement succeeding is not enough: the transaction can still fail before commit.
5. **PostgreSQL** confirms the commit. This success path is the point at which the transaction outcome is known.
6. **Hibernate** completes the update in **Cache Region** through its transaction-completion work. The `afterUpdate` callback lets the strategy publish the new state when the entry permits it. On rollback Hibernate releases the soft lock rather than publishing the uncommitted state; do not assume the previous entry will immediately be readable.

The version check protects writes at the database. The region's soft lock and its entry checks protect the cache from ordinary races, such as a reader trying to put older state while an update is in progress. They are different checks at different layers. Neither tells a region about a writer that bypasses it.

### See It Yourself

Run the lab with `org.hibernate.SQL` at `DEBUG`, as configured above. Put a breakpoint in `DefaultLoadEventListener.onLoad`. Follow the first lookup through the missing-entry path, the repeated lookup through the persistence context, and the final lookup through the region. All three calls can reach the listener; only the first should prepare the row select in this experiment.

As a control, set `[hibernate.cache.use_second_level_cache]` to `false` in `application.yml` and restart. The same-context repeat should still reuse the object. The different-context lookup should now select the row again. To see the write path, call the `ZoneCatalog.rename` method in the next section and break in `EntityUpdateAction.execute`.

**Key points**
- Startup builds cache access strategies and regions; an ordinary load populates the entity entry.
- A load checks the persistence context before trying the shared region.
- `READ_WRITE` coordinates the region around the database transaction outcome; a soft lock is not a database lock.

## Set Production Boundaries

The first production question is not “How many entries should we cache?” It is “Who can change this row?” In the lab, Hibernate and Caffeine live in one process. Two production replicas using that configuration have two caches. If replica A renames `EU`, replica B can continue reading the old label from its own region. An annotation does not give one process a way to notify the other.

```mermaid
flowchart TD
    W["Who writes the row?"] -->|This factory only| L["Local cache candidate"]
    W -->|Other process or direct SQL| F["Define acceptable staleness"]
    F -->|Must read fresh from database| O["Leave the region off"]
    F -->|Some delay is acceptable| C["Design invalidation or expiry"]
    L --> M["Measure under load"]
    C --> M
```

1. **Who writes the row?** identifies every write path, including other replicas, admin jobs, migration scripts, and services that use SQL directly.
2. If writes go through this factory alone, **Local cache candidate** means Hibernate can coordinate updates with readers of that region. The workload must still provide enough reuse to pay for it.
3. If another process or direct SQL can change the row, **Define acceptable staleness** asks what happens when a reader briefly sees the old value after commit.
4. If the reader must get a fresh database view, **Leave the region off** avoids an independent stale copy. You still need to choose the right database transaction and read source.
5. If some delay is acceptable, **Design invalidation or expiry** chooses how copies stop being usable. *Invalidation* removes an entry because its source changed; *expiry* makes an entry unusable after a configured interval.
6. **Measure under load** applies to both designs. Compare steady traffic, updates to hot IDs, and the cold period after a deployment.

### Keep writes inside the policy

This direct update is the wrong write path if you expect Hibernate to maintain the cached value. Incrementing the version is good for database conflict detection, but it does not notify the region.

```sql
UPDATE shipping_zone
SET label = 'Europe and EEA', version = version + 1
WHERE code = 'EU'; -- Bypasses Hibernate's cache access strategy.
```

For a rename owned by this application, load and modify the managed entity instead. No explicit `save` or eviction is needed: Hibernate detects the changed label at flush and coordinates the update with the region.

```java
package com.example.shipping;

import jakarta.persistence.EntityManagerFactory;
import java.util.Objects;
import org.springframework.stereotype.Service;

@Service
public class ZoneCatalog {
    private final EntityManagerFactory factory;

    public ZoneCatalog(EntityManagerFactory factory) {
        this.factory = factory;
    }

    public void rename(String code, String newLabel) {
        factory.runInTransaction(manager -> {
            ShippingZone zone = Objects.requireNonNull(manager.find(ShippingZone.class, code));
            zone.rename(newLabel); // Mutate the managed entity so Hibernate handles the write.
        });
    }
}
```

For a writer you cannot move, JPA's `Cache.evict(ShippingZone.class, code)` can remove an entry from the cache visible to that factory. Evicting *before* the external commit is not enough: a reader can miss, load the still-committed old row, and put it back. Evicting *after* commit clears the entry present at eviction time, but the commit and eviction are not atomic. A load that read the old row before commit can still put that state back after eviction. A reader can still hit the old entry between them, and evicting on one replica does not evict on the others. An invalidation message needs delivery and failure handling; expiry measured from the cache write can bound the entry's lifetime, but expiry based only on inactivity can leave a hot entry usable indefinitely. Neither policy measures elapsed time from the database commit.

Choose the concurrency strategy by the data contract. `READ_ONLY` is for data that is not updated through Hibernate. `NONSTRICT_READ_WRITE` is for data where you can accept stale reads during update races. `READ_WRITE` adds coordination for mutable entries at the cost of extra cache work and misses while entries are soft-locked. `TRANSACTIONAL` requires a cache integration that supports it; it is not a way to turn a local Caffeine cache into a distributed transaction participant.

### Budget for a cold cache

An entry cap is a count, not a heap budget. A region with large values or many independently warm replicas can consume more heap than its entry count suggests. A cap that is too low for the IDs you read repeatedly causes eviction and reload churn. Watch the region's hits, misses, and puts together with heap, database selects, connection-pool wait time, and request latency. A high hit ratio in the zone region can coexist with slow requests if an uncached query dominates their work.

Test what happens when several replicas restart or a large set of hot entries expires together. A region miss takes the SQL path; concurrent misses need not collapse into one database load. A database sized only for warm traffic can run out of connections precisely when new replicas come online. Keep enough headroom for cold reads and prefer staged rollouts over relying on the cache to absorb all load from the first request.

**Key points**
- A local region coordinates only with writers that participate in that region.
- After-commit eviction helps, but it does not provide atomic or cluster-wide freshness.
- Measure memory use and cold-start database load, not just the warm hit ratio.

## What the Second-Level Cache Is NOT

```mermaid
flowchart LR
    P["Persistence context"] --> I["Managed object identity"]
    C["Second-level cache"] --> S["Mapped state by ID"]
    Q["JPQL query"] --> M["Matching rows"]
    L["Pessimistic lock"] --> D["Database row lock"]
```

1. **Persistence context** maintains **Managed object identity** so repeated reads of an entity within one context refer to the same managed object.
2. **Second-level cache** holds **Mapped state by ID** so separate contexts can build their own objects without fetching that state every time.
3. A **JPQL query** determines **Matching rows** for its predicate. A region keyed by entity ID does not answer that predicate.
4. A **Pessimistic lock** asks the database to take a **Database row lock**. Finding values in memory cannot acquire that lock.

### Not a shared persistence context

The lab deliberately returns objects from closed contexts to compare their identities. The warm load gives you another `ShippingZone`, not the original object. If you later call `rename` on the first returned object, you are changing a detached object, meaning no open persistence context is tracking that change. You are not changing the region or any other request's object.

### Not the query cache

JPQL is a query language over mapped entities. This query asks which zones have a particular label, not what state belongs to the known identifier `EU`.

```jpql
select zone
from ShippingZone zone
where zone.label = :label
```

Even if `EU` is in `shipping-zones`, Hibernate cannot use the region to prove that it is the only matching row, or that it matches at all. With the query cache off, this query still goes to the database to resolve the predicate. The query cache answers a different question about reusing query results and is deliberately disabled in this lab.

### Not a database lock

A pessimistic lock asks the database to restrict conflicting work on a row until the transaction ends. If a business operation needs that guarantee, a warm entity region cannot provide it. This SQL illustrates an actual PostgreSQL row-lock request; it is not a claim about the exact SQL Hibernate renders for every lock mode.

```sql
BEGIN;
SELECT code, label, version
FROM shipping_zone
WHERE code = 'EU'
FOR UPDATE; -- The database must acquire the row lock.
ROLLBACK;
```

The cache's soft-lock marker is about whether a cached value is safe to use. It cannot make another database client wait for the current transaction, and a database client does not see that marker.

**Key points**
- The `ShippingZone` region stores state, not a shared Java entity instance. Hibernate can optionally cache direct references for eligible immutable entities with `hibernate.cache.use_reference_entries`.
- A warm entity region does not answer arbitrary predicates.
- Database locking and cache coordination solve different problems.

## Putting It All Together

For the shipping API, start with the display label. It is repeatedly read by ID, it changes rarely, and the business can decide how much delay it will accept after a rename. Do not extend that decision to the price charged at checkout or to the number of units available to reserve. Those fields have their own write rates and correctness requirements.

```mermaid
flowchart LR
    A["Pick one hot ID lookup"] --> B["Prove cross-context reuse"]
    B --> C["Test writes and cold starts"]
    C -->|Meets requirements| D["Roll out one region"]
    C -->|Misses requirements| E["Keep database reads"]
    D --> F["Watch SQL and latency"]
```

1. **Pick one hot ID lookup** chooses a repeated cross-transaction read, such as the label for `EU`, rather than caching every mapped entity at once.
2. **Prove cross-context reuse** reproduces the cold and warm transactions and verifies that the second transaction gets a region hit without another row select.
3. **Test writes and cold starts** covers a committed rename, a rolled-back rename, any external writer, and a restart with empty regions. For multiple replicas, warm one replica and write through another to see exactly what each reader observes.
4. If it **Meets requirements**, **Roll out one region** limits the memory cost and the number of write paths you need to audit.
5. If it **Misses requirements**, **Keep database reads** makes the freshness model simpler and keeps you from substituting cache metrics for an unmet application requirement.
6. After rollout, **Watch SQL and latency** verifies that the region removes meaningful database work without introducing unacceptable stale reads or cold-period load.

Keep an uncached baseline. For this lab, disable the second-level cache and compare prepared statements and latency with it enabled. For a deployed application with other useful regions, keep the decision scoped to `ShippingZone`. The best result is not the largest cache: it is the smallest change that measurably removes repeated work without making a rename harder to reason about.

**Key points**
- Begin with one read-heavy entity and an explicit write policy.
- Verify separate contexts, commit and rollback, and behavior on a second replica.
- Keep the region only if it improves the workload and meets the freshness requirement.
