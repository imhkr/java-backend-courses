# What is Spring?

Priya joins a team that sells office supplies. Her first task is to change how an order total is calculated. She opens the existing Java class and finds code that connects to a database, reads prices, translates database errors, and writes an HTTP response. The calculation she needs to change is one line: unit price times quantity.

Priya first separates the calculation from the code around it. The new pricing class asks for a price book in its constructor. It does not know where prices come from or whether its caller is a web endpoint, a batch job, or a test.

Someone still has to create the price book, pass it to the pricing class, and connect the pricing class to the web endpoint. Priya could write those instructions in `main`. In the team's Spring application, she tells Spring which objects to manage, and Spring builds and connects them.

Now an HTTP request and a plain Java test can use the same pricing class. The test supplies a price book directly; the running application gets one from Spring. For a short script with one input file and no shared infrastructure, Priya would still start with `main` and ordinary Java.

**Spring Framework is a Java framework that creates and connects application objects, manages their lifetime, and supplies reusable infrastructure so you can focus on business rules.**

## The Plumbing Spring Takes Over

Business logic is a decision specific to your application: for example, three pens at $1.20 each cost $3.60. Plumbing is work many applications need: reading an HTTP request, opening and closing a database connection, or turning a Java value into JSON. Spring does not remove that work. It gives you implementations of it and a way to connect them to your code.

A library is code you call when you need it: your pricing method calls `BigDecimal.multiply`. A framework controls part of the program's flow and calls your code at a defined point: Spring's web framework calls your endpoint when a matching request arrives. This reversal is called *inversion of control*. You still call libraries and write ordinary Java inside the methods the framework calls.

A *dependency* is an object a class needs to do its job. *Dependency injection* means supplying that object from outside the class. Passing a price book to a constructor is dependency injection even if Spring is not involved. Spring automates that work through a *container*: the part of the framework that creates or obtains designated objects, connects them, and manages them. An object it manages is called a *bean*.

```mermaid
flowchart LR
  A["Application configuration"] --> B["Spring container"]
  B --> C["PriceBook bean"]
  B --> D["PriceService bean"]
  C -->|"supplied to constructor"| D
  D -->|"calculates"| E["Order total"]
```

1. `Application configuration` tells the `Spring container` which objects it should manage.
2. The `Spring container` obtains the `PriceBook bean`, which supplies unit prices.
3. The `Spring container` also creates the `PriceService bean`, whose job is to calculate totals.
4. The `PriceBook bean` is supplied to the constructor of the `PriceService bean`. The service does not choose or construct its own price book.
5. The `PriceService bean` calculates the `Order total`. Spring decides how to connect the objects, not how much a pen costs.

### Framework Modules and Related Projects

A *module* is a separately packaged part of Spring Framework. The modules divide up the plumbing so an application can use database support without also running a web server.

| Framework module | What it provides |
| --- | --- |
| `spring-core` | Shared utilities used by other modules. It is not the container. |
| `spring-beans` | `BeanFactory`, the interface for obtaining beans, and the machinery for creating and wiring them. |
| `spring-context` | `ApplicationContext`, the application-facing container interface, which adds services such as events and resource loading. |
| `spring-aop` | Aspect-oriented programming: adding behavior, such as transaction handling, around selected method calls through a proxy. A proxy is an object that stands in front of the target object. |
| `spring-jdbc` | Support for JDBC, Java's SQL database API, including resource cleanup and translation of database exceptions. |
| `spring-orm` | Integration for object-relational mapping, which maps Java objects to database records. It connects Spring to persistence APIs such as Jakarta Persistence and providers such as Hibernate. |
| `spring-web` and `spring-webmvc` | Shared web support and the servlet-based MVC framework, which routes HTTP requests to controllers and writes their responses. |

The module boundaries are real. `spring-jdbc` uses `spring-beans`, `spring-core`, and `spring-tx`, the transaction module. Neither `spring-jdbc` nor `spring-tx` requires `spring-context`. You can create a `JdbcTemplate` yourself and use it from `main`. The servlet MVC module, `spring-webmvc`, does depend on `spring-context` and `spring-web`.

Related Spring projects build on those modules. **Spring Boot** supplies starters, which are curated dependency bundles, and auto-configuration, which registers common infrastructure when the dependencies and settings call for it. **Spring Data** can supply implementations for repository interfaces that load and save application data. **Spring Security** can run authentication and access checks in a filter chain before a servlet controller is called. **Spring Cloud** adds tools for distributed systems, such as service discovery and external configuration. **Spring Batch** organizes repeated data processing into jobs and steps. They solve different problems; none is a synonym for Spring Framework.

**Key points**
- Spring supplies reusable plumbing; your code makes business decisions.
- Inversion of control is about who calls whom; dependency injection is about who supplies collaborators.
- Spring Framework supplies the container and modules; Boot and the other Spring projects build on them.

## Build the Price Endpoint

Start with the pricing class making its own choice. This is a valid small program, but `ManualPriceService` cannot accept a different book from a caller or a test. Moving the `new` to the caller would fix that even without a framework.

```java
package com.example.intro;

import java.math.BigDecimal;
import java.util.Map;

class ManualPriceBook {

    private final Map<String, BigDecimal> prices = Map.of(
            "notebook", new BigDecimal("3.50"),
            "pen", new BigDecimal("1.20"));

    BigDecimal priceOf(String sku) {
        return prices.getOrDefault(sku, BigDecimal.ZERO);
    }
}

class ManualPriceService {

    private final ManualPriceBook book = new ManualPriceBook(); // The service chooses its own book.

    BigDecimal total(String sku, int quantity) {
        return book.priceOf(sku).multiply(BigDecimal.valueOf(quantity));
    }
}

public class ManualWiringDemo {

    public static void main(String[] args) {
        var service = new ManualPriceService();
        System.out.println(service.total("pen", 3));
    }
}
```

The program prints `3.60`. The Spring version keeps that calculation and makes the object creation explicit in configuration. Use this `pom.xml` at the project root. The JDBC and test dependencies also support the rollback test later; the price endpoint itself needs only the MVC starter. H2 is the small embedded SQL database used in the test.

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
    <artifactId>shop</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
        <maven.compiler.parameters>true</maven.compiler.parameters>
        <start-class>com.example.intro.ShopApplication</start-class>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-jdbc</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>com.h2database</groupId>
            <artifactId>h2</artifactId>
            <scope>test</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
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

Put each public application class in its own matching `.java` file under `src/main/java/com/example/intro`. `@SpringBootApplication` marks the application configuration, enables Boot auto-configuration, and enables *component scanning*: a search for classes marked for registration. The search starts at `com.example.intro` and includes its subpackages. It does not search every package in your project.

```java
package com.example.intro;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class ShopApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShopApplication.class, args);
    }
}
```

### Register a Class You Do Not Control

Treat `PriceBook` as a stand-in for a vendor class. It has no Spring annotation. You might also have written it yourself and chosen to keep it independent of Spring.

```java
package com.example.intro;

import java.math.BigDecimal;
import java.util.Map;

public class PriceBook {

    private final Map<String, BigDecimal> prices;

    public PriceBook(Map<String, BigDecimal> prices) {
        this.prices = Map.copyOf(prices);
    }

    public BigDecimal priceOf(String sku) {
        return prices.getOrDefault(sku, BigDecimal.ZERO);
    }
}
```

Put `@Bean` on a method you own, not on the vendor class. `@Configuration` marks a class that supplies bean declarations. Because `PriceConfiguration` sits in the scanned package, Spring finds it and registers the `priceBook` factory method. Spring manages the object the method returns.

```java
package com.example.intro;

import java.math.BigDecimal;
import java.util.Map;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class PriceConfiguration {

    @Bean
    public PriceBook priceBook() {
        return new PriceBook(Map.of( // The configuration owns this construction choice.
                "notebook", new BigDecimal("3.50"),
                "pen", new BigDecimal("1.20")));
    }
}
```

Choose explicit registration when you cannot annotate a type, when its construction has settings worth seeing in one place, or when you intentionally need more than one configured instance of the same class. Choose scanning for application classes with straightforward dependencies, such as services and controllers. If the configuration class is outside the scan root, import it explicitly with `@Import(PriceConfiguration.class)` on your application configuration rather than widening the scan just to find it.

`@Service` marks `PriceService` for scanning. Its one constructor tells Spring which dependency to supply; it does not need an `@Autowired` annotation. It also tells a reader how to build the class in a test: `new PriceService(new PriceBook(prices))`.

```java
package com.example.intro;

import java.math.BigDecimal;

import org.springframework.stereotype.Service;

@Service
public class PriceService {

    private final PriceBook book;

    public PriceService(PriceBook book) {
        this.book = book;
    }

    public BigDecimal total(String sku, int quantity) {
        return book.priceOf(sku).multiply(BigDecimal.valueOf(quantity));
    }
}
```

A *controller* is an object with methods that handle web requests. Here `@RestController` marks it for scanning and tells Spring MVC to write the method's return value to the response body. `@GetMapping` selects the HTTP method and path. `@RequestParam` names a value to read from the query string.

```java
package com.example.intro;

import java.math.BigDecimal;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class PriceController {

    private final PriceService priceService;

    public PriceController(PriceService priceService) {
        this.priceService = priceService;
    }

    @GetMapping("/total")
    public BigDecimal total(
            @RequestParam("sku") String sku, @RequestParam("quantity") int quantity) {
        return priceService.total(sku, quantity);
    }
}
```

The route works even without compiler-recorded Java parameter names because the HTTP names are explicit. If you omit those annotation values and rely on names such as `quantity` in the Java signature, the application classes must be compiled with `-parameters`, which the Maven setting above enables.

```mermaid
flowchart LR
  A["Scan com.example.intro"] --> B["PriceConfiguration"]
  A --> C["PriceService"]
  A --> D["PriceController"]
  B -->|"priceBook factory method"| E["PriceBook"]
  E -->|"constructor argument"| C
  C -->|"constructor argument"| D
```

1. `Scan com.example.intro` finds `PriceConfiguration` as a source of bean declarations.
2. The same scan finds `PriceService` because of `@Service`.
3. It finds `PriceController` because of `@RestController`.
4. The `priceBook` factory method in `PriceConfiguration` supplies the `PriceBook`. The scan does not register `PriceBook` itself.
5. `PriceBook` is passed to the `PriceService` constructor.
6. `PriceService` is passed to the `PriceController` constructor. Scan order does not decide which dependency is created first.

Put this configuration in `src/main/resources/application.yml`:

```yaml
spring:
  application:
    name: shop
server:
  port: 8080
```

Run these commands from the project root with Java 25 and Maven 3.9 or later. Run `curl` from another terminal after the application starts.

```bash
mvn spring-boot:run
curl -fsS 'http://localhost:8080/total?sku=pen&quantity=3'
```

The response body is the JSON number `3.60`.

**Key points**
- A constructor declares dependencies without choosing how they are created.
- Scan application components; use `@Bean` to register objects whose construction you want to control.
- A class on the classpath is not automatically a bean.
- Explicit `@RequestParam` names make the HTTP contract independent of Java parameter names.

## Under the Hood

Two mechanisms explain the example: Spring registers instructions for building objects, then follows those instructions to create and connect the objects. The servlet server starts listening after the normal eager initialization pass. Keep these phases separate when diagnosing a failure: not finding instructions for a price book is different from finding the instructions and failing to run them.

```mermaid
sequenceDiagram
  participant M as main
  participant B as SpringApplication
  participant C as AppContext
  participant F as BeanFactory
  participant T as Tomcat
  M->>B: run ShopApplication
  B->>C: create servlet context
  B->>C: refresh
  C->>F: register bean definitions
  C->>T: create server without listening
  C->>F: preInstantiateSingletons
  F-->>C: eager beans ready
  participant L as WebServerStartStopLifecycle
  C->>L: start via lifecycle processor during finishRefresh()
  L->>T: start web server and restore connectors
  C-->>B: refresh complete
  B-->>M: return context
```

1. `main` calls `SpringApplication.run` with `ShopApplication` as the starting configuration.
2. `SpringApplication` prepares the environment, including settings from `application.yml`, and creates the servlet `AppContext`. Its `BeanFactory` already exists when the context constructor returns.
3. `SpringApplication` calls `refresh` on `AppContext`. Refresh is the operation that prepares the context for use.
4. During refresh, `AppContext` runs configuration processing, which registers bean definitions with `BeanFactory`. A definition is a recipe, not the finished object.
5. `AppContext` creates the embedded `Tomcat` server during `onRefresh()`. Boot removes the connectors that would listen for incoming connections at this stage.
6. `AppContext` asks `BeanFactory` to `preInstantiateSingletons`. A singleton is one shared instance for a bean definition in this container. Eager singletons are created at startup rather than waiting for a caller.
7. `BeanFactory` finishes creating the eager beans. It resolves constructor dependencies before invoking the constructors that need them.
8. During `finishRefresh()`, `AppContext` starts the server lifecycle. `WebServerStartStopLifecycle` starts the web server, and `Tomcat` begins accepting connections.
9. `AppContext` returns from refresh to `SpringApplication`. The listening port is not proof that every task outside refresh, such as an application runner, has finished.
10. `SpringApplication` returns the context to `main` after startup work completes. Tomcat can already be handling requests on its worker threads.

### From Declaration to Shared Object

The servlet application context inherits from `GenericApplicationContext`, which creates its `DefaultListableBeanFactory` in the constructor. That factory keeps a map of bean definitions keyed by name. During configuration processing, `ConfigurationClassPostProcessor` coordinates two paths you used in the example: `ClassPathBeanDefinitionScanner` registers scanned components such as `PriceService`, and `ConfigurationClassBeanDefinitionReader` registers declarations such as the `priceBook` method. Registering that method does not call it.

When the factory creates `PriceService`, `AbstractAutowireCapableBeanFactory` performs the creation work. For the service's constructor, Spring resolves the `PriceBook` argument by type. If the book does not exist yet, the factory creates it by invoking the registered `priceBook` method. It can then call the service constructor. The same dependency rule applies when the factory creates `PriceController`: its service must be available first. There is no requirement that the factory begin with the controller or visit bean names in a particular order.

Spring stores the finished singleton objects by bean name in its singleton registry. The definition for `priceService` says how to create it; the cached singleton is the object future lookups return. In this example startup runs on the thread that called `run`. Later, request threads use the already-connected controller and service. Safe storage and lookup of a shared object do not make the fields of that object safe to mutate from multiple threads.

### See It Yourself

Start the application with bean factory debug logging:

```bash
mvn spring-boot:run \
  -Dspring-boot.run.arguments=--logging.level.org.springframework.beans.factory.support.DefaultListableBeanFactory=DEBUG
```

Look for the singleton-creation messages for `priceBook`, `priceService`, and `priceController` before Tomcat reports that it has started. For a closer look, set a breakpoint in `AbstractAutowireCapableBeanFactory#doCreateBean` with the condition `"priceService".equals(beanName)`. Step through constructor argument resolution and compare the startup thread with the thread you see at a breakpoint in `PriceController.total` during `curl`.

**Key points**
- Bean definitions describe construction; singleton instances are the results.
- Scanning and `@Bean` methods register definitions through different paths in the same container.
- Constructor dependencies determine what must exist before an object can be created.
- In this eager application, the factory builds the price beans before Tomcat begins listening.

## Production Concerns and Pitfalls

Start with the failing dependency when the application cannot start. If `PriceService` cannot get a `PriceBook`, ask how the book was supposed to be registered. For a scanned component, check its package and annotation. For a `@Bean` method, check that the configuration declaring it was loaded. If Spring finds two eligible books and cannot choose between them, that is a different failure: registration worked, but dependency resolution is ambiguous.

### Share the Service, Not the User's Cart

A singleton need not be stateless. `PriceBook` safely shares an immutable price map. A singleton can also hold shared mutable state if that state really is intended to be shared and is synchronized correctly. A shopping cart fails the first test: it belongs to a particular user.

```java
package com.example.intro;

import java.util.ArrayList;
import java.util.List;

class SharedCartService {

    private final List<String> items = new ArrayList<>(); // Wrong: one cart for all callers.

    List<String> add(String sku) {
        items.add(sku);
        return items;
    }
}

class StatelessCartService {

    List<String> add(List<String> current, String sku) {
        var next = new ArrayList<>(current); // Extend only the cart passed by this caller.
        next.add(sku);
        return List.copyOf(next);
    }
}
```

With the first implementation as a singleton, one user's pen can appear in another user's cart even if the requests never overlap. Under concurrent writes, `ArrayList` adds a thread-safety problem. A thread-safe list would address the second problem, not the first. In the second implementation, the caller supplies the cart for the right user. If that cart is persisted, the code that saves it must still handle concurrent updates to the *same* cart.

### A Checked Exception Does Not Mean Rollback

A database *transaction* groups work so it can be committed together or rolled back, which discards its uncommitted changes. The read-only pricing example does not need a transaction annotation. Now suppose the shop records an order attempt, then a checked `IOException` escapes the method. A checked exception is one Java requires the caller to catch or declare. It is not a signal Spring's default transaction rule treats as rollback.

By default, `@Transactional` rolls back for `RuntimeException` and `Error`, not checked exceptions. It is a policy choice, not a JDBC limitation: a checked exception can report an anticipated outcome that the application wants to keep, whereas an unchecked failure is treated as a reason to abandon the work by default. Spring cannot tell whether an `IOException` means “keep the audit row” or “discard this incomplete order.” If the operation requires a rollback, declare that policy with `rollbackFor = IOException.class`. An application can instead opt into rollback for all exceptions through `@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)`.

```mermaid
flowchart TD
  A["Call the transaction proxy"] --> B["Start transaction and call writer"]
  B --> C["Insert order attempt"]
  C --> D["IOException leaves writer"]
  D --> E{"Rollback rule matches IOException?"}
  E -->|"no, default rule"| F["Commit and rethrow"]
  E -->|"yes, explicit rule"| G["Roll back and rethrow"]
```

1. The caller enters `Call the transaction proxy` by invoking the Spring-managed writer from outside it.
2. At `Start transaction and call writer`, transaction infrastructure begins a transaction for the call, then invokes the target method.
3. `Insert order attempt` writes a row within that transaction.
4. At `IOException leaves writer`, the exception reaches the proxy. The method did not return normally.
5. `Rollback rule matches IOException?` is decided from the transaction settings, not from whether an exception's name sounds serious.
6. For `no, default rule`, `Commit and rethrow` keeps the row and propagates the exception to the caller, assuming the transaction is otherwise able to commit.
7. For `yes, explicit rule`, `Roll back and rethrow` discards the row and propagates the same exception. The caller seeing an exception does not tell you which branch ran.

### Test the Row, Not Just the Exception

Put this file in `src/test/java/com/example/intro/RollbackPolicyTest.java`. It starts a small Spring context with an embedded database, a JDBC transaction manager, and a managed writer. Both tests go through the injected writer, not a manually constructed target. Neither test method is transactional, so the count query runs after the service transaction completes and can distinguish a committed row from a rolled-back one.

```java
package com.example.intro;

import java.io.IOException;

import javax.sql.DataSource;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.embedded.EmbeddedDatabase;
import org.springframework.jdbc.datasource.embedded.EmbeddedDatabaseBuilder;
import org.springframework.jdbc.datasource.embedded.EmbeddedDatabaseType;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.EnableTransactionManagement;
import org.springframework.transaction.annotation.Transactional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

@SpringJUnitConfig(RollbackPolicyTest.Config.class)
class RollbackPolicyTest {

    private final JdbcTemplate jdbc;
    private final OrderWriter writer;

    @Autowired
    RollbackPolicyTest(JdbcTemplate jdbc, OrderWriter writer) {
        this.jdbc = jdbc;
        this.writer = writer;
    }

    @BeforeEach
    void resetTable() {
        jdbc.execute("""
                create table if not exists order_attempt (
                    id integer primary key
                )
                """);
        jdbc.update("delete from order_attempt");
    }

    @Test
    void defaultRuleCommitsOnCheckedException() {
        assertThrows(IOException.class, writer::writeWithDefaultRule);
        assertEquals(Integer.valueOf(1), countAttempts());
    }

    @Test
    void explicitRuleRollsBackOnCheckedException() {
        assertThrows(IOException.class, writer::writeWithRollbackRule);
        assertEquals(Integer.valueOf(0), countAttempts());
    }

    private Integer countAttempts() {
        return jdbc.queryForObject("select count(*) from order_attempt", Integer.class);
    }

    @Configuration
    @EnableTransactionManagement
    static class Config {

        @Bean(destroyMethod = "shutdown")
        EmbeddedDatabase dataSource() {
            return new EmbeddedDatabaseBuilder()
                    .generateUniqueName(true)
                    .setType(EmbeddedDatabaseType.H2)
                    .build();
        }

        @Bean
        JdbcTemplate jdbcTemplate(DataSource dataSource) {
            return new JdbcTemplate(dataSource);
        }

        @Bean
        PlatformTransactionManager transactionManager(DataSource dataSource) {
            return new DataSourceTransactionManager(dataSource);
        }

        @Bean
        OrderWriter orderWriter(JdbcTemplate jdbc) {
            return new OrderWriter(jdbc);
        }
    }

    static class OrderWriter {

        private final JdbcTemplate jdbc;

        OrderWriter(JdbcTemplate jdbc) {
            this.jdbc = jdbc;
        }

        @Transactional // Wrong if an IOException must undo the insert.
        public void writeWithDefaultRule() throws IOException {
            insertThenFail();
        }

        @Transactional(rollbackFor = IOException.class) // Roll back on this checked failure.
        public void writeWithRollbackRule() throws IOException {
            insertThenFail();
        }

        private void insertThenFail() throws IOException {
            jdbc.update("insert into order_attempt (id) values (?)", 1);
            throw new IOException("Order confirmation failed");
        }
    }
}
```

Run the focused test:

```bash
mvn -Dtest=RollbackPolicyTest test
```

H2 is enough to demonstrate Spring's rollback policy with real SQL. When the question is whether your production database, schema, or transaction manager behaves as expected, run the same kind of assertion against that combination. Avoid wrapping this test in a test-managed transaction: the writer could join it, leaving the test to observe uncommitted work and roll it back during cleanup instead of proving what a real caller sees.

**Key points**
- Diagnose a missing bean by checking its intended registration path.
- Share immutable or correctly synchronized state, not state that belongs to one user.
- Checked exceptions do not trigger rollback by default; specify the policy your operation needs.
- Verify transaction behavior through a managed bean and query the database after the call ends.

## What Spring Is NOT

### It Is Not Just a Web Framework

Spring MVC handles web requests. The container can run without MVC, and the rollback test demonstrates that: it uses Spring configuration and database transactions without opening an HTTP port. A batch job can use the same approach to connect a reader, a processor, and a database writer without having a controller.

### It Is Not Spring Boot

Boot makes common choices for a Spring application. In this example, a starter brings in servlet MVC and Tomcat, and auto-configuration supplies the server setup and web infrastructure. Without Boot you lose those automatic choices and its curated dependency setup, not the ability to embed Tomcat. You can use Spring Framework directly and configure an embedded server yourself.

```mermaid
flowchart LR
  B["Spring Boot"] -->|"selects dependencies"| S["MVC starter"]
  B -->|"registers infrastructure"| T["Tomcat setup"]
  T -->|"uses"| C["Spring Framework container"]
  A["Your configuration"] -->|"registers application beans"| C
```

1. `Spring Boot` provides the `MVC starter`, which selects the compatible web dependencies used by this application.
2. `Spring Boot` registers the infrastructure for `Tomcat setup` when the servlet application and its dependencies call for it.
3. `Tomcat setup` uses the `Spring Framework container`; the server factory is a bean, not a second container.
4. `Your configuration` registers application beans in the same `Spring Framework container`. `PriceBook` is your choice; Boot does not infer it.

### It Is Not a Way Around Java's Rules

Spring beans are Java objects. A shared field can race, a blocked worker cannot serve another request while it waits, and a proxy cannot intercept a call that never reaches it. For example, one method calling another on the same target bypasses the proxy, so an annotation on the inner method does not start a new transaction on that call. A subclass-based proxy also cannot override a `final` method to advise it. In a small program that does not need this infrastructure, explicit construction in `main` is often the simpler design. In a service under load, measure slow dependencies and resource limits rather than assuming the container solves them.

**Key points**
- You can use Spring's container and transaction support without HTTP.
- Boot automates setup; embedding a server does not require Boot.
- Framework abstractions do not change Java's rules for calls, objects, or threads.

## Putting It All Together

The useful distinction is between the work that happens once to assemble the application and the work that happens for each request. At startup, the `PriceConfiguration` method supplies a book, and the container connects the book, service, and controller. On a request, MVC uses those objects rather than assembling another set.

```mermaid
sequenceDiagram
  participant U as Client
  participant T as Tomcat
  participant D as DispatcherServlet
  participant H as RequestMappingHandlerAdapter
  participant C as PriceController
  participant S as PriceService
  participant P as PriceBook
  U->>T: GET /total?sku=pen&quantity=3
  T->>D: service request
  participant R as RequestMappingHandlerMapping
  D->>R: look up handler for request
  R-->>D: return execution chain for PriceController.total
  D->>H: handle request using the mapped handler
  H->>C: invoke total with bound arguments pen and 3
  C->>S: calculate total
  S->>P: look up pen
  P-->>S: unit price 1.20
  S-->>C: total 3.60
  C-->>H: return 3.60
  H->>H: write JSON number through a message converter
  H-->>D: handler processing completes
  D-->>T: servlet processing completes
  T-->>U: 200 with JSON number 3.60
```

1. `Client` sends `GET /total?sku=pen&quantity=3`. Tomcat accepts the request and passes it to `DispatcherServlet`, MVC's entry point for HTTP requests.
2. `DispatcherServlet` dispatches to `PriceController`: MVC matches the route and binds `sku` to `"pen"` and `quantity` to the integer `3`. With `quantity=three`, binding fails before the controller runs.
3. `PriceController` calls the `PriceService` already passed to its constructor.
4. `PriceService` asks its injected `PriceBook` for the unit price of `pen`.
5. `PriceBook` returns `1.20` from the immutable map.
6. `PriceService` multiplies by `3` and returns `3.60` to `PriceController`.
7. `PriceController` returns that value to MVC in the `DispatcherServlet` call flow.
8. `DispatcherServlet`'s MVC handling uses a message converter, which turns the Java value into the HTTP response body. `Client` receives `200 OK` with the JSON number `3.60`.

When something breaks, locate the step before changing the code. A missing book is a startup wiring problem. A quantity of `three` is an input-binding problem. A total of `4.60` for three $1.20 pens is a business-rule problem you can reproduce by constructing the service directly. Spring gives each problem a different place to fix it.

**Key points**
- Startup assembles the objects; the request path uses them.
- Boot sets up the server, MVC handles HTTP, and the service owns the calculation.
- Test plain business rules with plain Java; use a Spring integration test when the behavior depends on the container or its infrastructure.
