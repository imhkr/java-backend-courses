# What is Spring Boot?

A few years before Spring Boot existed, starting a new Java web service took most of a day before you wrote a line of business logic. You picked a servlet container, downloaded it, and wrote an XML deployment descriptor. Then you chose versions of Spring, Jackson, Hibernate, a logging bridge, and a connection pool, hoping they agreed with each other.

The application itself was usually small. The ceremony around it was not. A typical team kept a "starter project" in a shared drive, copied it for each new service, and spent the next sprint discovering which of its forty dependencies were out of date.

When something broke at startup, the stack trace pointed into a bean definition file three levels of imports away. Nobody on the team had written that file. They had inherited it.

Spring Boot was built to remove that ceremony. It keeps the Spring Framework you already know, makes the common decisions for you, and gets out of the way the moment you want to make a different decision. This lesson explains what that means concretely, how the pieces fit together in Boot 4.1, and where the boundaries of "Boot magic" really are.

## The problem Boot solves

The Spring Framework is a toolkit. It gives you a dependency injection container, a web layer, transaction management, data access helpers, and integration with dozens of libraries. What it does not give you, by design, is opinions about how to assemble those parts.

That freedom has a cost. Every application has to answer the same questions:

**Which libraries, at which versions?**
Spring Framework 7, Jackson 3, Hibernate ORM 7, Tomcat, Micrometer, and a logging stack all have to be compatible with each other. Getting one version wrong produces `NoSuchMethodError` at runtime, not a compile error.

**Which beans need to exist?**
A web application needs a `DispatcherServlet`, message converters, an error handler, a JSON mapper, and a server. A data application needs a `DataSource`, a transaction manager, and an `EntityManagerFactory`. These are the same in 90% of projects.

**How is the app packaged and run?**
Historically, you built a WAR and deployed it into an application server that operations owned. Your code and the server's classpath could conflict in ways you could not reproduce locally.

**How is it configured per environment?**
Database URLs, ports, credentials, and feature flags differ between a laptop, staging, and production. Each team invented its own scheme.

None of these questions is hard. Answering all of them, for every service, consistently, is what wears teams down.

## The core idea

**Spring Boot is an opinionated layer on top of the Spring Framework that supplies sensible defaults for dependencies, configuration, and runtime, so a working production-ready application needs almost no setup code.**

The word "opinionated" matters. Boot does not hide Spring or replace it. Every bean Boot creates is an ordinary Spring bean. Every default can be overridden by a property, by defining your own bean, or by excluding an auto-configuration entirely. Boot's rule is simple: if you have not made a decision, it makes a reasonable one; if you have, it backs off.

> **Note:** Spring Boot 4.0 shipped in November 2025 on top of Spring Framework 7, and 4.1 followed in June 2026. Boot 4 still requires Java 17 as a minimum, but this course uses Java 25, the current LTS, throughout.

## The four pillars

Boot is a set of cooperating features rather than one mechanism. Four of them do most of the work.

**Starters**
A starter is a dependency that pulls in a curated, tested set of libraries for one capability. Add `spring-boot-starter-webmvc` and you get Spring MVC, an embedded Tomcat, and Jackson 3 at versions known to work together. Bean Validation is a separate starter, `spring-boot-starter-validation`. In Boot 4 the starters became modular: `spring-boot-starter-webmvc` replaces the old `spring-boot-starter-web` (which remains only as a deprecated alias), and each feature has a matching test starter such as `spring-boot-starter-webmvc-test`.

**Dependency management**
The Boot parent POM (or the `spring-boot-dependencies` BOM) pins the versions of hundreds of libraries. You write `<artifactId>postgresql</artifactId>` with no version, and Boot supplies one it has tested. Upgrading Boot upgrades the whole set coherently.

**Auto-configuration**
At startup, Boot inspects the classpath, existing beans, and configuration properties, then registers beans for whatever it finds. If Jackson is on the classpath and you have not defined a `JsonMapper`, Boot creates one. If an H2 or PostgreSQL driver is present and a URL is configured, Boot creates a `DataSource`. Each of these decisions is a conditional `@Configuration` class you can inspect.

**Embedded server and executable JARs**
Boot packages the application, its dependencies, and a servlet container into one runnable JAR. You start it with `java -jar`. The server is a library inside your app, not a platform your app lives inside.

Two more features round out the picture: externalized configuration (properties from `application.yml`, environment variables, and command-line arguments in a defined precedence order) and Actuator (health, metrics, and info endpoints for operating the app). Later chapters cover each in depth.

## How the pieces fit at startup

```mermaid
flowchart TD
    A[java -jar app.jar] --> B[main calls SpringApplication.run]
    B --> C[Load configuration: yml, env vars, args]
    C --> D[Scan your @Component classes]
    D --> E[Evaluate auto-configuration conditions]
    E -->|class present, bean missing| F[Register default beans]
    E -->|you defined the bean| G[Skip Boot's default]
    F --> H[Start embedded Tomcat]
    G --> H
    H --> I[Application ready on port 8080]
```

The diagram shows the order that matters most: your own beans are registered before auto-configuration runs, which is why a bean you define wins over Boot's default.

The ordering is the single most useful fact about Boot. Auto-configuration classes are processed after user configuration, and most of them are guarded by `@ConditionalOnMissingBean`. That guard is how "Boot backs off" is implemented. There is no special override API, only ordinary bean definitions and conditions.

## A complete Boot application

Here is a full, runnable web service. It is the whole program, apart from the build file, which the third lesson in this chapter walks through.

```java
package com.example.greeting;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class GreetingApplication {

    public static void main(String[] args) {
        SpringApplication.run(GreetingApplication.class, args);
    }
}
```

```java
package com.example.greeting;

import java.time.Instant;

public record Greeting(String message, Instant at) {}
```

```java
package com.example.greeting;

import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Instant;

@Service
public class GreetingService {

    private final Clock clock;

    public GreetingService(Clock clock) {
        this.clock = clock;
    }

    public Greeting greet(String name) {
        return new Greeting("Hello, " + name, Instant.now(clock));
    }
}
```

```java
package com.example.greeting;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.time.Clock;

@Configuration
public class ClockConfig {

    @Bean
    Clock clock() {
        return Clock.systemUTC();
    }
}
```

```java
package com.example.greeting;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class GreetingController {

    private final GreetingService service;

    public GreetingController(GreetingService service) {
        this.service = service;
    }

    @GetMapping("/greet")
    public Greeting greet(@RequestParam(defaultValue = "world") String name) {
        return service.greet(name);
    }
}
```

```yaml
# src/main/resources/application.yml
spring:
  application:
    name: greeting
server:
  port: 8080
```

Run it and call the endpoint:

```text
$ curl -s "localhost:8080/greet?name=Ada"
{"message":"Hello, Ada","at":"2026-11-25T09:14:03.512Z"}
```

Count what you did not write: no servlet registration, no JSON converter setup, no Tomcat configuration, no `web.xml`, no component scan declaration. `@SpringBootApplication` is a shortcut for three annotations: `@SpringBootConfiguration` (a `@Configuration` marker), `@EnableAutoConfiguration` (turn on the conditional defaults), and `@ComponentScan` (scan this package and below). The record is serialized by the `JsonMapper` that Boot configured because Jackson came in with the web starter.

Notice also what you did write. The `Clock` bean is yours, because Boot has no opinion about time sources. Constructor injection is plain Java. The controller and service are testable without starting Spring at all, because they are ordinary classes with constructor parameters.

> **Tip:** Injecting a `Clock` instead of calling `Instant.now()` directly costs one small config class and makes every time-dependent test deterministic. Pass `Clock.fixed(...)` in tests.

## Seeing what Boot decided

Boot's defaults are not hidden. You can ask it to explain every decision. Start the app with the `--debug` flag, or set it in YAML:

```yaml
debug: true
```

At startup Boot prints a condition evaluation report. An abridged excerpt looks like this (exact class names and condition wording vary between releases):

```text
============================
CONDITIONS EVALUATION REPORT
============================

Positive matches:
-----------------
   JacksonAutoConfiguration matched:
      - @ConditionalOnClass found required class 'tools.jackson.databind.json.JsonMapper'

Negative matches:
-----------------
   SpringApplicationAdminJmxAutoConfiguration:
      Did not match:
         - @ConditionalOnBooleanProperty (spring.application.admin.enabled=true) did not find property 'spring.application.admin.enabled'
```

In Boot 4 each technology's auto-configuration lives in its own module, so a module that is not on the classpath (JDBC, for example, when you only added the web starter) does not appear in the report at all. A negative match means the auto-configuration class was present and its conditions failed.

Treat this report as the first debugging tool for any "why does this bean exist?" or "why is my bean missing?" question. With Actuator on the classpath, the same information is available at the `/actuator/conditions` endpoint, which helps when you cannot restart a running instance with new flags.

> **Note:** Jackson 3 moved its packages from `com.fasterxml.jackson` to `tools.jackson` (annotations stay in `com.fasterxml.jackson.annotation`). If you see `com.fasterxml.jackson.databind` imports in a Boot 4 codebase, the code is still on Jackson 2, either through the deprecated `spring-boot-jackson2` module or a library that needs it.

## Pitfalls and production concerns

Boot removes setup work. It does not remove the need to understand what was set up. The problems teams hit in production almost always come from treating defaults as invisible.

**Defaults are tuned for getting started, not for your load**
Tomcat's thread pool, the HikariCP connection pool size, and HTTP timeouts all have defaults. They are reasonable for a demo and often wrong for a service handling 2,000 requests per second against a database with a 100-connection limit. Review pool sizes and timeouts before the first production deploy.

**Classpath changes change behavior**
Because auto-configuration reacts to the classpath, adding a dependency can add beans. A transitive dependency that drags in a JDBC driver can make Boot try to create a `DataSource` and fail startup with "Failed to configure a DataSource". Run `mvn dependency:tree` when startup behavior changes after a dependency bump.

**The main class location matters**
Component scanning starts at the package of the `@SpringBootApplication` class. Put it in `com.example.greeting` and a controller in `com.example.api` will never be found. Keep the main class in the root package of your code.

**Starter sprawl**
Adding starters "just in case" increases startup time, memory, and attack surface. Each starter should correspond to a capability you use.

> **Warning:** Do not expose all Actuator endpoints over HTTP in production. Endpoints such as `env`, `heapdump`, and `configprops` can reveal secrets and internal state. Expose `health` and `info` by default and add others deliberately behind authentication.

## What Spring Boot is not

It helps to rule out a few common misunderstandings.

**Not a separate framework**
Boot does not have its own DI container, web layer, or ORM. Controllers, transactions, and repositories are Spring Framework and Spring Data features. Boot configures them. If you learn Boot without learning Spring's container, you will be stuck the first time a default does not fit.

**Not code generation**
Boot does not write source files into your project. start.spring.io generates a skeleton once, but at runtime everything is ordinary bean registration driven by conditions.

**Not only for microservices**
Boot is a good fit for a single modular monolith, a batch job, a CLI tool, or a message consumer with no web layer at all. Remove the web starter and Boot runs your app as a plain process that exits when work is done.

**Not a guarantee of fast startup**
A Boot app on the JVM typically starts in one to a few seconds, depending on how much it auto-configures. If you need near-instant startup for scale-to-zero workloads, you will look at GraalVM native images or class data sharing, which later chapters cover.

> **Interview:** "What does `@SpringBootApplication` do?" A strong answer names the three annotations it combines, explains that auto-configuration runs after your own configuration and uses conditions such as `@ConditionalOnMissingBean` to back off, and mentions that component scanning starts at the annotated class's package.

### When Boot might not be the right tool

Boot is the default choice for new Spring applications, and you should need a concrete reason to avoid it. A few such reasons exist.

If you are deploying into an existing Jakarta EE application server that the organization mandates, you can still build a Boot WAR, but you lose the embedded-server model and inherit the server's classpath. Sometimes plain Spring Framework with explicit configuration is simpler there.

If you are writing a library, do not depend on Boot starters. Libraries should depend on the narrowest Spring modules they need, and optionally ship their own auto-configuration module for Boot users. Chapter 2 shows how to write one.

If your service is a tiny function with millisecond cold-start requirements, a JVM Boot app may be heavier than you want, though native images close much of that gap.

## Summary

Spring Boot is the Spring Framework with the assembly work done for you. Starters and dependency management give you a compatible set of libraries. Auto-configuration registers the beans almost every application needs, conditionally, and steps aside when you define your own. The embedded server and executable JAR turn deployment into `java -jar`. In Boot 4.1 these ideas are the same as before, with modular starters such as `spring-boot-starter-webmvc`, Jackson 3, and Framework 7 underneath.

The habit that separates effective Boot developers from frustrated ones is treating defaults as visible decisions. Read the condition evaluation report, know which starter brought which library, and review the defaults that affect production load. The next lesson compares plain Spring and Spring Boot side by side, so you can see exactly which work Boot takes over and which work stays yours.
