# The Spring Ecosystem Map

A team starts a small catalog service. It needs an HTTP endpoint, a place to keep product data, and a way to control who can call the endpoint.

At first, the team sees a long list of Spring projects and assumes it must choose several before it can write anything. It adds tools for distributed systems and messaging before the service has either problem.

The service works, but the team now has more configuration and dependencies to maintain than its requirements justify. It is hard to tell which parts are essential and which were added just because they appeared on a project page.

A better start is to identify the job each project does, then add only the pieces the application needs. Spring Boot makes the chosen pieces easier to configure, but it does not make every other Spring project mandatory.

**The Spring ecosystem is a collection of focused projects built around Spring Framework, with Spring Boot providing convenient integration and configuration for applications that choose to use them.**

## The problem the ecosystem map solves

Spring is not one library with one feature. The name covers Spring Framework and a wider portfolio of projects. Each project addresses a particular kind of application work: web requests, persistence, authentication, batch jobs, messaging, or another focused need.

The map matters because project names can sound interchangeable when you are new to them. Spring Framework provides core application facilities such as dependency injection and web support. Spring Data offers consistent ways to work with supported data stores. Spring Security handles authentication and authorization. Spring Cloud provides tools for common distributed-system concerns. They can work together, but they do not all solve the same problem.

Spring Boot is a practical starting point for many applications. It offers dependency starters and auto-configuration, which can reduce the setup needed to use Framework and other Spring projects. You can use Spring Framework without Boot, and you can choose not to use a portfolio project at all.

A useful first question is therefore not “Which Spring projects should I learn?” but “What does this application need to do?” That question narrows the map to a few likely choices. A basic web service might begin with Boot and Spring MVC; a service that persists relational data might add Spring Data JPA; an API that needs access control might add Spring Security.

## The map: Framework, Boot, and focused projects

Think of the ecosystem as related layers, not as a mandatory stack. Spring Framework provides the core programming model and application infrastructure. Spring Boot builds on it with conventions, auto-configuration, and starters. Portfolio projects provide capabilities for specific application needs, and Boot can help configure many of them.

```mermaid
flowchart TB
    J["Java and Jakarta APIs"] --> F["Spring Framework"]
    F --> B["Spring Boot"]
    B --> S["Spring Security"]
    B --> D["Spring Data"]
    B --> C["Spring Cloud"]
    B --> BA["Spring Batch"]
    B --> I["Spring Integration"]
    B --> AI["Spring AI"]
```

The diagram shows a common direction of dependency and integration, not a requirement that every application include every project.

Within Spring Framework itself, the modules divide responsibilities. `spring-core` and `spring-beans` provide foundational utilities and bean infrastructure. `spring-context` builds on those facilities with the `ApplicationContext`, events, environment support, and annotation-based configuration. `spring-aop` supports proxy-based aspect-oriented behavior, while `spring-tx` provides transaction abstractions.

For data access, `spring-jdbc` includes JDBC support such as `JdbcTemplate` and `JdbcClient`, and `spring-orm` integrates with object-relational mapping technologies. The web modules include shared web abstractions, Spring MVC for servlet-based applications, and Spring WebFlux for reactive applications. Framework modules are not themselves the same thing as portfolio projects such as Spring Data or Spring Security.

Boot makes common combinations easier to assemble. A starter is a dependency bundle; it does not mean the feature is magically present without its underlying libraries. Auto-configuration uses the classpath, configuration, and existing beans to decide which setup is appropriate. It can back off when you provide your own bean for a supported extension point.

For example, a Boot application using Spring MVC commonly uses `spring-boot-starter-webmvc`. For Spring Data JPA it can use `spring-boot-starter-data-jpa`, and for security it can add `spring-boot-starter-security`. Boot’s dependency management helps select compatible dependency versions; avoid overriding managed versions casually.

The project names also describe different levels of abstraction. Spring Data JPA provides repository support using JPA; Hibernate ORM can be the JPA provider underneath it. Spring Cloud is a portfolio for distributed-system concerns, not a prerequisite for every service. Spring Batch supports finite, restartable processing jobs; Spring Integration provides components for connecting systems through messaging and other integration patterns.

## How projects meet in an application

Consider a small service that returns a catalog over HTTP. Spring MVC maps a request to a controller. The controller delegates to an application service. Spring Security can apply request rules in its filter chain before a request reaches the controller. Boot starts and configures the application, while the chosen dependencies contribute their own infrastructure.

Here is a minimal Maven setup for that example using Spring Boot 4.2.0. The test starter is included to show the corresponding MVC test dependency; this example does not include a test class.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
         https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>catalog</artifactId>
    <version>0.0.1-SNAPSHOT</version>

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
            <artifactId>spring-boot-starter-security</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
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

The product type is an ordinary Java record. Spring MVC’s message conversion can serialize a returned list as JSON.

```java
package com.example.ecosystem;

public record Product(String name, long priceCents) {
}
```

The service contains the example data. In a real application, this is a natural place to coordinate a repository or other collaborators.

```java
package com.example.ecosystem;

import java.util.List;

import org.springframework.stereotype.Service;

@Service
public class CatalogService {

    public List<Product> all() {
        return List.of(
                new Product("Keyboard", 4999),
                new Product("Mouse", 2499));
    }
}
```

The controller handles the HTTP endpoint and delegates the work rather than embedding catalog logic in the request handler.

```java
package com.example.ecosystem;

import java.util.List;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/products")
public class ProductController {

    private final CatalogService catalogService;

    public ProductController(CatalogService catalogService) {
        this.catalogService = catalogService;
    }

    @GetMapping
    public List<Product> list() {
        return catalogService.all();
    }
}
```

The application entry point enables Boot’s application configuration and defines a security policy. This example requires authentication for every request and uses HTTP Basic; a production application needs an intentional identity and credential setup, not a development default.

```java
package com.example.ecosystem;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.web.SecurityFilterChain;

@SpringBootApplication
public class CatalogApplication {

    public static void main(String[] args) {
        SpringApplication.run(CatalogApplication.class, args);
    }

    @Bean
    SecurityFilterChain securityFilterChain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(authorize -> authorize
                .anyRequest().authenticated())
            .httpBasic(Customizer.withDefaults());
        return http.build();
    }
}
```

This application illustrates the relationship without making every concern part of one project. Spring Framework supplies the web and bean infrastructure; Boot provides the application setup; Security contributes the filter chain and authorization behavior. A later requirement to store products could justify adding Spring Data JPA and a database driver, but the service does not need them just to demonstrate the map.

```mermaid
sequenceDiagram
    participant Client as "HTTP client"
    participant Security as "Security filter chain"
    participant MVC as "Spring MVC"
    participant Controller as "Product controller"
    participant Service as "Catalog service"
    Client->>Security: GET /products
    Security->>MVC: Continue if authenticated
    MVC->>Controller: Dispatch request
    Controller->>Service: all()
    Service-->>Controller: Product list
    Controller-->>Client: JSON response
```

The request passes through security before MVC dispatches it, after which the controller calls the service and returns its result.

To connect this example to other common requirements, start with the capability rather than a project name. For relational persistence, consider Spring Data JPA; for a finite job that must restart after failure, consider Spring Batch. For a continuous flow that routes messages between systems, consider Spring Integration or a broker-specific Spring project. For login, authorization rules, or token validation, look at Spring Security.

Framework 7.1 also has focused features that may remove the need for an extra library in some cases. For example, `RestClient` is the preferred synchronous HTTP client over `RestTemplate`, and Framework provides resilience annotations such as `@Retryable` with `@EnableResilientMethods`. Those features still need to fit the use case and be configured deliberately; their presence does not mean a separate project is always unnecessary.

## What the Spring Ecosystem Is NOT

### A checklist of projects to install

A project list is a catalog, not a setup recipe. A small application does not need Spring Cloud merely because it might eventually have multiple services. Begin with the smallest dependency set that meets the current requirements, then add a project when it solves a real problem.

### One product with interchangeable modules

Spring MVC, Spring Data, Spring Security, and Spring Batch have distinct responsibilities. They may use common Framework infrastructure and integrate in a Boot application, but choosing one does not automatically provide the features of the others. Check what a project actually owns before selecting it.

### A promise that Boot configures every detail

Boot auto-configuration provides useful defaults, not a substitute for understanding application behavior. Security rules, database settings, failure handling, and deployment choices still need review. A starter can bring dependencies into the application, but it cannot decide the right policy for your users or data.

## Putting It All Together

When a requirement arrives, translate it into a capability and choose a project that addresses that capability. A web endpoint points toward Spring MVC; persistence points toward an appropriate Spring Data module or another data-access approach; authorization points toward Spring Security. Add Spring Cloud when the application has distributed-system needs that its projects address, rather than treating it as a standard layer for every service.

For each candidate, check the project’s documentation, its Boot integration, and the dependencies it requires. Use Boot’s dependency management where applicable, and verify compatibility when combining release trains or overriding versions. Keep the distinction clear: Framework provides core infrastructure, Boot simplifies application setup, and other Spring projects supply focused capabilities.

```mermaid
flowchart TD
    R["State the application requirement"] --> Q["Identify the capability needed"]
    Q --> W["Choose the smallest fitting project"]
    W --> B["Check Boot integration and versions"]
    B --> T["Add it and verify the behavior"]
    T --> N["Add another project only for a new need"]
```

This decision path keeps the project choice tied to application requirements and makes each added dependency easier to justify.

The useful outcome is not memorizing every project name. It is being able to place a requirement on the map, recognize which project is likely relevant, and understand how it can fit into a Boot application. The next step in learning Spring is to examine the core container that makes dependency injection and application wiring possible.
