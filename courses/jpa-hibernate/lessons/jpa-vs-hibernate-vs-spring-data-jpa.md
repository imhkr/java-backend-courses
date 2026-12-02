# JPA vs Hibernate vs Spring Data JPA

A team stores customer orders in PostgreSQL. Their data layer is plain JDBC: each finder method opens a `Connection`, concatenates a SQL string, loops over the `ResultSet`, and copies columns into a POJO by hand. A column gets renamed in a migration. Nothing in the Java code fails, because the SQL lived in a string the compiler never looked at. The service starts, serves traffic, and throws `column "custumer_id" does not exist` under load, hours after the deploy window closed.

The team rewrites the layer with annotated entities. The entity mapping gives the column name one place to live. With Hibernate schema validation enabled (`spring.jpa.hibernate.ddl-auto=validate`), a missing mapped column can stop startup instead of failing on the first request that uses it. The team stops writing SQL for common lookups: Spring Data JPA derives a query from a method such as `findByCustomerId`, and Hibernate still executes SQL against PostgreSQL. The mapping code that used to be copied into fifty methods disappears.

That rewrite touches three different pieces of software, and beginners routinely blend them into one word, "JPA". The blend causes real bugs: someone imports `org.hibernate.Session` everywhere and then cannot upgrade or swap, or someone expects the annotation layer to write their database schema correctly in production.

The three pieces answer three different questions. What contract does my code speak? Which engine executes it? Who writes the boring repository methods? **JPA is the specification that defines the annotations and interfaces you program against; Hibernate is the implementation that turns them into SQL; Spring Data JPA supplies repository proxies backed by reusable implementations and query handlers, normally initialized at startup.**

## The Three Layers and the Code You Write

Start with what each name actually is on disk. Jakarta Persistence (JPA) is a specification. Its API is published as `jakarta.persistence:jakarta.persistence-api` and contains interfaces such as `EntityManager` and annotations such as `@Entity`, `@Id` and `@ManyToOne`. It contains no engine: put it on the classpath alone and nothing talks to a database. This is the same split you already know from JDBC, where `Connection` is an interface and the PostgreSQL driver implements it, and from Servlets, where `HttpServlet` is API and Tomcat runs it.

Hibernate is the engine. It implements the JPA contract: reads your annotations at startup, builds an internal model of your tables, translates JPQL into SQL, tracks managed entities in a persistence context, notices changes to them, and orders the resulting INSERT, UPDATE and DELETE statements. In a Spring Boot application it is the default provider and you rarely name it in your own code.

Spring Data JPA is a third jar that sits above the JPA API. It answers a narrower question: how can repositories share common data-access and transaction code? Spring Data lets you declare interfaces and uses proxies to dispatch calls to reusable implementations and query handlers.

Here is the entity you will use throughout. It imports nothing but JDK and `jakarta.persistence` types, which is exactly the point.

```java
package com.example.orders;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.time.Instant;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @GeneratedValue
    private Long id;

    private String customerId;

    private BigDecimal total;

    private Instant createdAt;

    protected Order() {
    }

    public Order(String customerId, BigDecimal total) {
        this.customerId = customerId;
        this.total = total;
        this.createdAt = Instant.now();
    }

    public Long getId() {
        return id;
    }

    public String getCustomerId() {
        return customerId;
    }

    public BigDecimal getTotal() {
        return total;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
```

1. The imports are all `jakarta.persistence` and JDK; no Hibernate, no Spring.
2. `@Entity` marks the class as mapped to a table; the engine reads it at startup.
3. `@Id` with `@GeneratedValue` declares the primary key and delegates generation to the database-backed strategy.
4. The `protected` no-arg constructor satisfies the Jakarta Persistence entity constructor requirement.
5. The remaining fields map to columns by name; there is no mapping code, only metadata.

```mermaid
flowchart TB
    A["Service code"] --> B["Spring Data JPA repositories"]
    B --> C["JPA API: jakarta.persistence"]
    C --> D["Hibernate engine"]
    D --> E["JDBC driver"]
    E --> F["PostgreSQL"]
```

1. Service code holds business rules and calls repository interfaces; it names no SQL.
2. Spring Data JPA creates proxies for the interfaces you declare when it initializes the repositories, normally at startup.
3. The JPA API is the contract both sides speak: `EntityManager`, annotations, JPQL strings.
4. Hibernate implements that contract and does the real work of translation and change detection.
5. The JDBC driver carries the generated SQL to the database.
6. PostgreSQL stores rows and returns them.

Each layer removes a different cost. Hibernate removes hand-written row-to-object mapping. JPA removes dependence on one vendor's classes. Spring Data removes the repeated repository code. The price is indirection: to diagnose a slow query, trace the repository call to the SQL Hibernate sends, then inspect what PostgreSQL does with that SQL.

**Key points**
- JPA is the specification and API; Hibernate is a provider; Spring Data JPA supplies repository proxies.
- The split mirrors JDBC: interface above, vendor driver below.
- Each layer you add trades directness for less repeated code.

## The JPA Contract and Hibernate the Engine

### What the specification guarantees

The specification is a document plus the API jar. It fixes the semantics: what `persist` must do, when a change to a managed object must be noticed, what a JPQL query means, how locking modes behave. Using standard mappings, APIs, and JPQL reduces the code changes needed to switch providers. Provider configuration and behavior that the specification leaves open still need to be reviewed and tested.

It also fixes the vocabulary. When two engineers disagree about whether something is "JPA", the answer is usually: is it defined by the Jakarta Persistence specification? `@Entity`, `@OneToMany`, `EntityManager`, JPQL, `@Version` are JPA.

### What the engine adds

Hibernate offers more than the specification requires, in `org.hibernate` packages. `@BatchSize`, `@Fetch(FetchMode.SUBSELECT)`, `StatelessSession`, the `@Filter` API and enriched proxies are Hibernate features, not portable JPA. Using them is sometimes correct; doing it by default is how teams discover, mid-upgrade, that their "JPA" application never was portable.

The raw JPA path, written without Spring Data, shows what the engine actually needs from you:

```java
package com.example.orders;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;
import jakarta.persistence.EntityTransaction;
import java.math.BigDecimal;

public class JpaDirectDemo {

    private final EntityManagerFactory emf;

    public JpaDirectDemo(EntityManagerFactory emf) {
        this.emf = emf;
    }

    public Long placeOrder(String customerId, BigDecimal total) {
        try (EntityManager em = emf.createEntityManager()) {
            EntityTransaction tx = em.getTransaction();
            try {
                tx.begin();
                Order order = new Order(customerId, total);
                em.persist(order);
                tx.commit();
                return order.getId();
            } catch (RuntimeException | Error failure) {
                if (tx.isActive()) {
                    try {
                        tx.rollback();
                    } catch (RuntimeException rollbackFailure) {
                        failure.addSuppressed(rollbackFailure);
                    }
                }
                throw failure;
            }
        }
    }
}
```

1. `EntityManagerFactory` is the standard JPA factory type; in Spring Boot it is built from Hibernate configuration behind the scenes of the starter.
2. `createEntityManager` opens a unit of work with its own persistence context.
3. `tx.begin()` starts a resource-local JPA transaction. The application-managed persistence context belongs to the `EntityManager` and can span transactions until the manager is closed.
4. `persist` makes the entity managed. Hibernate may access a sequence at this point or, with an identity strategy, execute the INSERT early to obtain the identifier.
5. `commit` flushes pending changes, including the INSERT if it has not already executed, before committing the transaction.
6. Try-with-resources closes the application-managed `EntityManager`, releases its resources, and detaches its entities.

The most common portability mistake is naming the concrete engine in field types. Use the corresponding Jakarta Persistence types and methods: `EntityManagerFactory.createEntityManager()` and `EntityManager.find()`.

```java
// Wrong: the field type is Hibernate's own API
package com.example.orders;

import org.hibernate.Session;
import org.hibernate.SessionFactory;

public class HibernateCoupledDao {
    private final SessionFactory sessions;

    public HibernateCoupledDao(SessionFactory sessions) {
        this.sessions = sessions;
    }

    public Order load(Long id) {
        try (Session session = sessions.openSession()) {
            return session.find(Order.class, id);
        }
    }
}
```

```java
// Right: portability is a type choice, made once
package com.example.orders;

import jakarta.persistence.EntityManager;
import jakarta.persistence.EntityManagerFactory;

public class JpaPortableDao {
    private final EntityManagerFactory emf;  // standard JPA type
    public JpaPortableDao(EntityManagerFactory emf) { this.emf = emf; }
    public Order load(Long id) {
        EntityManager em = emf.createEntityManager();
        try {
            return em.find(Order.class, id);  // same behaviour, portable API
        } finally {
            em.close();
        }
    }
}
```

Both examples close the manager or session they open. An unlocked primary-key lookup is allowed without an explicit transaction, but the returned entity is detached once the manager closes. The portability difference is that `HibernateCoupledDao` depends on Hibernate's API, while `JpaPortableDao` uses Jakarta Persistence.

```mermaid
classDiagram
    class EntityManagerFactory
    class EntityManager
    class SessionFactory
    class Session
    EntityManagerFactory <|-- SessionFactory
    EntityManager <|-- Session
    EntityManagerFactory ..> EntityManager : createEntityManager()
    SessionFactory ..> Session : openSession()
    EntityManager : persist(Object)
    EntityManager : find(Class, Object)
```

1. `EntityManager` is the JPA interface your code should depend on.
2. `EntityManagerFactory` creates managers; `SessionFactory` is its Hibernate counterpart and can open Hibernate sessions.
3. `Session` extends `EntityManager`; `SessionFactory` extends `EntityManagerFactory`. Sessions and managers execute queries, not their factories.
4. `find` and `persist` are examples of standard `EntityManager` methods inherited by `Session`. Hibernate also adds methods outside that contract.

**Key points**
- The specification fixes semantics and vocabulary; the engine executes them.
- Hibernate features outside `jakarta.persistence` are optional and non-portable.
- Depend on `EntityManager` in field and parameter types; reach for `org.hibernate` deliberately.

## Spring Data JPA: Repositories Without Implementations

Spring Data JPA removes repeated repository code. It discovers repository interfaces and registers bean definitions for them. At initialization, it creates a proxy and normally uses a `SimpleJpaRepository` target for inherited CRUD operations. Declared query methods go through separate query handlers.

```java
package com.example.orders;

import java.math.BigDecimal;
import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface OrderRepository extends JpaRepository<Order, Long> {

    List<Order> findByCustomerId(String customerId);

    List<Order> findByTotalGreaterThan(BigDecimal min);

    @Query("select o from Order o where o.customerId = :customerId and o.total > :min")
    List<Order> findLargeOrdersFor(@Param("customerId") String customerId,
                                   @Param("min") BigDecimal min);
}
```

1. You do not write an implementation class. Spring Data creates the repository proxy when it initializes the repository, normally at startup.
2. `JpaRepository<Order, Long>` contributes `findById`, `save`, `deleteById`, `findAll`, `count` and paging variants, typed to `Order` and `Long`.
3. For `findByCustomerId`, Spring Data parses the subject and predicate, resolves `customerId` as a Java property, and derives an equality query whose handling can depend on whether the argument is null.
4. `findByTotalGreaterThan` shows a comparison keyword; Spring Data supports `GreaterThan`, `Between`, `Like`, `OrderBy` and others.
5. `@Query` is the escape hatch when a derived name becomes unreadable. For the declared JPQL shown here, the provider validates the query against the entity model at repository initialization, normally during startup.

The derivation rules are worth memorising in outline, because they explain the startup failures you will see.

| Method fragment | Equivalent JPQL clause for a non-null argument |
|---|---|
| `findByCustomerId` | `where o.customerId = ?1` |
| `findByTotalGreaterThan` | `where o.total > ?1` |
| `findByCustomerIdOrderByCreatedAtDesc` | `where o.customerId = ?1 order by o.createdAt desc` |

1. The first row shows the plain equality case and positional parameter binding.
2. The second shows a comparison keyword appended to a property name.
3. The third shows ordering folded into the same name.

If Spring Data cannot resolve a property in a derived method name, repository initialization fails. With default eager initialization this stops startup; with lazy initialization the error can surface on first use.

```mermaid
flowchart TB
    A["Derived method at repository initialization"] --> B["Parse subject, predicates, and sort"]
    B --> C["Resolve Java property paths"]
    C --> D{"Properties resolve?"}
    D -->|"yes"| E["Prepare derived query"]
    D -->|"no"| F["Repository initialization fails"]
    E --> G["On invocation, adapt query and bind arguments as needed"]
    G --> H["Execute through EntityManager"]
```

1. Scanning discovers repository interfaces. Spring Data resolves derived query methods when it initializes each repository.
2. The subject describes the operation, such as find or count. The predicate describes the filters and can include an `OrderBy` clause.
3. Spring Data resolves property paths on the Java domain type, not against database column names.
4. If a property path cannot be resolved, repository initialization fails. With eager initialization, that means startup fails.
5. Spring Data prepares the derived query and adapts it at invocation time when needed. For example, a null argument to an equality finder becomes `IS NULL`.
6. The query handler binds any applicable parameters and executes the query through `EntityManager`.

Spring Data does not replace the lower layers; it calls them. When a query needs something derivation cannot express, for example a bulk update with vendor-specific syntax, you can inject the `EntityManager` into a small custom class and keep both styles in the same application.

**Key points**
- Spring Data creates the repository proxy on initialization; you write no implementation class.
- Derived names are checked against Java properties at repository initialization, normally at startup. The query can vary with the arguments.
- `@Query` covers the cases method names cannot express.

## Under the Hood

Here is the trace for `orderRepository.findById(42L)` with default repository transactions, no enclosing transaction, no cache hit, and a matching row.

```mermaid
sequenceDiagram
    participant Ctrl as Controller
    participant Repo as Repository proxy
    participant SJ as SimpleJpaRepository
    participant EM as Shared EntityManager proxy
    participant Session as Hibernate SessionImpl
    participant JDBC as JDBC driver
    participant DB as PostgreSQL

    Ctrl->>Repo: findById(42L)
    Note over Repo: Transaction advice begins a read-only transaction
    Repo->>SJ: findById(42L)
    SJ->>EM: find(Order.class, 42L)
    EM->>Session: delegate to bound manager
    Session->>JDBC: execute SELECT by id
    JDBC->>DB: SELECT by id
    DB-->>JDBC: matching row
    JDBC-->>Session: result set
    Session-->>EM: managed Order
    EM-->>SJ: Order
    SJ-->>Repo: Optional of Order
    Note over Repo: Transaction advice completes the transaction
    Repo-->>Ctrl: Optional of Order
```

1. The injected `orderRepository` bean is a JDK dynamic proxy created by Spring Data's repository factory when the repository initializes, normally during context startup.
2. For inherited `findById`, transaction advice uses `SimpleJpaRepository`'s read-only transaction metadata before invoking the target. It joins an existing transaction if present; otherwise it starts a read-only one. Declared query methods do not inherit this default.
3. `SimpleJpaRepository` calls the injected `jakarta.persistence.EntityManager`. That object is a shared proxy that resolves, per call, the real manager bound to the current thread and transaction by Spring's transaction synchronization.
4. The real manager in a Boot application with Hibernate is `SessionImpl`. Its `find` first consults the persistence context, an identity map of loaded entities.
5. If the persistence context cannot satisfy the lookup, an enabled second-level cache may supply the entity state. Otherwise Hibernate executes a SELECT through JDBC, potentially reusing an existing load plan.
6. If PostgreSQL returns a matching row, Hibernate materializes the entity using its mapping and tracks it in the persistence context as part of loading it. `EntityManager.find` returns the entity or `null`; `SimpleJpaRepository.findById` wraps that result in an `Optional`. By the time the controller receives it, the entity may already be detached if the repository owned the transaction and its manager has closed.

The startup path below assumes default eager repository initialization. It also shows what happens later for a plain, unlocked `findById` call.

```mermaid
flowchart TB
    A["Discover repositories and register factory bean definitions"] --> B["Initialize EntityManagerFactory and build Hibernate mapping model"]
    B --> C["Initialize repository: resolve derived methods and validate declared JPQL"]
    C --> D["Create and expose repository proxy"]
    D --> E["Controller calls findById"]
    E --> F["Transaction advice, then SimpleJpaRepository.findById"]
    F --> G["Shared EntityManager delegates to the bound Hibernate session"]
    G --> H{"Can the persistence context satisfy the lookup?"}
    H -->|"yes"| I["Reuse the managed instance without a SELECT"]
    H -->|"no"| K{"Can the second-level cache supply the state?"}
    K -->|"yes"| L["Load the entity from cached state"]
    K -->|"no"| J["Select via JDBC and load the entity if found"]
    I --> M["Repository returns Optional"]
    L --> M
    J --> M
```

1. Spring Data scans configured packages for repository interfaces, including eligible interfaces declared with `@RepositoryDefinition`, and registers their factory bean definitions.
2. Hibernate builds its mapping model when the `EntityManagerFactory` initializes: tables, columns, identifiers, and associations.
3. At repository initialization, Spring Data resolves derived methods and asks the provider to validate declared JPQL. Native SQL is not validated by this JPQL check.
4. The factory exposes the repository proxy as the bean. With lazy initialization, query resolution and proxy creation can happen on first use instead of at startup.
5. The controller calls `findById` on the repository proxy.
6. For this inherited method, transaction advice runs before dispatch to `SimpleJpaRepository`.
7. The shared `EntityManager` delegates to the bound Hibernate session.
8. For a plain, unlocked lookup, Hibernate checks the persistence context first.
9. An initialized managed instance can satisfy the lookup without another SELECT.
10. If the first-level cache misses, Hibernate can use the second-level cache when available. Otherwise it executes a SELECT via JDBC and materializes the entity if a row exists. The repository returns an empty `Optional` if no entity is found.

Nothing about transactions disappeared when Spring Data arrived. For calls made through the Spring proxy, `TransactionInterceptor` applies the transaction metadata using the configured transaction manager. In the resource-local setup shown here, `JpaTransactionManager` manages the `EntityManager` and drives the JPA transaction. Each layer delegates downward; none replaces the layer below.

### See It Yourself

In `application.yml`, set `logging.level.org.hibernate.SQL` to `DEBUG` and optionally set `spring.jpa.properties.hibernate.format_sql` to `true`. Then call the endpoint and inspect the SQL Hibernate logs. To follow the `findById` trace, invoke `orders.findById(42L)` rather than the derived finder used by the endpoint below. Break in `SimpleJpaRepository.findById` and step into `EntityManager.find` to follow the shared proxy to Hibernate. The debugger can show additional advice and invocation frames.

**Key points**
- Inherited `findById` goes through the repository proxy and `SimpleJpaRepository` to Hibernate via the shared `EntityManager`. It needs JDBC only if it must read the database.
- Repeating a plain, unlocked ID lookup in the same persistence context can reuse the managed instance without another SELECT.
- With eager initialization, bad derived names or invalid declared JPQL can fail startup. These checks do not validate native SQL or prove that a query will run successfully.

## Production Concerns and Pitfalls

The layering changes where failures live. Three settings and one habit decide whether your first production deployment is quiet.

Schema ownership. `spring.jpa.hibernate.ddl-auto=update` lets Hibernate change parts of the schema, but it cannot infer a rename or data migration from a changed mapping. In production, use versioned migrations and explicitly configure `spring.jpa.hibernate.ddl-auto=validate` to detect mapping problems such as missing mapped columns without changing the schema.

Transaction boundaries. With default repository transactions, inherited writes such as `save` can each start and commit a transaction when no outer transaction exists. Declared query methods have no transaction configuration by default. For writes that must succeed or fail together, put `@Transactional` on the Spring-managed service entry point and invoke it through its proxy.

Fetching. A common avoidable cost is an N+1 query pattern: one query loads the parent rows, then accessing a lazy association in a loop can trigger a separate query for each parent. It compiles, it works in tests with five rows, and it collapses at scale. Chapter 8 of this course is entirely about it; for now, log the SQL and count the statements per request.

Choosing the layer for a job is a small decision with a clear shape.

```mermaid
flowchart TB
    A["New persistence operation"] --> B{"Plain CRUD or derived query"}
    B -->|"yes"| C["Repository interface method"]
    B -->|"no"| D{"Reusable JPQL or bulk statement"}
    D -->|"yes"| E["@Query or custom class with EntityManager"]
    D -->|"no"| F{"Set-based or reporting SQL"}
    F -->|"yes"| G["Native query or JDBC"]
    F -->|"no"| H["Custom repository fragment or adapter"]
```

1. Every new operation starts at the same question.
2. Use the repository interface if an inherited CRUD method or a derived finder already expresses the operation.
3. Otherwise, use declared JPQL or `EntityManager` when JPQL expresses the operation clearly. JPQL can perform set-based work, including aggregates and bulk updates, without loading every entity.
4. Use a native repository query or JDBC if the operation is clearer in SQL or needs a database-specific feature.
5. If neither a fixed JPQL query nor a native query is a good fit, a custom fragment or adapter can implement the operation without requiring a model redesign.

| Concern | Owner | What to configure |
|---|---|---|
| Schema changes | migrations | `ddl-auto: validate` |
| Transaction scope | service layer | `@Transactional` on services |
| Query shape | Hibernate SQL logger | `logging.level.org.hibernate.SQL=DEBUG` |

1. The first row keeps the database under migration control and uses Hibernate only as a checker.
2. The second row places transaction boundaries where one business operation lives.
3. The third row is how you see what the engine actually sends.

Decide whether to use `spring.jpa.open-in-view` early. In a servlet application, it can keep a request-bound `EntityManager` open after the service transaction ends, allowing lazy loads during rendering or serialization. Disabling it removes that request-wide scope. In the usual transaction-scoped service, load the needed data before returning so serialization does not try to initialize a detached association.

**Key points**
- Migrations own the schema; Hibernate validates it, and validation failures should stop the deploy.
- Transactions belong on service methods that represent one unit of work.
- Check SQL per request; repeated queries for individual parent IDs can reveal an N+1 fetching problem.

## What JPA vs Hibernate vs Spring Data JPA Is NOT

### It is not a choice between three products

You do not pick one. A Spring Boot data layer normally uses all three at once: Spring Data generates the repository, the repository calls the JPA API, Hibernate executes it. The real vendor decision is which JPA provider you use, Hibernate or another implementation, and Boot's default already answers it. Asking "JPA or Hibernate" is like asking "JDBC or the PostgreSQL driver".

### It is not a reason to stop reading SQL

Hibernate translates JPQL into SQL, but PostgreSQL chooses the execution plan using the SQL, available indexes, and planner statistics. For a slow endpoint, inspect both the statements Hibernate sends and the database execution plan before deciding whether to change fetching, the query, an index, or something else. Treat the SQL log as part of the API you are responsible for.

### It is not a solution to the object-relational mismatch

Objects have reference identity and can use references and inheritance. Relational rows are identified by keys, with relationships represented by foreign keys and traversed with joins. The mapping problem is real and permanent. Hibernate removes the hand-written translation code, not the mismatch, which is why detached entities, N+1 queries and lazy loading exist at all. Those are consequences of the problem the tool addresses, not evidence that you configured it badly.

**Key points**
- The three are layers used together, not alternatives.
- Reading the generated SQL remains a core skill.
- The mismatch the tool maps survives the tool; the rest of the course lives there.

## Putting It All Together

This slice uses `spring-boot-starter-webmvc`, `spring-boot-starter-data-jpa`, and the PostgreSQL JDBC driver (`org.postgresql:postgresql`). Before starting it, provision the database and apply migrations for the `orders` table and its identifier generation objects; `validate` does not create them.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: app
    password: app
  jpa:
    hibernate:
      ddl-auto: validate      # compare entities to schema, do not alter it
    open-in-view: false
logging:
  level:
    org.hibernate.SQL: DEBUG
```

1. The datasource points Hibernate at PostgreSQL through the JDBC driver.
2. `ddl-auto: validate` fails startup on detected mapping problems such as a missing mapped table or column, without changing the schema.
3. `open-in-view: false` disables the request-wide `EntityManager`. Fetch data needed by the response before the service's persistence context closes.
4. `logging.level.org.hibernate.SQL: DEBUG` enables Hibernate's SQL logger. It does not log bind values or statements issued through unrelated JDBC code.

```java
package com.example.orders;

import java.util.List;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderRepository orders;

    public OrderController(OrderRepository orders) {
        this.orders = orders;
    }

    @GetMapping("/customers/{customerId}/orders")
    public List<Order> byCustomer(@PathVariable String customerId) {
        return orders.findByCustomerId(customerId);
    }
}
```

1. The controller depends only on the Spring Data interface; it names no `EntityManager`, no Hibernate type, no SQL.
2. Constructor injection makes the dependency explicit and replaceable in tests.
3. The proxy dispatches `findByCustomerId` to Spring Data's derived-query handler, not to `SimpleJpaRepository`. The handler executes through the shared `EntityManager` and Hibernate. This finder does not start a transaction by default.

Design top-down and debug bottom-up. A new feature starts as a repository method; the lower layers appear only when the generated one is not enough. When something is slow or wrong, read the SQL Hibernate printed and walk the stack upward. Keep `jakarta.persistence` as your default vocabulary, use `org.hibernate` features on purpose, and let Spring Data write the methods it writes better than you.

**Key points**
- Inject the repository interface so the controller does not depend on Hibernate or SQL.
- Start with a repository method and use a lower layer only when you need more control.
- Debug persistence problems from the SQL upward through the layers that produced it.
