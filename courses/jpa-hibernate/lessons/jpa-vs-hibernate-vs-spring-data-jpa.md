# JPA vs Hibernate vs Spring Data JPA

A developer joins a Spring Boot team and finds three kinds of persistence code: `jakarta.persistence` annotations, Hibernate-specific imports, and repository interfaces with no visible implementations.

At first, she treats JPA, Hibernate, and Spring Data JPA as interchangeable names. When an exception appears, she searches all three projects’ documentation and is unsure which rules apply.

Then a derived repository method returns unexpected results. She traces the call: Spring Data JPA interprets the method name, the persistence provider executes the query, and Jakarta Persistence defines the standard API and behavior.

With that distinction, she has a practical way to work: use a repository for common data access, the JPA API when a repository does not fit, and Hibernate-specific features deliberately.

**Jakarta Persistence defines the persistence standard, Hibernate implements it, and Spring Data JPA adds a repository abstraction on top.**

## Why the names get mixed up

The three names often appear together in a Spring Boot application, but they describe different responsibilities. Jakarta Persistence, still commonly called JPA, defines standard annotations, interfaces, query languages, and persistence behavior. Hibernate ORM is an implementation of that standard and also offers provider-specific APIs. Spring Data JPA creates repository implementations from interfaces.

```mermaid
flowchart TB
    A["Application code"] --> B["Spring Data JPA repositories"]
    A --> C["Jakarta Persistence API"]
    B --> C
    C --> D["Hibernate ORM provider"]
    D --> E["JDBC and database"]
```

The diagram shows the usual relationship: repository calls use persistence APIs, which a provider such as Hibernate carries out against the database.

“JPA” remains a familiar shorthand, but the current specification and API are called Jakarta Persistence, and the API uses the `jakarta.persistence` package. Hibernate is not the only provider; EclipseLink is another. Spring Boot’s `spring-boot-starter-data-jpa` includes Spring Data JPA and uses Hibernate as its default provider.

When investigating behavior, first ask which layer owns it:

- For `@Entity`, `EntityManager`, and JPQL rules, start with Jakarta Persistence.
- For provider-specific annotations, configuration, or SQL behavior, look at Hibernate ORM.
- For repository interfaces and derived query names, look at Spring Data JPA.

## The three layers

### Jakarta Persistence: the contract

Jakarta Persistence specifies a standard API and behavior for working with persistent entities. Its types include `EntityManager`, `EntityManagerFactory`, and `TypedQuery`; its annotations include `@Entity` and `@Id`; and its query options include JPQL and Criteria queries.

The API alone does not connect an application to a database or generate SQL. A persistence provider must implement it and perform that work. The standard defines the contract; the provider handles implementation details such as SQL generation.

The contract also describes entity states and operations. For example, `persist` makes a new entity managed in a persistence context. Changes to a managed entity can be synchronized with the database during a flush. A flush can happen before transaction commit as well as at commit, depending on the situation. It is not necessary to call a repository’s `save` method after every change to a managed entity.

```mermaid
stateDiagram-v2
    [*] --> New
    New --> Managed: persist
    Managed --> Removed: remove
    Managed --> Detached: detach or close
    Detached --> Managed: merge returns a managed copy
    Removed --> Managed: persist
```

This simplified diagram shows common state transitions; the persistence context and transaction determine when changes are flushed.

### Hibernate ORM: the provider and its extensions

Hibernate ORM implements Jakarta Persistence. It translates queries such as JPQL into SQL, maps values to database types, and executes database operations. Hibernate also offers its own `Session` API, annotations, and features beyond the Jakarta Persistence standard.

An application can stay mostly provider-neutral by using standard APIs and annotations. A Hibernate-only feature makes the part of the application that uses it dependent on Hibernate. That can be a sensible choice; the important thing is to know where the dependency exists.

### Spring Data JPA: the repository abstraction

Spring Data JPA builds repository implementations from interfaces. It can derive queries from method names and lets you declare queries explicitly with `@Query`. The repository abstraction does not replace the provider: the provider still performs the persistence work.

A method such as `findByPriceCentsLessThanOrderByNameAsc` describes a condition and sort order. Spring Data JPA interprets the method name and builds a query; Hibernate executes it when Hibernate is the configured provider.

## The same task, three APIs

The examples below express the same task: find products cheaper than a given limit. They assume the `Product` entity shown first. In a Spring Boot application, the `spring-boot-starter-data-jpa` starter supplies the Spring Data JPA and persistence infrastructure.

The entity uses Jakarta Persistence annotations, not Hibernate or Spring Data types. `@GeneratedValue` uses the `AUTO` strategy by default; the provider and database determine how that strategy is implemented.

```java
package com.example.catalog;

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

    protected Product() {
    }

    public Product(String name, int priceCents) {
        this.name = name;
        this.priceCents = priceCents;
    }

    public Long getId() {
        return id;
    }

    public String getName() {
        return name;
    }

    public int getPriceCents() {
        return priceCents;
    }

    public void reprice(int newPriceCents) {
        this.priceCents = newPriceCents;
    }
}
```

With `EntityManager`, you write a JPQL query and bind its parameter. This is Jakarta Persistence code, even if Hibernate is the provider at runtime.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class JpaProductLookup {

    private final EntityManager entityManager;

    public JpaProductLookup(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<Product> cheaperThan(int maxCents) {
        return entityManager.createQuery(
                        "select p from Product p where p.priceCents < :max order by p.name",
                        Product.class)
                .setParameter("max", maxCents)
                .getResultList();
    }
}
```

If you need Hibernate’s API, you can unwrap the `EntityManager` to obtain a `Session`. This example uses Hibernate’s selection-query API. Keeping this dependency in a small adapter makes it easy to identify and reconsider.

```java
package com.example.catalog;

import jakarta.persistence.EntityManager;
import java.util.List;
import org.hibernate.Session;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

@Repository
public class HibernateProductLookup {

    private final EntityManager entityManager;

    public HibernateProductLookup(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Transactional(readOnly = true)
    public List<Product> cheaperThan(int maxCents) {
        Session session = entityManager.unwrap(Session.class);
        return session.createSelectionQuery(
                        "from Product p where p.priceCents < :max order by p.name",
                        Product.class)
                .setParameter("max", maxCents)
                .getResultList();
    }
}
```

For a common finder, Spring Data JPA can remove the query implementation. Hibernate still executes the query when it is the configured provider.

```java
package com.example.catalog;

import java.util.List;
import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;

public interface ProductRepository extends JpaRepository<Product, Long> {

    List<Product> findByPriceCentsLessThanOrderByNameAsc(int maxCents);

    Optional<Product> findByName(String name);
}
```

These approaches can return the same results, but do not assume they produce identical SQL. The provider, entity mappings, database dialect, and query shape affect the generated SQL.

## What JPA vs Hibernate vs Spring Data JPA Is NOT

### JPA is not the database engine

Jakarta Persistence defines a contract, not the complete runtime implementation. Including the API alone does not make an application able to persist entities. A provider such as Hibernate must perform the database work.

### Hibernate is not Spring Data JPA

Hibernate can be used without Spring Data JPA, and Spring Data JPA can work with a different JPA provider. Hibernate implements persistence behavior; Spring Data JPA provides repositories that use the persistence API.

### Spring Data JPA is not a substitute for persistence concepts

A repository method can make a query concise, but it does not remove transaction boundaries, entity state, or provider behavior from the application. For example, inside a transaction, a change to a managed entity is normally detected and synchronized during flush. Calling `save` again is not required for that change.

The service below loads an entity through the repository and changes it inside a transaction. The transaction lets the persistence provider track the managed entity and synchronize the change.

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
    public void reprice(long productId, int newPriceCents) {
        Product product = products.findById(productId)
                .orElseThrow(() ->
                        new IllegalArgumentException("Unknown product id: " + productId));
        product.reprice(newPriceCents);
    }
}
```

`@Transactional(readOnly = true)` marks a read-oriented operation, but should not be treated as a general guarantee that writes are impossible. Transaction boundaries and provider behavior still matter.

## Putting It All Together

In a Spring Boot application, the JPA starter provides Spring Data JPA and a JPA provider. Boot configures persistence infrastructure from the application’s dependencies and settings, and Spring Data creates implementations for discovered repository interfaces.

For example, this YAML configures a PostgreSQL connection and asks Hibernate to validate the schema. The PostgreSQL driver must also be present as a project dependency. `validate` checks the mapped schema rather than creating or updating it; choose schema management to suit the environment.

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

At runtime, a service calls a repository proxy. Spring’s transaction infrastructure establishes the transaction, and the repository uses the persistence API. Hibernate then performs the provider work, including query execution.

```mermaid
sequenceDiagram
    participant Service as Service
    participant Repo as Repository proxy
    participant Jpa as Jakarta Persistence
    participant Hibernate as Hibernate provider
    participant Db as Database
    Service->>Repo: findById
    Repo->>Jpa: execute persistence operation
    Jpa->>Hibernate: provider operation
    Hibernate->>Db: SQL
    Db-->>Hibernate: rows
    Hibernate-->>Repo: mapped entities
    Repo-->>Service: result
```

The sequence shows the usual division of work for a repository call; the exact internal call path is an implementation detail.

For routine reads and writes, start with a Spring Data repository. Use `EntityManager` when a JPA operation or query does not fit clearly in a repository interface. Use Hibernate’s native APIs when a specific provider feature justifies the dependency.

When debugging, identify which layer owns the behavior before changing code. A method-name parsing problem points toward Spring Data JPA; provider-specific mapping or SQL behavior points toward Hibernate; questions about standard entity operations point toward Jakarta Persistence. The layers work together, but knowing their boundaries gives you a precise place to investigate.
