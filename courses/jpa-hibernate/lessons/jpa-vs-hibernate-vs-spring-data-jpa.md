# JPA vs Hibernate vs Spring Data JPA

A developer joins a Spring Boot team and opens the persistence package. One class imports `jakarta.persistence.Entity`. Another imports `org.hibernate.annotations.BatchSize`. A third is an interface that extends `JpaRepository` and has no implementation anywhere in the codebase.

She asks which one "is the ORM". Three colleagues give three answers: "JPA", "Hibernate", and "Spring Data". All three are partly right, and the confusion costs real time, because the error messages, documentation, and configuration keys come from different projects.

When a query misbehaves, you need to know which layer produced it. A derived method name is parsed by Spring Data. The JPQL it produces is executed by Hibernate. The rules about when a change is flushed are written in the Jakarta Persistence specification. Debugging goes faster once you can point at the right layer.

This lesson separates the three, shows the same task at each level, and explains how to decide which API to call in a given piece of code.

## The problem: three names for one stack

The names get used interchangeably in blog posts, job descriptions, and even stack traces. "We use JPA" might mean the team writes `EntityManager` code, or uses Spring Data repositories, or simply has Hibernate on the classpath.

The confusion has history. Hibernate came first, in the early 2000s, as an open-source alternative to EJB entity beans. Its ideas shaped the first JPA specification in 2006. Spring Data JPA arrived around 2011 to remove the repository boilerplate that JPA still required. Each project kept growing, and each kept its own API surface.

Today they are layers that stack neatly, but only if you know where each layer's responsibility stops.

## The core idea

**Jakarta Persistence is the specification, Hibernate ORM is an implementation of it, and Spring Data JPA is a repository abstraction built on top of that specification.**

```mermaid
flowchart TB
    A["Your code: services, controllers"] --> B["Spring Data JPA<br/>JpaRepository, derived queries, @Query"]
    A -.->|direct use when needed| C
    B --> C["Jakarta Persistence 3.2 API<br/>EntityManager, @Entity, JPQL, Criteria"]
    C --> D["Hibernate ORM 7<br/>implementation + extensions"]
    A -.->|unwrap for native features| D
    D --> E["JDBC driver + DataSource (HikariCP)"]
    E --> F[(Database)]
```

Calls normally flow top to bottom through each layer, and the dashed arrows show that your code may also skip down a layer when it needs an API the upper one does not offer.

## Layer 1: Jakarta Persistence, the contract

**Jakarta Persistence (JPA)**
A specification published by the Eclipse Foundation as part of Jakarta EE. Version 3.2 ships with Jakarta EE 11. It defines annotations (`@Entity`, `@Id`, `@OneToMany`), interfaces (`EntityManager`, `EntityManagerFactory`, `TypedQuery`), the JPQL query language, the Criteria API, and the lifecycle rules for entities.

A specification is a document plus a set of interfaces and a compatibility test kit. The `jakarta.persistence-api` jar contains almost no behaviour. Calling `em.persist()` with only that jar on the classpath fails, because nothing implements the interface.

The name changed in 2020 when Java EE moved to the Eclipse Foundation. "JPA" used to stand for Java Persistence API; the official name is now Jakarta Persistence, and the package moved from `javax.persistence` to `jakarta.persistence` in version 3.0. People still say "JPA", and so does this course.

Version 3.2 added several practical things worth knowing:

- `EntityManagerFactory.runInTransaction(...)` and `callInTransaction(...)` for simple programmatic transactions outside a container.
- `PersistenceConfiguration`, a way to build a persistence unit in Java code without `persistence.xml`.
- JPQL additions such as `union`, `intersect`, `except`, string concatenation with `||`, and `left()`/`right()`/`replace()` functions.
- Support for `java.time.Instant` and `java.time.Year` as basic types, and records as `@Embeddable` types.

Here is pure JPA with no Spring at all. It compiles against `jakarta.persistence-api` and runs with any compliant provider:

```java
package com.example.plainjpa;

import jakarta.persistence.EntityManagerFactory;
import jakarta.persistence.Persistence;

public class PlainJpaDemo {

    public static void main(String[] args) {
        try (EntityManagerFactory emf = Persistence.createEntityManagerFactory("shop")) {

            Long id = emf.callInTransaction(em -> {
                var product = new Product("Keyboard", 4999);
                em.persist(product);
                return product.getId();
            });

            emf.runInTransaction(em -> {
                var product = em.find(Product.class, id);
                product.reprice(4499);
            });

            var names = emf.callInTransaction(em ->
                    em.createQuery("select p.name from Product p where p.priceCents < :max", String.class)
                      .setParameter("max", 5000)
                      .getResultList());

            System.out.println(names);
        }
    }
}
```

```java
package com.example.plainjpa;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;

@Entity
public class Product {

    @Id
    @GeneratedValue
    private Long id;

    private String name;

    private int priceCents;

    protected Product() {}

    public Product(String name, int priceCents) {
        this.name = name;
        this.priceCents = priceCents;
    }

    public Long getId() { return id; }

    public void reprice(int newPriceCents) {
        this.priceCents = newPriceCents;
    }
}
```

The persistence unit named `shop` is declared in `META-INF/persistence.xml`, or built with `PersistenceConfiguration` in 3.2. Nothing in these two classes mentions Hibernate.

## Layer 2: Hibernate ORM, the engine

**Hibernate ORM**
A persistence library that implements Jakarta Persistence and adds its own native API and features. Hibernate ORM 7 fully implements Jakarta Persistence 3.2, requires Java 17 or later, and moved to the Apache License 2.0. It also implements Jakarta Data 1.0 through Hibernate Data Repositories.

Hibernate is where the real work happens: building SQL from JPQL, dialect-specific syntax, dirty checking, flush ordering, batching, lazy-loading proxies, the second-level cache, and type mapping. Other JPA implementations exist, mainly EclipseLink, but Spring Boot uses Hibernate by default and nearly all Spring projects stay with it.

Hibernate's native API centres on `Session` (which extends `EntityManager`) and `SessionFactory` (which extends `EntityManagerFactory`). Since Hibernate 5.2, these interfaces extend the JPA ones directly, so a `Session` is an `EntityManager` with extra methods. You reach them by unwrapping:

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.hibernate.Session;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class ProductBulkLoader {

    private final EntityManager em;

    public ProductBulkLoader(EntityManager em) {
        this.em = em;
    }

    @Transactional(readOnly = true)
    public List<Product> loadByIds(List<Long> ids) {
        Session session = em.unwrap(Session.class);
        return session.findMultiple(Product.class, ids);
    }
}
```

`findMultiple` was added to `Session` in Hibernate 7.0. It loads many entities of one type by id, in id-list order, using batched `select ... where id in (...)` statements. JPA has no equivalent. That is the usual reason to unwrap: a feature the spec does not cover.

> **Note:** Hibernate annotations such as `@BatchSize`, `@DynamicUpdate`, `@NaturalId`, and `@SQLRestriction` live in `org.hibernate.annotations`. Using them ties that entity to Hibernate. In practice almost every team accepts this, but do it on purpose and not by IDE auto-import accident.

Hibernate also owns most of the configuration keys you will tune. In Spring Boot they go under `spring.jpa.properties`:

```yaml
spring:
  jpa:
    open-in-view: false
    properties:
      hibernate:
        jdbc:
          batch_size: 50
        order_inserts: true
        default_batch_fetch_size: 32
```

## Layer 3: Spring Data JPA, the repository abstraction

**Spring Data JPA**
A Spring project that generates repository implementations at runtime from interfaces you declare. It belongs to the Spring Data release train (2026.x for Boot 4.1) and calls the Jakarta Persistence API underneath, so it works with whichever provider is configured.

You write an interface. Spring builds a proxy that implements it using an `EntityManager`. The examples in `com.example.catalog` assume the same `Product` entity as above, moved into that package with a `getName()` getter:

```java
package com.example.catalog;

import java.util.List;
import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface ProductRepository extends JpaRepository<Product, Long> {

    List<Product> findByPriceCentsLessThanOrderByNameAsc(int maxCents);

    Optional<Product> findByName(String name);

    @Query("select p.name from Product p where p.priceCents between :lo and :hi")
    List<String> namesInRange(@Param("lo") int lo, @Param("hi") int hi);
}
```

```java
package com.example.catalog;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CatalogService {

    private final ProductRepository products;

    public CatalogService(ProductRepository products) {
        this.products = products;
    }

    @Transactional
    public void discount(String name, int newPrice) {
        var product = products.findByName(name)
                .orElseThrow(() -> new IllegalArgumentException("Unknown product " + name));
        product.reprice(newPrice);
    }
}
```

Spring Data parsed `findByPriceCentsLessThanOrderByNameAsc` at startup and turned it into JPQL. Hibernate translated that JPQL into SQL:

```text
select p1_0.id, p1_0.name, p1_0.price_cents
from product p1_0
where p1_0.price_cents<?
order by p1_0.name
```

Spring Data contributes method-name query derivation, paging and sorting with `Pageable`, projections into interfaces or records, `@Query`, specifications, auditing (`@CreatedDate`, `@LastModifiedBy`), and transactional defaults on repository methods. It does not contribute dirty checking, lazy loading, or SQL generation. Those still come from the JPA provider.

> **Warning:** `discount` above never calls `products.save(product)`. It does not need to, because the entity is managed and Hibernate flushes the change at commit. Calling `save` on an already managed entity is harmless but misleading, and calling it on a *new* entity with a pre-assigned id triggers a `merge` and an extra `select`. Know which case you are in.

## The same task at three levels

Here is "find products cheaper than a limit" written three ways, so you can see what each layer removes.

**JPA via EntityManager**

```java
List<Product> cheap = em.createQuery(
        "select p from Product p where p.priceCents < :max order by p.name", Product.class)
    .setParameter("max", 5000)
    .getResultList();
```

**Hibernate native API**

```java
List<Product> cheap = em.unwrap(Session.class)
    .createSelectionQuery("from Product where priceCents < :max order by name", Product.class)
    .setParameter("max", 5000)
    .getResultList();
```

**Spring Data JPA**

```java
List<Product> cheap = products.findByPriceCentsLessThanOrderByNameAsc(5000);
```

All three produce the same SQL. The Hibernate version shows that HQL allows omitting `select p` and the alias, and `createSelectionQuery` returns a type that only permits reads. The Spring Data version removes the query string completely, at the cost of a long method name.

## Who owns what

When something breaks, use this table to decide which documentation to open.

| Concern | Owned by |
|---|---|
| `@Entity`, `@Id`, `@OneToMany`, cascade and fetch types | Jakarta Persistence |
| Entity lifecycle, flush rules, JPQL grammar | Jakarta Persistence |
| Generated SQL, dialects, batching, proxies, `LazyInitializationException` | Hibernate |
| `@BatchSize`, `@NaturalId`, `@Formula`, second-level cache | Hibernate |
| `JpaRepository`, derived queries, `Pageable`, `@Query` parsing | Spring Data JPA |
| `@Transactional`, `EntityManager` injection, `DataSource` | Spring Framework / Boot |
| `spring.jpa.*` and `spring.datasource.*` keys | Spring Boot |

A `PropertyReferenceException: No property 'priceCent' found` at startup is Spring Data failing to parse a method name. A `SemanticException` mentioning an unknown attribute in a `@Query` comes from Hibernate validating JPQL. A `TransactionRequiredException` comes from the JPA contract enforced by Hibernate, usually because a Spring `@Transactional` boundary is missing.

> **Interview:** "Is Spring Data JPA an ORM?" No. It is a repository abstraction. The ORM is the JPA provider, Hibernate by default. A good follow-up point: Spring Data JPA can be swapped to EclipseLink without changing repository interfaces, while Hibernate-specific annotations would need replacing.

## How Spring Boot wires the three together

Adding one starter brings in all three layers:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-jpa</artifactId>
</dependency>
<dependency>
    <groupId>org.postgresql</groupId>
    <artifactId>postgresql</artifactId>
    <scope>runtime</scope>
</dependency>
```

At startup Boot creates a HikariCP `DataSource` from `spring.datasource.*`, builds a `LocalContainerEntityManagerFactoryBean` backed by Hibernate, registers a `JpaTransactionManager`, scans for `@Entity` classes under your application's package, and enables Spring Data repository scanning. No `persistence.xml` is needed.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/shop
    username: shop
    password: ${DB_PASSWORD}
  jpa:
    open-in-view: false
    hibernate:
      ddl-auto: validate
```

The `EntityManager` you inject into a service is a shared, thread-safe proxy. Each call is routed to the persistence context bound to the current transaction. That is why constructor-injecting a single `EntityManager` into a singleton bean is safe in Spring, even though a real `EntityManager` is not thread-safe.

## Choosing the right API in your code

Use Spring Data repositories as the default for aggregate roots: loading by id, simple finders, paging, and saving new entities. They keep services short and are easy to mock in unit tests with `@MockitoBean`.

Drop to the `EntityManager` when you need JPA features the repository hides: `getReference` to set a foreign key without a `select`, explicit `flush` or `detach`, entity graphs built in code, or Criteria queries assembled from runtime filters. You can add these through a custom repository fragment, which keeps callers on the repository interface.

Unwrap the Hibernate `Session` only for provider features: `findMultiple`, `StatelessSession` for bulk jobs, filters, or natural-id lookups. Keep those calls in a small number of classes so they are easy to find.

> **Tip:** If a derived query name passes about four conditions, switch to `@Query`. `findByStatusAndRegionAndCreatedAtAfterAndOwnerIdOrderByCreatedAtDesc` is technically valid and nearly unreadable in a code review.

## Summary

Jakarta Persistence 3.2 is the contract: annotations, the `EntityManager`, JPQL, and the lifecycle rules. Hibernate ORM 7 is the engine that implements that contract, generates the SQL, and adds features of its own behind `Session` and `org.hibernate.annotations`. Spring Data JPA sits on top and writes repository implementations for you from interfaces and method names.

Most Spring Boot code lives at the Spring Data layer, dips into the `EntityManager` for finer control, and unwraps Hibernate for specific provider features. When something fails, the package of the exception and the table above tell you which project's documentation to read. Learning to place each behaviour in its layer is what turns "the ORM is doing something weird" into a specific, fixable problem.
