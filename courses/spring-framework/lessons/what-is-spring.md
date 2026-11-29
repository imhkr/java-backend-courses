# What is Spring?

Picture a Java service with forty classes. An `OrderService` needs a `PaymentGateway`, a `PricingEngine`, an `InventoryClient`, and a `DataSource`. Each of those needs its own collaborators. Somebody has to create all of them, in the right order, with the right configuration, exactly once.

In the early 2000s that somebody was usually a hand-written factory class, a pile of `static` singletons, or a heavyweight Java EE application server that demanded XML deployment descriptors and EJB interfaces before your code could even start.

Spring came out of frustration with that second option. Its central bet was simple: your business classes should be plain Java objects, and a small container should take over the boring job of building and connecting them.

Twenty-plus years later that bet still holds. Spring Framework 7, released in November 2025, runs on Java 17 and up, recommends Java 25, and sits underneath Spring Boot 4, Spring Security 7, Spring Data, Spring AI and most of the Java backend code you will meet at work.

This lesson pins down what "Spring" actually means, because the word gets used for at least three different things.

## Three things people mean by "Spring"

When a job post says "Spring experience required", it could mean any of these.

**Spring Framework**
The core library. It provides the IoC container, dependency injection, AOP, transactions, events, data access helpers, and the web stacks (Spring MVC and WebFlux). This course is about this layer.

**Spring Boot**
An opinionated layer on top of the framework. It picks sensible defaults, auto-configures beans based on what is on the classpath, embeds a web server, and gives you a runnable jar. Boot does not replace the framework; every Boot app is a Spring Framework app with a lot of configuration written for you.

**The Spring portfolio**
The family of projects built on the framework: Spring Security, Spring Data, Spring Cloud, Spring Batch, Spring Integration, Spring AI, Spring Modulith and others. Each one solves a specific problem and plugs into the same container.

> **Note:** Learning Boot first and the framework second is common, and it is why many developers can ship an app but cannot explain why a bean was not injected or why `@Transactional` did nothing. The framework is where those answers live.

## The core idea

**Spring Framework is a container that creates your objects, wires their dependencies together, and wraps them with extra behaviour, so your own classes can stay plain Java.**

Each part of that sentence maps to a feature you will study in this course.

"Creates your objects" is the **Inversion of Control (IoC) container**. You describe which objects (beans) should exist; the container instantiates them and manages their lifecycle.

"Wires their dependencies" is **dependency injection (DI)**. A class declares what it needs, usually as constructor parameters, and the container passes in the right instances.

"Wraps them with extra behaviour" is **AOP and proxies**. Transactions, caching, security checks, retries and metrics are added around your methods without you writing that code in every method.

"Your classes stay plain Java" is the design goal. A Spring-managed `OrderService` is a normal class you can construct with `new` in a unit test. Spring mostly stays out of its source code.

## How it works at runtime

At startup Spring reads configuration (annotated classes, `@Bean` methods, or occasionally XML), turns it into bean definitions, and then builds the object graph.

```mermaid
flowchart LR
    A["Configuration<br/>@Configuration, @Component"] --> B["Bean definitions<br/>(recipes)"]
    B --> C["ApplicationContext<br/>IoC container"]
    C --> D["Instantiate beans"]
    D --> E["Inject dependencies"]
    E --> F["Apply post-processors<br/>(proxies: tx, cache, AOP)"]
    F --> G["Ready-to-use beans"]
    G --> H["Your code calls<br/>context.getBean / injected refs"]
```

Configuration becomes a set of recipes, the `ApplicationContext` follows those recipes to build and connect objects, post-processors wrap some of them in proxies, and only then does your application start handling work.

The important shift is who calls `new`. In a plain Java app your `main` method creates everything. In a Spring app the container does it, and your code mostly receives objects it never constructed. That reversal is what "inversion of control" refers to, and chapter 2 covers it in depth.

## A first look in code

Here is a tiny but complete Spring Framework application with no Spring Boot. It needs a single Maven dependency.

```xml
<dependency>
    <groupId>org.springframework</groupId>
    <artifactId>spring-context</artifactId>
    <version>7.0.1</version> <!-- any current 7.0.x -->
</dependency>
```

The domain is a greeting service that depends on a clock-like time source, so we can see injection happening.

```java
package com.example.intro;

import java.time.LocalTime;

public interface TimeSource {
    LocalTime now();
}
```

```java
package com.example.intro;

public class GreetingService {

    private final TimeSource timeSource;

    public GreetingService(TimeSource timeSource) {
        this.timeSource = timeSource;
    }

    public String greet(String name) {
        var hour = timeSource.now().getHour();
        var part = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
        return "Good " + part + ", " + name + "!";
    }
}
```

Notice that `GreetingService` has no Spring imports at all. It takes its dependency through the constructor and that is it.

The configuration class tells Spring which beans exist:

```java
package com.example.intro;

import java.time.LocalTime;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AppConfig {

    @Bean
    public TimeSource timeSource() {
        return LocalTime::now;
    }

    @Bean
    public GreetingService greetingService(TimeSource timeSource) {
        return new GreetingService(timeSource);
    }
}
```

The `greetingService` method asks for a `TimeSource` parameter. Spring sees that, finds the `timeSource` bean, and passes it in.

Finally, the entry point creates the container:

```java
package com.example.intro;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class Main {

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(AppConfig.class)) {
            var service = context.getBean(GreetingService.class);
            System.out.println(service.greet("Ada"));
            System.out.println("Beans: " + String.join(", ", context.getBeanDefinitionNames()));
        }
    }
}
```

Run it in the morning and you get something like:

```text
Good morning, Ada!
Beans: org.springframework.context.annotation.internalConfigurationAnnotationProcessor, ..., appConfig, timeSource, greetingService
```

The bean list shows Spring's own infrastructure beans first, then your configuration class and the two beans it declared. The `try`-with-resources block closes the context, which runs destroy callbacks on any beans that need cleanup.

> **Tip:** Because `GreetingService` is plain Java, its unit test needs no Spring at all: `new GreetingService(() -> LocalTime.of(9, 0)).greet("Ada")` returns `"Good morning, Ada!"`. Fast tests without the container are a direct payoff of constructor injection.

## The same app with Spring Boot

For comparison, here is roughly what Boot adds. With `spring-boot-starter` on the classpath you would write:

```java
package com.example.intro;

import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class IntroApplication {

    public static void main(String[] args) {
        SpringApplication.run(IntroApplication.class, args);
    }

    @Bean
    CommandLineRunner demo(GreetingService service) {
        return args -> System.out.println(service.greet("Ada"));
    }
}
```

`@SpringBootApplication` marks the class as configuration and turns on component scanning and auto-configuration, so `AppConfig` in the same package is picked up without being registered by hand. `SpringApplication.run` still creates an `ApplicationContext`; it just chooses the right implementation, loads `application.yml`, sets up logging, and runs any `CommandLineRunner` beans. The container underneath is the same one you created by hand above.

```yaml
spring:
  main:
    banner-mode: "off"   # quoted, or YAML reads it as boolean false
logging:
  level:
    org.springframework: info
```

That small `application.yml` is read by Boot, not by the core framework. Plain Spring Framework supports property sources and `@PropertySource`, but YAML loading and the `spring.*` property namespace are Boot features.

## A short history

Knowing where Spring came from explains many of its design choices.

**2002–2004: a reaction to J2EE**
Rod Johnson published *Expert One-on-One J2EE Design and Development* in 2002 with about 30,000 lines of supporting code. That code became the Spring Framework, and 1.0 shipped in 2004. The pitch was "J2EE without EJB": plain objects, XML wiring, and declarative transactions without an application server.

**2006–2009: annotations arrive**
Spring 2.5 added annotation-driven configuration such as `@Autowired` and `@Component`. Spring 3.0 brought Java-based `@Configuration` classes and Java 5 as a baseline, so XML became optional.

**2013–2017: Boot and reactive**
Spring 4 (2013) added first-class Java 8 support, including lambdas in its callback APIs. Spring Boot 1.0 arrived in 2014 and changed how most teams start projects. Spring 5 (2017) added WebFlux, a reactive web stack, and first-class Kotlin support.

**2022: the Jakarta cut**
Spring Framework 6 moved to Java 17 and to Jakarta EE 9+, which renamed every `javax.*` enterprise package to `jakarta.*`. It also introduced ahead-of-time (AOT) processing for GraalVM native images.

**2025: Spring Framework 7**
Version 7.0 went GA in November 2025. It keeps the Java 17 baseline while recommending Java 25, moves to Jakarta EE 11, adopts JSpecify annotations for null safety, and adds built-in API versioning for web endpoints plus core resilience features such as `@Retryable` and `@ConcurrencyLimit`. It also adds `BeanRegistrar` for programmatic bean registration. Spring Boot 4 is built on it.

> **Interview:** "What is the difference between Spring and Spring Boot?" A good answer: Spring Framework provides the container, DI, AOP, transactions and web stacks. Spring Boot is built on top and adds auto-configuration, starter dependencies, embedded servers and production features like Actuator. Boot reduces configuration; it does not introduce a different programming model.

## What Spring is not

Spring is broad, and it helps to know its edges.

**Not an application server**
Spring does not need WebLogic or WildFly. A Spring web app usually runs on an embedded Tomcat, Jetty or Netty inside a plain jar. You can still deploy a war to a servlet container if you need to.

**Not a replacement for Java EE / Jakarta EE specs**
Spring uses many Jakarta specs directly: Servlet, JPA (through Hibernate), Bean Validation, `jakarta.annotation`. It provides its own programming model on top of them rather than replacing them.

**Not magic**
Every annotation is handled by ordinary Java code: a post-processor, a proxy, a condition. When something "just works" or fails silently, there is a specific class doing it, and you can find it. This course will name those classes as we go.

**Not mandatory for every program**
A 200-line CLI tool or an AWS Lambda that does one thing may be simpler without a container. Spring pays off when an application has many collaborating components, external configuration, transactions, and a lifetime longer than a script.

> **Warning:** You will still find tutorials using `javax.persistence`, `javax.servlet` and `WebSecurityConfigurerAdapter`. Those are from Spring 5 and Boot 2. On Spring Framework 7 and Boot 4 they will not compile. Always use `jakarta.*` imports and check the date on any example you copy.

## Common misconceptions to drop early

"Spring is slow to start." Startup cost comes mostly from classpath scanning, reflection and the number of beans. A small context starts in well under a second, and AOT processing plus GraalVM native images can bring Spring apps down to tens of milliseconds when that matters.

"Spring forces you to use annotations everywhere." The example above uses two annotations, both on the configuration class. Your domain code can be completely annotation-free if you prefer explicit `@Bean` methods.

"Spring means field injection with `@Autowired`." Field injection works but hides dependencies and blocks immutability. Constructor injection is the recommended style and, with a single constructor, needs no annotation at all.

## Summary

Spring Framework is a container plus a set of abstractions. The container creates and connects your objects and wraps them with behaviour like transactions and caching, so the classes you write stay close to plain Java. Spring Boot is a convenience layer on the same container, and the wider portfolio (Security, Data, Cloud, AI and more) plugs into it.

The current generation is Spring Framework 7 on Java 17 or later, with Java 25 recommended and Jakarta EE 11 as the enterprise baseline. Next we will look closer at the specific pain Spring was built to remove, because understanding that pain makes every later feature easier to reason about.
