# The Spring Ecosystem Map

Open spring.io/projects and you will see more than twenty project cards. Spring Boot, Spring Data, Spring Security, Spring Cloud, Spring Batch, Spring Integration, Spring AI, Spring Modulith, Spring for GraphQL, Spring Session, and more.

A new developer often reads that list as a menu they must learn in full. It is closer to a hardware store. You need the basic tools on every job, and you walk to a specific aisle only when a job calls for it.

The trick is knowing the layout. Every project in the portfolio sits on the same core container, follows the same conventions, and is wired into a Boot app the same way: add a starter, set some properties, inject a bean.

This lesson draws that map. By the end you should be able to hear a requirement such as "we need scheduled CSV imports with restart on failure" and know which project to look at first.

## The core idea

**The Spring ecosystem is a set of focused projects layered on Spring Framework, with Spring Boot as the integration layer that configures them, so each project solves one problem and they all share one container and one programming model.**

Three layers matter.

**Layer 1: Spring Framework**
The container, DI, AOP, transactions, events, data access helpers, and the web stacks. Everything else depends on it.

**Layer 2: Spring Boot**
Auto-configuration, starters, embedded servers, externalized configuration, Actuator. Boot knows how to configure nearly every other project, which is why you rarely use them without it.

**Layer 3: Portfolio projects**
Domain-specific projects such as Security, Data, Cloud, Batch and AI. Each adds its own beans and annotations to the same `ApplicationContext`.

```mermaid
flowchart TB
    JDK["Java 25 (LTS) / Jakarta EE 11 APIs"]
    FW["Spring Framework 7<br/>core, beans, context, aop, tx, jdbc, web, webflux"]
    BOOT["Spring Boot 4<br/>auto-config, starters, Actuator"]
    JDK --> FW --> BOOT
    BOOT --> SEC["Spring Security"]
    BOOT --> DATA["Spring Data<br/>JPA, JDBC, MongoDB, Redis..."]
    BOOT --> CLOUD["Spring Cloud<br/>Gateway, Config, OpenFeign..."]
    BOOT --> BATCH["Spring Batch"]
    BOOT --> INT["Spring Integration"]
    BOOT --> AI["Spring AI"]
    BOOT --> MOD["Spring Modulith"]
    BOOT --> GQL["Spring for GraphQL"]
```

The JDK and Jakarta APIs sit at the bottom, Spring Framework builds the container on them, Boot configures it, and each portfolio project contributes beans to that one shared context.

## Inside Spring Framework itself

The framework is not one jar. It is a set of modules, and knowing them helps when you read stack traces or trim dependencies.

**spring-core and spring-beans**
Low-level utilities, type conversion, resource loading, and the `BeanFactory` that holds bean definitions.

**spring-context**
The `ApplicationContext`, annotation configuration, component scanning, events, `Environment` and profiles, scheduling, caching abstraction, and validation integration. Most apps touch this module first.

**spring-aop and spring-aspects**
The proxy-based AOP system behind `@Transactional`, `@Cacheable`, `@Async` and the resilience annotations, plus AspectJ integration.

**spring-tx, spring-jdbc, spring-orm**
Transaction management, `JdbcClient` and `JdbcTemplate`, and integration with JPA providers such as Hibernate ORM 7.

**spring-web, spring-webmvc, spring-webflux**
HTTP abstractions and clients (`RestClient`, `WebClient`, HTTP service interfaces), the servlet-based Spring MVC stack, and the reactive WebFlux stack.

**spring-messaging, spring-jms, spring-websocket**
Messaging abstractions, JMS support, and WebSocket/STOMP.

**spring-test**
The TestContext framework, `MockMvc`, `@MockitoBean`, and test-scoped context caching.

> **Note:** Spring Framework 7 also ships an `org.springframework.resilience` package with `@Retryable` and `@ConcurrencyLimit`, enabled by putting `@EnableResilientMethods` on a configuration class. `maxRetries` counts retries after the first call, so `maxRetries = 3` means up to four invocations. Simple retry no longer requires the separate Spring Retry project.

## Spring Boot as the glue

Boot's job is to turn "I want a web app with JPA and security" into a working, configured context. It does that with two mechanisms.

**Starters**
Dependency bundles such as `spring-boot-starter-webmvc` or `spring-boot-starter-data-jpa`. In Boot 4 the starters and auto-configuration are split into smaller, focused modules, so an app pulls in less code it does not use.

**Auto-configuration**
Conditional configuration classes that create beans only if certain classes are on the classpath, certain properties are set, and you have not defined the bean yourself. Your own `@Bean` always wins.

Here is a minimal Boot 4 web app's `pom.xml` dependency section:

```xml
<parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.1.0</version> <!-- use the latest 4.1.x -->
</parent>

<properties>
    <java.version>25</java.version>
</properties>

<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-actuator</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-webmvc-test</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

The parent POM imports a bill of materials (BOM) that pins compatible versions of the framework, Jackson 3, Hibernate, the embedded server, and every Spring project Boot supports. You do not write version numbers for those dependencies, and you should not override them without a reason.

## The portfolio, aisle by aisle

Grouped by the job each project does.

**Spring Security**
Authentication and authorization for servlet and reactive apps: form login, HTTP Basic, OAuth2 login, JWT resource servers, method security with `@PreAuthorize`. Configured through a `SecurityFilterChain` bean. Spring Authorization Server, for building your own OAuth2 provider, became part of Spring Security in 7.0; Boot 4 exposes it as `spring-boot-starter-security-oauth2-authorization-server`.

**Spring Data**
Repository abstractions over many stores: JPA, JDBC, MongoDB, Redis, Cassandra, Elasticsearch, Neo4j, R2DBC and more. You declare an interface, and Spring Data generates the implementation, including queries derived from method names. Released as a calendar-versioned train (2025.1, 2026.0 and so on) whose version Boot manages for you.

**Spring Cloud**
Patterns for distributed systems: Spring Cloud Gateway (API gateway), Config (central configuration), OpenFeign (declarative HTTP clients), Circuit Breaker (Resilience4j integration), Stream (messaging with Kafka or RabbitMQ binders), Kubernetes integration. Released as trains such as 2025.1 "Oakwood", each tied to a Boot generation.

**Spring Batch**
Chunk-oriented processing for large, restartable jobs: read, process, write, with job metadata stored so a failed run can resume where it stopped.

**Spring Integration**
Enterprise integration patterns (channels, routers, transformers, adapters) for connecting files, FTP, JMS, MQTT, mail and more.

**Spring for Apache Kafka, Spring AMQP, Spring Pulsar**
Templates and listener containers for message brokers: `KafkaTemplate` and `@KafkaListener`, `RabbitTemplate` and `@RabbitListener`.

**Spring for GraphQL and Spring gRPC**
GraphQL APIs on top of GraphQL Java with annotated controllers, and gRPC service support integrated with Boot.

**Spring Session**
Stores HTTP sessions in Redis or a JDBC database so a cluster of instances can share them.

**Spring Modulith**
Structure and verification for modular monoliths: it checks that application modules respect their boundaries, supports event-based communication between modules, and generates documentation.

**Spring AI**
Portable APIs for chat models, embeddings, vector stores, tool calling and retrieval-augmented generation, plus Model Context Protocol (MCP) client and server support. Version 1.0 went GA in 2025 and 1.1 followed later that year.

**Spring Shell, Spring Statemachine, Spring Vault, Spring LDAP, Spring REST Docs**
Smaller, specialized projects for CLI apps, state machines, HashiCorp Vault secrets, LDAP access, and test-driven API documentation.

> **Warning:** Some projects you will see in older material are in maintenance mode or have been folded elsewhere: Spring Cloud Netflix Hystrix and Ribbon were replaced by Resilience4j and Spring Cloud LoadBalancer years ago, and Spring Cloud Sleuth was replaced by Micrometer Tracing in Boot 3. Check a project's page on spring.io for its current status before adopting it.

## One container, many projects: a worked example

The best way to see the shared model is to combine projects. Below is a small app that uses Spring MVC (framework), Spring Data JDBC, Spring Security, and the framework's built-in retry. Dependencies: the webmvc, data-jdbc and security starters, plus a database driver.

```java
package com.example.catalog;

import org.springframework.data.annotation.Id;

public record Product(@Id Long id, String name, long priceCents) { }
```

```java
package com.example.catalog;

import org.springframework.data.repository.ListCrudRepository;

public interface ProductRepository extends ListCrudRepository<Product, Long> { }
```

Spring Data generates the implementation of `ProductRepository` at startup.

```java
package com.example.catalog;

import java.util.List;

import org.springframework.resilience.annotation.Retryable;
import org.springframework.stereotype.Service;
import org.springframework.dao.TransientDataAccessException;

@Service
public class CatalogService {

    private final ProductRepository products;

    public CatalogService(ProductRepository products) {
        this.products = products;
    }

    @Retryable(includes = TransientDataAccessException.class, maxRetries = 3)
    public List<Product> all() {
        return products.findAll();
    }
}
```

```java
package com.example.catalog;

import java.util.List;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/products")
public class ProductController {

    private final CatalogService catalog;

    public ProductController(CatalogService catalog) {
        this.catalog = catalog;
    }

    @GetMapping
    public List<Product> list() {
        return catalog.all();
    }
}
```

```java
package com.example.catalog;

import static org.springframework.security.config.Customizer.withDefaults;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.resilience.annotation.EnableResilientMethods;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@SpringBootApplication
@EnableResilientMethods
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }

    @Bean
    SecurityFilterChain security(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(auth -> auth
                .requestMatchers("/actuator/health").permitAll()
                .anyRequest().authenticated())
            .httpBasic(withDefaults());
        return http.build();
    }
}
```

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/catalog
    username: catalog
    password: ${DB_PASSWORD}
  security:
    user:
      name: admin
      password: ${ADMIN_PASSWORD}
```

Four projects, one style. Every class uses constructor injection, every feature is switched on by a starter or an annotation, and everything lives in the same `ApplicationContext`. A request without credentials gets rejected before it reaches the controller:

```text
$ curl -i localhost:8080/products
HTTP/1.1 401
WWW-Authenticate: Basic realm="Realm"

$ curl -u admin:$ADMIN_PASSWORD localhost:8080/products
[{"id":1,"name":"Keyboard","priceCents":4999}]
```

> **Tip:** When you meet an unfamiliar Spring project, look for three things: its starter, its main auto-configured bean (`KafkaTemplate`, `ChatClient`, `JobRepository`), and its properties prefix (`spring.kafka.*`, `spring.ai.*`, `spring.batch.*`). Those three get you from zero to a working prototype quickly.

## Choosing projects without over-building

The ecosystem makes it easy to add things, which also makes it easy to add too much.

**Start with Boot plus the framework**
A web app with a database needs a web starter, a data starter, and probably Security and Actuator. That covers most services.

**Add Spring Cloud when you actually have distributed problems**
A single service with one database does not need a config server, a gateway and service discovery. Add those when you have several services and the pain they solve is real.

**Prefer framework features over extra libraries when they suffice**
Framework 7's `@Retryable`, `RestClient`, HTTP service interfaces and API versioning cover cases that used to need Spring Retry, OpenFeign or custom code. Fewer dependencies means fewer upgrade surprises.

**Respect the release trains**
Boot, Data and Cloud versions are tested together. Use the Boot BOM and the matching Spring Cloud train rather than mixing versions by hand.

> **Interview:** "How would you choose between Spring Batch and Spring Integration?" Batch is for finite, large-volume jobs with restartability and job metadata, such as a nightly import. Integration is for continuous message flows between systems, such as watching a directory and routing files to a queue. They can be combined: an Integration flow can launch a Batch job.

## Reading a requirement onto the map

A few common requirements, and where to look first:

**"Users log in with Google and call our API with tokens."**
Spring Security's OAuth2 client for login and its resource server support for validating JWTs on the API side.

**"Each module of our monolith keeps stepping on the others."**
Spring Modulith, which verifies module boundaries in a test and gives you event publication between modules.

**"Answer support questions from our own documentation with an LLM."**
Spring AI with a vector store and an embedding model for retrieval-augmented generation, exposed through a `ChatClient`.

**"Stream order events to three downstream services."**
Spring for Apache Kafka for direct `KafkaTemplate` use, or Spring Cloud Stream if you want a broker-neutral binding model.

**"Call five partner REST APIs with typed clients."**
Spring Framework's HTTP service interfaces backed by `RestClient`; no extra project needed.

## Summary

The Spring ecosystem has three layers: Spring Framework provides the container and core abstractions, Spring Boot configures it through starters and auto-configuration, and portfolio projects such as Security, Data, Cloud, Batch, Integration, Modulith and AI each add beans for one specific job. Because they share one container and one programming model, combining them feels the same as using any one of them.

Use the map to pick the smallest set of projects that solves your actual problem, let the Boot BOM manage versions, and check each project's status before adopting it. From the next chapter on, we leave the map and go deep into the core: inversion of control and the container everything else stands on.
