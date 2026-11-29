# What is Spring Boot?

A teammate asks to run your shipping quote service on their laptop before lunch. You send them the wiki page.

The old version of that page is long. Install a servlet container, at the right version. Build a WAR file, copy it into the container's folder, set two environment variables, edit one XML file, restart, and read the logs to see whether it worked.

The new version of that page has two lines: build the project, then run `java -jar quotes.jar`. The web server and the libraries are inside the jar. The defaults are sensible enough that the service starts without a single line of server setup.

Your business code did not change between those two pages. The quote calculation is the same Java. What changed is who does the assembly work around it.

**Spring Boot is a layer on top of the Spring Framework that chooses compatible libraries, configures them from what it finds on your classpath, and packages the result as an application you can run on its own.**

## The Work Around Your Code

Spring Framework gives you the programming model: a container that creates your objects and wires them together, plus modules for web requests, data access, transactions and more. It is deliberately flexible. It does not assume which web server you use, which JSON library you want, or how your logs should look.

That flexibility has a cost. Before your first endpoint answers, someone has to make a pile of decisions:

- Which libraries do you need, and which versions work together?
- Which beans must exist so that HTTP requests, JSON and logging work?
- What server runs the application, and how does your code get into it?
- Where do settings such as ports and URLs come from?
- How does an operator know the process is healthy?

Most services answer these questions the same way. A web API wants Spring MVC, an embedded server, JSON conversion and console logging. Writing that setup by hand in every project adds no value and creates small differences that bite you later.

Spring Boot takes the common answers and makes them the default. This is what people mean when they call it "opinionated". It has an opinion about how a typical application should be set up, and it applies that opinion until you say otherwise.

## The Four Things Boot Gives You

### Starters

A starter is a dependency that pulls in a working set of other dependencies. You add `spring-boot-starter-webmvc` and you get Spring MVC, an embedded Tomcat, Jackson for JSON, and logging with Logback.

You do not list versions on those entries. Boot publishes a tested set of versions, and your build inherits it. For Spring Boot 4.2 that set includes Spring Framework 7.1, Tomcat 11 and Jackson 3.

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-webmvc</artifactId>
</dependency>
```

### Auto-configuration

Auto-configuration is code inside Boot that runs at startup and registers beans on your behalf. Each piece has conditions. If Spring MVC is on the classpath and this is a servlet application, set up the `DispatcherServlet`. If Jackson is present, configure a JSON mapper. If a database connection pool and a connection URL are present, create a `DataSource`.

Nothing is generated on disk. These are ordinary Spring configuration classes that ship in Boot's jars and are evaluated each time the application starts.

### An embedded server

In a Boot web application the server is a library your program starts, not a separate product you install. Your `main` method launches the application, the application launches Tomcat, and Tomcat listens on port 8080.

This turns deployment into running a Java process. The same jar runs on your laptop, in a CI job and in a container.

### Production features

Running software needs more than request handling. Boot gives you externalized configuration, so one build can run in several environments. It gives you consistent logging. With the optional Actuator starter, it adds endpoints for health, metrics and other operational data.

Here is how these pieces fit together when the application starts.

```mermaid
flowchart TD
    A["main method"] --> B["SpringApplication.run"]
    B --> C["Load configuration and properties"]
    C --> D["Find your components"]
    D --> E["Apply auto-configuration where conditions match"]
    E --> F["Start embedded Tomcat"]
    F --> G["Application ready for requests"]
```

The diagram shows the order in broad strokes: your settings and your classes come into play first, Boot fills the gaps around them, and the server opens once everything is wired. Later lessons look at each step closely.

## A Complete Application

Here is a whole service that returns a shipping quote. Besides the starter above, it needs a build file; the third lesson of this chapter shows how one is set up. The Java is complete.

The entry point:

```java
package com.example.quotes;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class QuotesApplication {

    public static void main(String[] args) {
        SpringApplication.run(QuotesApplication.class, args);
    }
}
```

The business logic, with no knowledge of HTTP:

```java
package com.example.quotes;

import java.math.BigDecimal;

import org.springframework.stereotype.Service;

@Service
public class QuoteService {

    private static final BigDecimal BASE_FEE = new BigDecimal("4.00");
    private static final BigDecimal PER_KILOGRAM = new BigDecimal("1.50");

    public Quote quoteFor(int kilograms) {
        BigDecimal price = BASE_FEE.add(PER_KILOGRAM.multiply(BigDecimal.valueOf(kilograms)));
        return new Quote(kilograms, price);
    }
}
```

The data it returns, and the controller that exposes it:

```java
package com.example.quotes;

import java.math.BigDecimal;

public record Quote(int kilograms, BigDecimal price) {
}
```

```java
package com.example.quotes;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class QuoteController {

    private final QuoteService quotes;

    public QuoteController(QuoteService quotes) {
        this.quotes = quotes;
    }

    @GetMapping("/quotes")
    public Quote quote(@RequestParam int kilograms) {
        return quotes.quoteFor(kilograms);
    }
}
```

And the configuration, in `src/main/resources/application.yml`:

```yaml
spring:
  application:
    name: quotes
server:
  port: 8080
```

Request `GET /quotes?kilograms=2` and you get:

```text
{"kilograms":2,"price":7.00}
```

Notice what is missing. You did not create a server, register a servlet, or write code to turn the `Quote` record into JSON.

`@SpringBootApplication` does three jobs. It marks the class as a Boot configuration class, it turns on auto-configuration, and it scans the class's package and subpackages for components such as `QuoteService` and `QuoteController`. That last part is why the main class sits at the top of your package tree.

```mermaid
sequenceDiagram
    participant Client
    participant Controller as QuoteController
    participant Service as QuoteService
    participant Boot as Embedded Tomcat and Jackson
    Client->>Boot: GET /quotes?kilograms=2
    Boot->>Controller: quote(2)
    Controller->>Service: quoteFor(2)
    Service-->>Controller: Quote(2, 7.00)
    Controller-->>Boot: Quote object
    Boot-->>Client: {"kilograms":2,"price":7.00}
```

This sequence shows how a single request moves from the client through Boot's embedded server to your controller and service, and back out as JSON without any manual conversion code.

## Defaults You Can Override

A default you cannot change is a limitation. Boot's defaults are meant to be replaced one at a time, and you have a ladder of options.

| What you want | What you do |
|---|---|
| Change a value | Set a property such as `server.port` |
| Replace a component | Define your own bean of that type |
| Switch a feature off | Exclude its auto-configuration class |
| Understand a decision | Start with `--debug` |

### Properties first

Most adjustments are one property. Port, log levels, response compression and connection pool size are all settings, not code.

```yaml
server:
  port: 9090
  compression:
    enabled: true
logging:
  level:
    com.example.quotes: debug
spring:
  threads:
    virtual:
      enabled: true
```

The last setting asks Boot to use virtual threads where it manages threads for you, such as for handling web requests.

### Your bean wins

Much of auto-configuration is written to back off when you have already done the job. The documented example is the `DataSource`: define your own and Boot does not create its default one.

This version assumes the project also has `spring-boot-starter-jdbc` and a PostgreSQL driver:

```java
package com.example.quotes;

import javax.sql.DataSource;

import org.springframework.boot.jdbc.DataSourceBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class DatabaseConfig {

    @Bean
    DataSource dataSource() {
        return DataSourceBuilder.create()
                .url("jdbc:postgresql://localhost:5432/quotes")
                .username("quotes")
                .password(System.getenv("QUOTES_DB_PASSWORD"))
                .build();
    }
}
```

`javax.sql.DataSource` is part of the JDK itself, which is why this `javax` import is correct even though web and persistence APIs now live under `jakarta`.

In real projects you would usually set `spring.datasource.url` and friends instead. Write the bean only when properties cannot express what you need.

### Ask Boot what it did

When something is configured that you did not expect, or is missing when you did, do not guess. Start the application with `--debug`:

```bash
java -jar target/quotes-0.0.1-SNAPSHOT.jar --debug
```

Boot prints a conditions report that lists which auto-configurations matched, which did not, and why. It is the fastest way to turn "magic" back into plain if-statements.

```mermaid
stateDiagram-v2
    [*] --> CheckConditions
    CheckConditions --> DefaultBean: no user bean defined
    CheckConditions --> BackOff: user bean found
    DefaultBean --> Active
    BackOff --> Inactive
    Active --> [*]
    Inactive --> [*]
```

This state diagram shows that auto-configuration checks for your own bean first, so a bean you define takes the place of Boot's default and the default backs off.

## What Spring Boot Is NOT

### It is not a replacement for Spring

Your `@Service`, `@RestController` and `@Bean` annotations come from the Spring Framework. Boot sits on top and configures it. When you learn how dependency injection or transactions behave, you are learning Spring, and that knowledge applies directly.

### It is not a code generator

Boot does not write source files for you or rewrite your classes. There are project generators that create a starting skeleton, but that is a one-time convenience. Auto-configuration is runtime behavior you can inspect and override.

### It is not an application server

An application server hosts many applications that are deployed into it. A Boot application flips that around: the application owns its server. Each service has its own process, its own port and its own server version.

### It is not only for microservices

Small services benefit from fast setup, so the two are often mentioned together. A large single application with dozens of modules is equally valid. So are batch jobs and command-line tools with no web server at all. Boot does not decide your architecture.

## Where Boot Fits in Your Day

In a typical week you touch Boot in a few predictable places. You add a starter when you need a new capability, such as validation or a database. You set properties when a default does not suit an environment. You read the startup log or the conditions report when behavior surprises you.

The rest of your time goes to the code that makes your service worth running: the quote rules, the order workflow, the data model. That is the intent.

There is also a habit worth building early. Before writing a configuration class, check whether a property already does the job. Hand-written configuration that duplicates a default tends to drift: it switches off auto-configuration you did not know you were relying on, and nobody notices until an upgrade.

A good way to approach any new capability is in this order. Add the starter, run the application, see what the default gives you, then change only what you have a reason to change. Spring Boot 4.2 runs on Java 17 or newer, and this course uses Java 25. The next lesson puts Spring and Spring Boot side by side, so you can see exactly which work moved from your hands to Boot's.
