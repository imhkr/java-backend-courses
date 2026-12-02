# The First-Level Cache

You’re adding a feature that renames product `42` from `Desk Lamp` to `Reading Lamp`. One part of the code loads the product to check its name. Another loads it to apply the change. Both lookups use the same primary key, the value that identifies a row.

You expect two database reads and two Java objects. Instead, Hibernate logs one `SELECT`, and comparing the two references with `==` returns `true`. When you rename the product through one reference, the other reference sees the new name before Hibernate sends an `UPDATE`.

Both lookups ran in one transaction, a unit of database work that commits or rolls back together. In this setup, that transaction also has one persistence context: Hibernate’s record of the entity objects it manages. A managed entity is a Java object whose state Hibernate tracks while it belongs to that context.

Now move the second lookup into a separate transaction. In the setup you’ll run here, it gets a new persistence context. The same product row can now give you a different Java object. That boundary explains both why the first lookup was reused and why you can’t count on reuse across requests.

**The first-level cache is the persistence context’s local lookup by entity identity, which lets Hibernate reuse the same managed object for the same entity and primary key.**

## Why One Row Needs One Object

Suppose a method loads product `42` and renames it in memory. A second method in the same unit of work asks for product `42`. If Hibernate created a second object from the row, the second method could see the old name, even though the application had already changed it. Hibernate would also have two objects that could disagree about what to write to the same row.

Hibernate avoids that conflict by giving a loaded entity one managed representation in a persistence context. The lookup that enforces this rule is often called an *identity map*: it maps an entity identity to the object representing it. For this lesson’s mapping, think of the key as `Product` plus `42`. A different entity type with primary key `42` is not the same identity.

You use that lookup when you call `EntityManager.find(Product.class, 42L)`. An `EntityManager` is the Jakarta Persistence API you use to load and manage entities. On the ordinary path shown here, `find` returns the existing managed object if it has already been loaded. Otherwise Hibernate reads the row and makes the resulting object managed. That saves a round trip, but the more important guarantee is that both parts of your code work with the same object.

```mermaid
flowchart TD
    Open["Open context A"] --> First["Find product 42"]
    First --> Load["Load and register Product A"]
    Load --> Again["Find product 42 again"]
    Again --> Reuse["Return Product A"]
    Reuse --> Close["Close context A"]
```
1. **Open context A** begins with no managed products. The context belongs to this unit of work.
2. **Find product 42** asks for the entity by primary key. In this example no shared cache is enabled, so the initial lookup needs the database.
3. **Load and register Product A** turns the row into a Java object and records it under the product’s identity.
4. **Find product 42 again** asks the same context for the same identity.
5. **Return Product A** gives back the existing reference without another product `SELECT`. It does not copy the object or reset its fields from the row.
6. **Close context A** ends Hibernate’s management of Product A. A Java variable can still hold the object, but it is now *detached*: that context no longer tracks it.

This example assumes the row exists. `find` returns `null` when it cannot find an entity. Don’t count on a missing row being remembered the way a loaded object is. Also, `==` is deliberate here: it asks whether two references point to the very same object. An `equals()` implementation might say two different objects represent the same product, which would hide the distinction you’re trying to observe.

**Key points**
- `find` looks up an entity by type and primary key.
- Within one persistence context, two ordinary finds of a loaded entity can return the same Java reference.
- Closing the context detaches the objects; it does not destroy them.

## Watch Two Finds Reuse One Object

Run this example against an empty, disposable PostgreSQL database named `catalog_cache`. Give a local login named `catalog_login` ownership of that database. The example tells Hibernate to create the schema at startup, which can drop existing mapped tables. Don’t point it at a database you want to keep.

Use the following `pom.xml` with Maven and Java 25. The JPA starter supplies Spring’s transaction support and Hibernate; the PostgreSQL driver lets Java connect to the database.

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
    <artifactId>catalog-cache</artifactId>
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

Put the connection and logging settings in `src/main/resources/application.yml`. The optional caches for sharing entity state and reusing query results are both disabled. Neither switch disables the persistence context’s identity map. `open-in-view: false` keeps a web view from extending the context if you later add a servlet application; this example runs without a web server.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/catalog_cache
    username: catalog_login
    password: ${CATALOG_DB_PASSWORD}
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: create
    properties:
      hibernate.cache.use_second_level_cache: false
      hibernate.cache.use_query_cache: false
logging:
  level:
    org.hibernate.SQL: DEBUG
```

Place each Java type in its own file under `src/main/java/com/example/catalog`. `CatalogApplication` starts the app. `Product` maps one table and has no associations to load, so the SQL you see is about the lookup you made.

```java
package com.example.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }
}
```

```java
package com.example.catalog;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "catalog_product")
public class Product {

    @Id
    private Long id;

    @Column(nullable = false)
    private String name;

    protected Product() {
    }

    public Product(long id, String name) {
        this.id = id;
        this.name = name;
    }

    public String getName() {
        return name;
    }

    public void rename(String newName) {
        name = newName;
    }
}
```

`ProductReads` asks Spring to run `findTwice` in a transaction. `readOnly = true` declares the method’s intent; it isn’t what makes Hibernate reuse the object. The same identity rule applies in a write transaction.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProductReads {

    private final EntityManager entityManager;

    public ProductReads(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public Product findTwice(long productId) {
        Product first = entityManager.find(Product.class, productId);
        if (first == null) {
            throw new IllegalArgumentException("Unknown product: " + productId);
        }

        Product second = entityManager.find(Product.class, productId); // Reuses first.
        System.out.println("Same reference within transaction: " + (first == second));
        return first;
    }
}
```

`CatalogDemo` runs during startup, after the application context has refreshed and before Spring Boot publishes `ApplicationReadyEvent`. It inserts the example row through `JdbcTemplate`, Spring’s helper for executing SQL through a database connection. The runner itself has no surrounding transaction. That’s important: its two calls enter `ProductReads` through Spring’s transaction proxy, which wraps each call in a separate transaction. The runner also calls two services defined later in the lesson; add those classes before launching it.

```java
package com.example.catalog;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

@Component
public class CatalogDemo implements ApplicationRunner {

    private final JdbcTemplate jdbc;
    private final ProductReads reads;
    private final ProductQueries queries;
    private final ProductSqlEdits sqlEdits;

    public CatalogDemo(
            JdbcTemplate jdbc,
            ProductReads reads,
            ProductQueries queries,
            ProductSqlEdits sqlEdits) {
        this.jdbc = jdbc;
        this.reads = reads;
        this.queries = queries;
        this.sqlEdits = sqlEdits;
    }

    @Override
    public void run(ApplicationArguments args) {
        long productId = 42L;
        jdbc.update("insert into catalog_product (id, name) values (?, ?)",
                productId, "Desk Lamp");

        Product first = reads.findTwice(productId);
        Product second = reads.findTwice(productId);
        System.out.println("Same reference across transactions: " + (first == second));

        System.out.println("JPQL returned same reference: " + queries.sameReference(productId));

        ProductSqlEdits.NameReadings names = sqlEdits.correctName(productId, "Reading Lamp");
        System.out.println("Name after find: " + names.cachedName());
        System.out.println("Name after refresh: " + names.refreshedName());
    }
}
```

```mermaid
flowchart TD
    Runner["CatalogDemo"] --> First["First findTwice call"]
    First --> One["Context A reuses Product A"]
    One --> CloseOne["Close context A"]
    CloseOne --> Second["Second findTwice call"]
    Second --> Two["Context B reuses Product B"]
    Two --> CloseTwo["Close context B and compare"]
```
1. **CatalogDemo** inserts product `42` and initiates the two calls without an enclosing transaction.
2. **First findTwice call** crosses the Spring proxy and starts a transaction with a new context.
3. **Context A reuses Product A** because the second `find` hits the identity that the first `find` registered.
4. **Close context A** happens when the transaction finishes. The runner receives a detached Product A, which it keeps only for comparison.
5. **Second findTwice call** starts a separate transaction rather than joining the finished one.
6. **Context B reuses Product B** within that call. It loads the row once, then reuses its own object.
7. **Close context B and compare** leaves the runner with two detached objects. Both represent row `42`, but `==` returns `false`.

**Key points**
- Two finds in the same call demonstrate reuse; two separate calls demonstrate its boundary.
- The runner receives detached entities from the service proxy and uses them only to compare references.
- Keep the optional shared caches off while you measure first-level behavior.

## Under the Hood

Two objects with similar names serve different jobs: an `EntityManagerFactory` builds entity managers, while an `EntityManager` manages entities for a unit of work. At startup, Spring’s `LocalContainerEntityManagerFactoryBean` bootstraps the JPA factory. Hibernate’s underlying `SessionFactory` holds mapping information, such as which table and identifier column belong to `Product`. That metadata is ready before the runner starts; product `42` is not loaded as part of building it.

Spring also sets up transaction advice around `ProductReads`. Advice is code that runs around a method call. Here, if the advice starts a transaction, it completes it according to the transaction rules when the method exits. If the call joins an existing transaction, the outer transaction boundary controls when it ends. The `EntityManager` injected into `ProductReads` is a shared proxy supplied through Spring’s `SharedEntityManagerCreator`. The proxy is shared, not the persistence context. Each invocation of `find` is directed to the entity manager associated with the current transaction.

Here is the first `findTwice` call. **Caller** represents the application code on the current thread, first in `CatalogDemo`, then inside `ProductReads`. **Spring Tx** represents the transaction interceptor and manager. The drawing shows the normal, successful path without a requested lock or an unloaded association.

```mermaid
sequenceDiagram
    participant C as Caller
    participant T as Spring Tx
    participant S as Hibernate Session
    participant P as Context
    participant D as PostgreSQL
    C->>T: Call findTwice
    T->>S: Begin transaction
    C->>S: First find for product 42
    S->>P: Look up the EntityKey for Product with ID 42
    P-->>S: No managed product
    S->>D: Select product 42
    D-->>S: Return row
    S->>P: Claim a holder for the product key
    S->>P: Associate the loading Product A with the holder
    S->>S: Initialize Product A from the row
    S->>P: Record Product A's EntityEntry
    S-->>C: Return Product A
    C->>S: Second find for product 42
    S->>P: Look up the same key
    P-->>S: Product A
    S-->>C: Return Product A again
    C-->>T: Method returns
    T->>S: Commit and close
    T-->>C: Hand back detached Product A
```
1. **Caller → Spring Tx → Hibernate Session.** The runner calls `findTwice` through the Spring proxy. `TransactionInterceptor` applies the transaction rules. With no existing transaction, `JpaTransactionManager` opens an entity manager from the factory, begins the transaction, and binds the entity manager to the caller’s thread. Hibernate’s `SessionImpl` supplies the provider implementation of `EntityManager`.
2. **Caller → Hibernate Session.** Inside `findTwice`, the first `entityManager.find` goes through the shared proxy to the session bound to this thread. So although the service holds the same injected proxy for its whole lifetime, this lookup reaches the session for this call.
3. **Hibernate Session → Context → Hibernate Session.** `SessionImpl.find` goes through Hibernate’s identifier-load machinery. A `LoadEvent` reaches `DefaultLoadEventListener`, which works with an `EntityKey` for the lookup. The key combines the mapped entity identity and the identifier, not the `Product` object’s `equals()` result. The session’s `StatefulPersistenceContext` keeps an `entitiesByKey` map; there is no managed product under that key yet.
4. **Hibernate Session → PostgreSQL → Hibernate Session.** Hibernate uses the entity mapping to load the row by ID through JDBC, Java’s database access API. PostgreSQL executes the `SELECT` and returns the row. The application thread waits for that synchronous call; there is no cache worker doing the lookup on its behalf.
5. **Hibernate Session → Context; Hibernate Session → Caller.** While processing the row, Hibernate claims a holder for the key in **Context** and associates the newly constructed Product A with it before populating the mapped state. By the time `find` returns Product A to **Caller**, Hibernate has initialized the object and recorded its `EntityEntry`.
6. **Caller → Hibernate Session → Context → Hibernate Session.** The second `find` reaches the same session and looks up the same key. **Context** supplies Product A, so this ordinary lookup does not need the database loader.
7. **Hibernate Session → Caller.** The session returns the same reference. Comparing `first == second` succeeds without inspecting any field or comparing the contents of two rows.
8. **Caller → Spring Tx → Hibernate Session → Spring Tx → Caller.** The service method returns to the transaction interceptor. Spring commits the transaction, unbinds the entity manager, and closes it before handing the result back to the runner. The runner still has Product A, but it no longer has a managed instance in context A.

The identity map is not the only state the context holds. Hibernate uses an `EntityEntry` to keep bookkeeping such as an entity’s status. For normal write-managed loads, Hibernate can retain loaded values to compare against later. That comparison is part of *dirty checking*: deciding whether the application changed a mapped field. Read-only loads need not retain the same change-tracking state, but they still retain the managed object for identity reuse.

That distinction matters under load. An identity lookup is a local map access rather than a database round trip. In exchange, the context keeps references to the objects it manages. On a large write, Hibernate can also have more objects to examine when it synchronizes changes. Lower database traffic on repeated keys and higher memory use on many distinct keys are two consequences of the same design.

### See It Yourself

With all the example classes in place, run the app. Substitute the password you chose for the disposable database login.

```bash
CATALOG_DB_PASSWORD=your_local_password mvn spring-boot:run
```

Among the startup and SQL logs, look for these lines from the runner:

```text
Same reference within transaction: true
Same reference within transaction: true
Same reference across transactions: false
JPQL returned same reference: true
Name after find: Desk Lamp
Name after refresh: Reading Lamp
```

For the first two service calls, count one product `SELECT` per call, not one per `find`. The SQL is equivalent to the following, with Hibernate adding aliases as needed:

```sql
select id, name
from catalog_product
where id = ?;
```

The later query and refresh examples produce additional SQL. The seed insert and direct update use `JdbcTemplate`, so they are not emitted by the `org.hibernate.SQL` logger. To see the cache path itself, set a breakpoint in `DefaultLoadEventListener.onLoad` and step through both finds in the first service call. On the first, the context has no loaded product for the key. On the second, inspect the same context and find Product A already registered.

**Key points**
- The factory stores mapping metadata at startup; the session stores managed instances at run time.
- Spring’s shared `EntityManager` proxy routes both finds to the session bound to the current transaction.
- A first-level hit saves the database load, not the Java method call.

## Keep the Context Within a Work Unit

Reusing product `42` several times is cheap. Loading 100,000 different products into one context is a different workload. There are few opportunities for reuse, but each managed product takes space. If several such jobs run at once, their retained objects compete for the same JVM memory. You may see more time spent collecting garbage and longer flushes even when each individual lookup is fast.

*Flushing* sends pending changes to the database without committing the transaction. *Clearing* detaches every entity from the context. For a job that must modify many managed entities in one transaction, you can flush and then clear at intervals to bound the number of entities retained by this loop. The order matters: clearing first can discard changes that haven’t been flushed.

```mermaid
flowchart TD
    Load["Load and rename 250 products"] --> Choice["Choose what the context retains"]
    Choice -->|Keep| Retain["Retain products until close"]
    Choice -->|Release| Flush["Flush pending updates"]
    Flush --> Clear["Clear the context"]
    Clear --> Next["Load the next window"]
```
1. **Load and rename 250 products** puts up to 250 objects under management and changes their names in memory.
2. **Choose what the context retains** is the decision at the window boundary. Keeping objects supports reuse; releasing them keeps this loop’s managed set smaller.
3. The **Keep** branch goes to **Retain products until close**. Without a clear, objects from earlier windows stay managed alongside later ones.
4. The **Release** branch goes to **Flush pending updates**. Hibernate sends the updates for changed products while it still tracks those changes.
5. **Clear the context** drops the context’s references and detaches those products. It does not undo the SQL already sent in the transaction.
6. **Load the next window** starts with an empty context. The next set of objects is managed independently of the previous set, but it is still part of the same database transaction.

Here are both paths. Call either public method from another Spring bean. The windowed method owns its write transaction when called without an enclosing one. Don’t call it as a helper inside a broader transaction that expects other entities to remain managed: `clear()` would detach those too.

```java
package com.example.catalog;

import java.util.List;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProductMaintenance {

    private static final int WINDOW_SIZE = 250;

    private final EntityManager entityManager;

    public ProductMaintenance(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public void renameAllInOneContext(List<Long> productIds, String newName) {
        for (long productId : productIds) {
            rename(productId, newName); // Wrong for a large job: every loaded product stays managed.
        }
    }

    @Transactional
    public void renameInWindows(List<Long> productIds, String newName) {
        int processed = 0;
        for (long productId : productIds) {
            rename(productId, newName);
            processed++;
            if (processed % WINDOW_SIZE == 0) {
                entityManager.flush(); // Send pending changes before detaching their objects.
                entityManager.clear();
            }
        }
    }

    private void rename(long productId, String newName) {
        Product product = entityManager.find(Product.class, productId);
        if (product == null) {
            throw new IllegalArgumentException("Unknown product: " + productId);
        }
        product.rename(newName);
    }
}
```

The final partial window is flushed at normal commit. If the transaction rolls back, so do the changes already sent by earlier flushes. A window size of `250` illustrates the mechanism; it isn’t a performance target, and it doesn’t configure JDBC batching. This example limits how many products the context keeps, not the size of the input list or the number of distinct row reads.

It also doesn’t shorten the database transaction. A long job can occupy a pool connection and hold locks on updated rows until commit. If that is the problem, clearing the context is the wrong fix. Decide whether the job can commit smaller units independently, including what happens if a later unit fails. If a job only needs product names and never edits them, reading just the required values in bounded pages can avoid managing the entity objects in the first place.

**Key points**
- Many distinct entities make the context grow even if each entity is loaded only once.
- Flush before clearing if you want to keep pending changes.
- Clearing bounds managed state; it does not commit, release transaction locks, or make a long transaction short.

## What the First-Level Cache Is NOT

Three questions about product `42` sound similar but ask different parts of the system for an answer. Start by asking whether you need a set of matching rows, a shared value, or a database reread.

```mermaid
flowchart TD
    Start["Question about product 42"] --> Match["Which rows match"]
    Start --> Share["Do calls share an object"]
    Start --> Fresh["What does the row say now"]
    Match --> Query["Execute the query"]
    Share --> Scope["Check the context boundary"]
    Fresh --> Refresh["Refresh within transaction visibility"]
```
1. **Question about product 42** starts with one identity, but the question may be about more than identity.
2. **Which rows match** leads to **Execute the query**. The persistence context does not know the result of an arbitrary filter.
3. **Do calls share an object** leads to **Check the context boundary**. The primary key alone does not establish that two calls use the same managed instance.
4. **What does the row say now** leads to **Refresh within transaction visibility**. Reusing the existing reference is not a reread; a refresh can load only data the transaction is allowed to see.

### Not a Query-Result Cache

JPQL is the Jakarta Persistence query language. It names mapped entity types and fields rather than tables and columns. With the optional query cache disabled, executing the following JPQL twice issues two `SELECT`s, even though the filter identifies the same primary key both times. Hibernate still applies the identity rule when it turns each result into a `Product`.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import jakarta.persistence.TypedQuery;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProductQueries {

    private final EntityManager entityManager;

    public ProductQueries(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public boolean sameReference(long productId) {
        TypedQuery<Product> query = entityManager.createQuery(
                "select product from Product product where product.id = :id",
                Product.class);
        query.setParameter("id", productId);

        Product first = query.getSingleResult();
        Product second = query.getSingleResult(); // Executes SQL again, then reuses the entity.
        return first == second;
    }
}
```

A `true` result tells you that Hibernate reused the object, not that it skipped the query. Use `find` when you already know the primary key and want the managed entity, as in `ProductReads`. Use a query when the database needs to decide which rows match, for example when you know a product name but not its ID. Rewriting such a query as a search through managed objects would ignore rows the context never loaded.

### Not a Shared Application Cache

Context A cannot hand Product A to context B as B’s managed entity. The two contexts do not share an identity map, even if they belong to the same application and use the same entity manager factory. Hibernate’s optional *second-level cache* can share entity state across contexts, but it does not give them one common mutable `Product` instance. With it disabled here, each new context needs its own first read of the product row.

Don’t keep a persistence context open across requests just to save a few reads. That extends the lifetime of its managed objects and their cached state. Nor should you pass an entity manager or session to another thread to share the map. Pass an ID or a value produced for the caller, and let each independent unit of work use its own context.

### Not a Guarantee of Fresh Data

Hibernate knows about changes you make to a managed `Product`. It does not automatically rewrite that object when SQL updates the row directly. In this example, `JdbcTemplate` and JPA use the same Spring-managed data source and participate in the same write transaction. The direct `UPDATE` changes the row, while the original managed object still says `Desk Lamp`.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProductSqlEdits {

    private final EntityManager entityManager;
    private final JdbcTemplate jdbc;

    public ProductSqlEdits(EntityManager entityManager, JdbcTemplate jdbc) {
        this.entityManager = entityManager;
        this.jdbc = jdbc;
    }

    @Transactional
    public NameReadings correctName(long productId, String newName) {
        Product product = entityManager.find(Product.class, productId);
        if (product == null) {
            throw new IllegalArgumentException("Unknown product: " + productId);
        }

        jdbc.update("update catalog_product set name = ? where id = ?", newName, productId);

        Product foundAgain = entityManager.find(Product.class, productId); // Wrong for a reread.
        String cachedName = foundAgain.getName();

        entityManager.refresh(product); // Reloads the row into this managed object.
        return new NameReadings(cachedName, product.getName());
    }

    public record NameReadings(String cachedName, String refreshedName) {
    }
}
```

`refresh` is appropriate here because you intentionally ran SQL outside Hibernate’s entity management and want to reload this one object. It can overwrite unflushed changes on that entity, so it’s not something to add after every find. If the row was changed by a different transaction, refresh still obeys your transaction’s *isolation*, the database rules that determine which changes it can see. For an ordinary rename, avoid the mismatch altogether: change the managed object and let Hibernate write it.

**Key points**
- Repeated JPQL can execute SQL twice and still return the same managed entity.
- A context is local to its unit of work, not shared application storage.
- `find` is not a refresh; reread explicitly when you need database state and can replace local state.

## Putting It All Together

In application code, don’t repeat a lookup merely because it’s cheap. If a rename method already has the product, use that reference. Load it by ID, make the change, and return the values the caller needs. A Java record makes a useful result here: it carries the product ID and name without passing a managed entity across the transaction boundary.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProductCatalog {

    private final EntityManager entityManager;

    public ProductCatalog(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional
    public ProductView rename(long productId, String newName) {
        Product product = entityManager.find(Product.class, productId);
        if (product == null) {
            throw new IllegalArgumentException("Unknown product: " + productId);
        }

        product.rename(newName); // Change the managed instance, not the row separately.
        return new ProductView(productId, product.getName());
    }

    public record ProductView(long id, String name) {
    }
}
```

Call this method through Spring from a caller without an existing transaction. The method constructs the result while the product is managed. The caller receives the result only after Spring successfully finishes the transaction. If Hibernate detects a changed name, it sends the update during flush; there’s no need to load the product again or explicitly save the already managed object.

```mermaid
flowchart TD
    Call["Call ProductCatalog.rename"] --> Find["Find product 42 once"]
    Find --> Change["Rename the managed product"]
    Change --> View["Build ProductView"]
    View --> Commit["Flush and commit"]
    Commit -->|Success| Result["Return ProductView"]
    Commit -->|Failure| Error["Propagate the error"]
```
1. **Call ProductCatalog.rename** enters through Spring’s proxy, which starts the write transaction for this example.
2. **Find product 42 once** resolves its identity and loads it if the context does not already have it. If it is absent, the method fails before changing anything.
3. **Rename the managed product** changes the one instance representing that row in the context. Further ordinary finds in the same context would see the changed name on that object.
4. **Build ProductView** copies the ID and name into a value the caller can use without an entity manager.
5. **Flush and commit** checks for changes, sends the pending update if needed, and finishes the database transaction on the normal path.
6. On **Success**, **Return ProductView** hands the value to the caller after commit.
7. On **Failure**, **Propagate the error** reports the transaction failure instead of handing back a successful result.

When you investigate a missing `SELECT` or an old value, start with the same question: *Which persistence context handled this lookup?* If it already held the product, getting the same object is the intended result. If you crossed a context boundary, measure the new load. If you stayed inside one context but changed the row outside entity management, decide whether you need a refresh or a different write path. Those are distinct problems, and each has a different fix.

**Key points**
- Load by identity, keep the managed reference, and change it within the unit of work.
- Return values, not managed entities, when callers only need the result.
- Diagnose reuse and stale reads by locating the persistence context boundary first.
