# Setting Up Hibernate with Spring Boot

A small inventory service begins with a manually assembled `EntityManagerFactory`, a connection pool, and persistence settings split between Java and XML. A driver change means editing several places, and a missed entity declaration can prevent startup.

With Spring Boot, you add the JPA starter and a JDBC driver, then put connection settings in `application.yml`. Boot configures the persistence infrastructure, and entities are discovered beneath the application’s package by default.

That removes setup code, not setup decisions. You still choose a database, decide how schemas are managed, and check that the application can store and load data.

This lesson configures a disposable local H2 database, verifies persistence with a JPA slice test, and points out the choices to revisit before deployment.

**Setting up Hibernate with Spring Boot means letting Boot configure JPA infrastructure while you provide the database, entity model, and environment-appropriate settings.**

## The Starter and Its Role

For a typical application, `spring-boot-starter-data-jpa` brings in Spring Data JPA, the Jakarta Persistence API, Hibernate as the JPA provider, and the supporting persistence infrastructure. A JDBC driver is a separate dependency: the starter does not include a database server.

```mermaid
flowchart TD
    A["spring-boot-starter-data-jpa"] --> B["Spring Data JPA"]
    A --> C["Jakarta Persistence API"]
    A --> D["Hibernate provider"]
    A --> E["JDBC and connection pool support"]
    F["Database JDBC driver"] --> G["DataSource"]
    E --> G
    G --> H["EntityManagerFactory"]
    D --> H
```

The starter supplies persistence components; the JDBC driver lets the application connect to a particular database.

Spring Boot uses HikariCP as its connection pool when it is available, as it is with the standard JPA starter setup. The pool is not a database: you still need a driver and connection details.

The names describe distinct roles. JPA is the persistence API, Hibernate implements that API, and Spring Data JPA provides repository abstractions on top of it. You can use Hibernate without Spring Data repositories; the starter includes them for convenience.

## What Happens During Startup

Boot evaluates auto-configuration based on the dependencies and beans available to the application. With a JPA provider and a `DataSource`, it configures the persistence infrastructure and applies relevant `spring.jpa.*` settings.

```mermaid
sequenceDiagram
    participant App as Application startup
    participant Boot as Spring Boot configuration
    participant Pool as DataSource and connection pool
    participant Scan as Entity package scanning
    participant Provider as Hibernate and EntityManagerFactory
    App->>Boot: Start with JPA dependencies
    Boot->>Pool: Configure database connections
    Boot->>Scan: Find managed entity types
    Scan-->>Provider: Provide discovered mappings
    Pool-->>Provider: Provide database access
    Provider-->>App: Expose persistence infrastructure
```

This shows the main startup responsibilities; the internal configuration classes are implementation details and can change between Boot releases.

### Entity discovery and transactions

By default, Boot looks for entity classes beneath the package containing the class annotated with `@SpringBootApplication`. Put that class in a sensible root package so the convention includes your application components and entities. Entities in unrelated package trees are not found by that scan.

Spring integrates JPA transactions with its transaction management support. In a typical application with one data source, Boot configures a JPA transaction manager, allowing Spring-managed code to use `@Transactional`. You do not need to construct an `EntityManagerFactory` by hand for this basic setup.

Hibernate can usually determine the SQL dialect from the database connection, so avoid setting a dialect without a specific reason. Use Boot’s configuration properties for common JPA options; provider-specific options can go under `spring.jpa.properties`.

## A Local Setup You Can Run

This dependency fragment assumes the project already uses Spring Boot’s dependency management. H2 is convenient for the local example; use the driver for the database your application actually connects to.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-data-jpa</artifactId>
    </dependency>
    <dependency>
        <groupId>com.h2database</groupId>
        <artifactId>h2</artifactId>
        <scope>runtime</scope>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-data-jpa-test</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

Put local connection settings in `src/main/resources/application.yml`. Here, `create-drop` is explicitly for a disposable local database, not a production schema strategy.

```yaml
spring:
  datasource:
    url: jdbc:h2:mem:inventorydb
    username: sa
    password: ""
  jpa:
    hibernate:
      ddl-auto: create-drop
    open-in-view: false
    properties:
      hibernate:
        format_sql: true

logging:
  level:
    org.hibernate.SQL: DEBUG
    org.hibernate.orm.jdbc.bind: TRACE
```

SQL and bind-parameter logging can help while learning, but bind values may contain sensitive data. Do not enable these logs in production without assessing the exposure and access controls.

The application class establishes the default root package for component and entity scanning:

```java
package com.example.setup;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class InventoryApplication {

    public static void main(String[] args) {
        SpringApplication.run(InventoryApplication.class, args);
    }
}
```

Here is a small entity for verifying persistence. It has a protected no-argument constructor for JPA and uses `BigDecimal` rather than a floating-point type for a price.

```java
package com.example.setup;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.math.BigDecimal;

@Entity
@Table(name = "products")
public class Product {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(nullable = false, length = 150)
    private String name;

    @Column(nullable = false, precision = 10, scale = 2)
    private BigDecimal price;

    protected Product() {
    }

    public Product(String name, BigDecimal price) {
        this.name = name;
        this.price = price;
    }

    public Long getId() {
        return id;
    }

    public String getName() {
        return name;
    }

    public BigDecimal getPrice() {
        return price;
    }
}
```

A JPA slice test checks that the test context finds the entity and Hibernate can write and read it. `@DataJpaTest` runs the test in a transaction that is normally rolled back afterward.

```java
package com.example.setup;

import jakarta.persistence.EntityManager;
import java.math.BigDecimal;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

@DataJpaTest
class PersistenceBootstrapTest {

    private final EntityManager entityManager;

    @Autowired
    PersistenceBootstrapTest(EntityManager entityManager) {
        this.entityManager = entityManager;
    }

    @Test
    void persistsAndLoadsAProduct() {
        Product product = new Product(
                "Ergonomic Keyboard",
                new BigDecimal("129.99")
        );

        entityManager.persist(product);
        entityManager.flush();
        Long id = product.getId();

        entityManager.clear();
        Product loaded = entityManager.find(Product.class, id);

        assertNotNull(loaded);
        assertEquals("Ergonomic Keyboard", loaded.getName());
    }
}
```

The explicit `flush` sends pending changes to the database before the test clears the persistence context. The later `find` therefore checks a database read, rather than just returning the same managed instance.

If entities live outside the application’s root package, configure their scan packages explicitly. In Spring Boot 4, `@EntityScan` is in `org.springframework.boot.persistence.autoconfigure`.

```java
package com.example.setup;

import org.springframework.boot.persistence.autoconfigure.EntityScan;
import org.springframework.context.annotation.Configuration;

@Configuration
@EntityScan(basePackages = {"com.example.setup", "com.example.entities"})
public class ExternalEntityScanConfiguration {
}
```

This configuration assumes the external entity package is `com.example.entities`. Keep the application class in a parent package that scans this configuration, or import the configuration explicitly.

## Production Concerns and Pitfalls

### Schema changes need a plan

`spring.jpa.hibernate.ddl-auto` controls Hibernate’s schema-generation behavior. The available choices have different consequences:

- `create` creates the mapped schema at startup.
- `create-drop` creates it at startup and drops it when the application shuts down.
- `update` attempts to adjust the schema to match mappings; it is not a versioned migration process.
- `validate` checks mappings against the existing schema and fails on detected mismatches.
- `none` disables Hibernate’s automatic schema action.

The default depends on the environment and database configuration, so set the property explicitly when the behavior matters. For production, manage schema changes with a migration tool such as Flyway or Liquibase, and commonly use `validate` or `none` for Hibernate’s DDL setting.

```mermaid
flowchart TD
    A["Application starts"] --> B{"Which schema approach?"}
    B -->|"create or create-drop"| C["Hibernate creates schema objects"]
    B -->|"update"| D["Hibernate attempts schema adjustment"]
    B -->|"validate or none"| E["No automatic schema mutation"]
    E --> F["Migration tool manages production changes"]
    C --> G["Use for disposable environments"]
    D --> G
```

The important production choice is whether Hibernate may mutate the schema or a migration process manages deployed changes.

### Keep database access visible

For web applications, Spring Boot commonly enables Open Session in View by default. This keeps the persistence context available through request processing, which can allow lazy database access after service code has returned. It can hide where queries occur and make query counts harder to reason about.

Setting `spring.jpa.open-in-view: false` encourages you to load the data a service needs within its transaction boundary. Disabling Open Session in View does not automatically fix fetching choices: retrieve the required data within the service operation and return an appropriate result. Fetching strategy and query design belong to later lessons.

### Place the application class deliberately

If the application class sits in `com.example.demo.app` while entities live in `com.example.demo.domain`, the default scan root may not include them. Move the application class to a shared parent package, or use `@EntityScan` with the actual entity package. Otherwise, persistence can fail because a class is not a managed entity.

## What Setting Up Hibernate with Spring Boot Is NOT

### A schema migration system

Hibernate mappings describe how objects relate to tables; they are not a reliable history of every database change. They do not replace versioned scripts for data transformations, renames, or controlled rollout plans. Use a migration tool to evolve deployed schemas.

### A guarantee that the connection pool fits your workload

The pool’s defaults are not a capacity plan. Connection limits should reflect database capacity and application concurrency. Monitor pool usage and wait time before changing settings; a larger pool does not automatically improve throughput.

### Automatic query tuning

Boot can initialize Hibernate without deciding whether your mappings and queries are efficient. It will not prevent unnecessary queries or choose the right data for every operation. Measure the SQL your application executes and make fetching decisions based on the work it performs.

## Putting It All Together

Start with `spring-boot-starter-data-jpa`, add the JDBC driver, and place the application class above your entities in the package hierarchy. Configure the connection in `application.yml`, then use a focused `@DataJpaTest` to check that persistence starts and behaves as expected.

For deployment, separate local conveniences from production policy: use migrations for schema changes, set the DDL behavior deliberately, review connection-pool needs, and keep SQL logging appropriate to the data it may expose. Spring Boot handles much of the wiring; you remain responsible for the database and application decisions around it.
