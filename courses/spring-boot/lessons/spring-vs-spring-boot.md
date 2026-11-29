# Spring vs Spring Boot

A team I worked with once spent two days chasing a JSON bug. Dates came out of one service as arrays of numbers, `[2026,11,25]`, and as ISO strings from another. Both services used Spring. Both used Jackson. The difference was a single line in a hand-written `WebMvcConfigurer` that one service had and the other did not.

Nobody remembered adding it. It had been copied from a blog post years earlier, inside a 300-line configuration class that every new service inherited and nobody dared touch.

That is the real difference between Spring and Spring Boot. Both can build the same application. With plain Spring, every behavior exists because someone wrote configuration for it. With Boot, most behavior exists because a documented default was applied, and the code you write is only the part where you disagree.

This lesson puts the two side by side. You will build the same small service twice, compare what each version requires, and leave with a clear mental model of which layer owns which responsibility.

## Two layers, not two competitors

The question "Spring or Spring Boot?" is slightly malformed, because a Boot application is a Spring application. Boot sits on top of the Framework the way a well-configured IDE sits on top of a compiler.

**Spring Boot adds defaults, packaging, and runtime conventions on top of the Spring Framework; it does not replace the Framework's container, web layer, or data access.**

```mermaid
flowchart BT
    JVM[Java 25 JVM]
    FW[Spring Framework 7: IoC container, MVC, transactions, AOP]
    PROJ[Spring projects: Data, Security, Batch, Cloud]
    BOOT[Spring Boot 4.1: starters, auto-config, embedded server, Actuator]
    APP[Your application code]
    JVM --> FW --> PROJ --> BOOT --> APP
```

The diagram shows Boot as a thin layer above the Framework and the other Spring projects, so anything you learn about the container or MVC applies unchanged inside a Boot app.

The Framework gives you mechanisms: `ApplicationContext`, `@Configuration`, `@Bean`, `DispatcherServlet`, `@Transactional`. Projects such as Spring Data and Spring Security build features on those mechanisms. Boot decides how to wire all of them together by default.

## The same service in plain Spring

Here is a minimal JSON endpoint built on Spring Framework 7 without Boot. To keep it runnable as a plain `main` method, it uses embedded Tomcat directly as a library.

Dependencies you must choose and version yourself (Maven, abbreviated):

```xml
<dependencies>
  <dependency>
    <groupId>org.springframework</groupId>
    <artifactId>spring-webmvc</artifactId>
    <version>7.0.1</version>
  </dependency>
  <dependency>
    <groupId>org.apache.tomcat.embed</groupId>
    <artifactId>tomcat-embed-core</artifactId>
    <version>11.0.14</version>
  </dependency>
  <dependency>
    <groupId>tools.jackson.core</groupId>
    <artifactId>jackson-databind</artifactId>
    <version>3.0.2</version>
  </dependency>
  <dependency>
    <groupId>ch.qos.logback</groupId>
    <artifactId>logback-classic</artifactId>
    <version>1.5.21</version>
  </dependency>
</dependencies>
```

The versions above are illustrative early Spring Framework 7 era releases; check Maven Central for current ones. The point is that you own them, and you own checking that Tomcat 11's Servlet 6.1 API, Spring 7, and Jackson 3 agree.

The web configuration:

```java
package com.example.plain;

import org.springframework.context.annotation.ComponentScan;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

@Configuration
@EnableWebMvc
@ComponentScan("com.example.plain")
public class WebConfig {
}
```

The controller:

```java
package com.example.plain;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    public record Order(long id, String status) {}

    @GetMapping("/orders/{id}")
    public Order find(@PathVariable long id) {
        return new Order(id, "SHIPPED");
    }
}
```

The bootstrap, which creates the context, registers the `DispatcherServlet`, and starts the server:

```java
package com.example.plain;

import org.apache.catalina.Context;
import org.apache.catalina.startup.Tomcat;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.DispatcherServlet;

import java.io.File;

public class PlainSpringMain {

    public static void main(String[] args) throws Exception {
        var context = new AnnotationConfigWebApplicationContext();
        context.register(WebConfig.class);

        var tomcat = new Tomcat();
        tomcat.setPort(8080);
        tomcat.getConnector(); // force creation of the default connector

        Context ctx = tomcat.addContext("", new File(".").getAbsolutePath());
        var dispatcher = new DispatcherServlet(context);
        Tomcat.addServlet(ctx, "dispatcher", dispatcher).setLoadOnStartup(1);
        ctx.addServletMappingDecoded("/", "dispatcher");

        tomcat.start();
        tomcat.getServer().await();
    }
}
```

This works. `@EnableWebMvc` registers MVC infrastructure, and because Jackson 3 is on the classpath, the Framework adds a JSON message converter. But look at what is still missing compared with a Boot app: no externalized configuration (the port is hard-coded), no graceful shutdown, no health endpoint, no error JSON for unhandled exceptions beyond Tomcat's HTML page, no metrics, and no fat-JAR packaging. Each of those is more code you write and maintain.

## The same service in Spring Boot

```xml
<parent>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-parent</artifactId>
  <version>4.1.0</version> <!-- use the latest 4.1.x -->
</parent>

<dependencies>
  <dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-webmvc</artifactId>
  </dependency>
</dependencies>
```

```java
package com.example.boot;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }
}
```

The `OrderController` is identical, apart from its package. The port moves to configuration:

```yaml
server:
  port: 8080
  shutdown: graceful
```

The dependency block has no versions. The bootstrap is one line. The `WebConfig` class is gone, because Boot's MVC auto-configuration does what `@EnableWebMvc` did, plus more: it registers static resource handling, a JSON error controller, and sensible message converters, and it lets you customize all of it by implementing `WebMvcConfigurer`.

```text
$ curl -s localhost:8080/orders/42
{"id":42,"status":"SHIPPED"}

$ curl -s localhost:8080/orders/abc
{"timestamp":"2026-11-25T10:02:11.091+00:00","status":400,"error":"Bad Request","path":"/orders/abc"}
```

The second response is Boot's default error handling producing JSON. In the plain Spring version, the same request returns Tomcat's HTML error page unless you write a handler.

> **Warning:** Adding `@EnableWebMvc` to a Boot application switches off Boot's MVC auto-configuration, because Boot treats it as "you are taking full control". Teams paste it from plain-Spring tutorials and then wonder why static resources and their Jackson settings stopped working. In Boot, implement `WebMvcConfigurer` without `@EnableWebMvc`.

## Side-by-side responsibilities

Here is who owns each concern in each model.

**Dependency versions**
Plain Spring: you pin every library and test compatibility. Boot: the `spring-boot-dependencies` BOM pins them, and you override a single version through a property such as `<jackson-bom.version>` only when needed.

**Bean wiring for infrastructure**
Plain Spring: you declare the `DataSource`, `JsonMapper`, transaction manager, and so on. Boot: auto-configuration declares them conditionally, and your own bean of the same type replaces the default.

**Server and packaging**
Plain Spring: a WAR deployed to an external server, or hand-written embedded server code as above. Boot: embedded Tomcat (or Jetty), plus an executable JAR built by `spring-boot-maven-plugin`.

**Configuration**
Plain Spring: `@PropertySource` and `Environment` exist, but you define the file layout and precedence. Boot: a fixed, documented precedence across `application.yml`, profile-specific files, environment variables, and command-line arguments, with type-safe binding through `@ConfigurationProperties`.

**Operations**
Plain Spring: health checks and metrics are yours to build. Boot: Actuator provides health, info, metrics, and more, wired to Micrometer.

**Testing**
Plain Spring: `spring-test` gives you `@ContextConfiguration` and MockMvc. Boot: adds `@SpringBootTest`, test slices such as `@WebMvcTest` and `@DataJpaTest`, and `@MockitoBean` for replacing beans with mocks.

**Your business code**
Identical in both. Controllers, services, repositories, `@Transactional`, and constructor injection do not change.

The last point is the one to remember. Moving from plain Spring to Boot mostly deletes configuration code. It rarely touches domain code.

> **Interview:** "Can you use Spring without Boot?" Yes. The Framework is fully usable alone, and some libraries and legacy app-server deployments do exactly that. Boot is a convenience layer that configures the Framework, not a requirement for it.

## Overriding a default, the Boot way

The value of Boot shows most clearly when a default does not fit. Suppose the team wants snake_case field names and wants request bodies with unknown properties rejected (Boot's mapper ignores them by default). In plain Spring, you would build the mapper and register a converter yourself. In Boot, you set properties:

```yaml
spring:
  jackson:
    property-naming-strategy: SNAKE_CASE
    deserialization:
      fail-on-unknown-properties: true
```

If properties are not enough, you add a customizer bean, which adjusts Boot's mapper instead of replacing it:

```java
package com.example.boot;

import org.springframework.boot.jackson.autoconfigure.JsonMapperBuilderCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import tools.jackson.databind.SerializationFeature;

@Configuration
public class JsonConfig {

    @Bean
    JsonMapperBuilderCustomizer indentInDev() {
        return builder -> builder.enable(SerializationFeature.INDENT_OUTPUT);
    }
}
```

There are three escalating levels of control, and you should use the lowest one that works:

1. **Properties** in `application.yml`, which are documented, environment-specific, and need no code.
2. **Customizer beans**, which tweak a Boot-built object and keep the rest of the defaults.
3. **Your own bean of the same type**, which makes Boot's `@ConditionalOnMissingBean` default back off entirely. You then own every setting.

> **Tip:** Jumping straight to level 3 is the most common cause of "Boot stopped applying my properties". Once you define your own `JsonMapper`, the `spring.jackson.*` properties no longer affect it, because they configured the bean you just replaced.

## Common misconceptions

**"Boot is slower because of all the magic"**
Auto-configuration evaluates conditions at startup, which costs some milliseconds, but the runtime request path is the same Framework code in both models. Boot also precomputes and filters auto-configuration candidates at build time to keep the cost down. Startup differences in real apps come mostly from how many features you pull in.

**"Boot apps are harder to debug"**
They are harder to debug if you do not know where to look. The condition evaluation report (`--debug`), `/actuator/beans`, and `/actuator/configprops` show precisely which beans exist and why. Hand-written configuration has no such report.

**"Plain Spring gives more control"**
Boot gives you the same control. Any auto-configuration can be excluded with `@SpringBootApplication(exclude = ...)` or the `spring.autoconfigure.exclude` property, and any bean can be replaced. What plain Spring gives you is the obligation to exercise that control everywhere.

**"Boot is just for microservices"**
Boot is equally suited to a modular monolith, a scheduled batch job, or a Kafka consumer with no HTTP layer.

## When plain Spring still makes sense

There are a few legitimate cases for using the Framework without Boot.

**Writing a reusable library**
A library should depend on the specific Spring modules it uses, such as `spring-context` or `spring-web`, not on Boot starters. If you want Boot users to get automatic setup, ship a separate auto-configuration module, a pattern covered in the next chapter.

**Mandated application servers**
Some organizations deploy only WARs into a shared Jakarta EE server. Boot can produce a WAR, but you inherit the server's classpath and lose much of the embedded-server model. Plain Spring with explicit configuration can be simpler to reason about in that environment.

**Teaching the container**
Building one small app with plain `AnnotationConfigApplicationContext` is the fastest way to understand what Boot automates. It is worth doing once.

For new applications outside these cases, choose Boot. The burden of proof sits with whoever wants to hand-write infrastructure configuration.

> **Note:** A migration from plain Spring to Boot is usually incremental. Add the Boot parent and starters, add a `@SpringBootApplication` class that imports your existing `@Configuration` classes, then delete hand-written infrastructure beans one at a time as you confirm Boot's defaults match.

## Summary

Spring Framework provides the mechanisms: the container, MVC, transactions, AOP, and integration points. Spring Boot provides the decisions: which libraries at which versions, which infrastructure beans to create, how to package and run the app, and how to configure it per environment. The same controller, service, and repository code runs in both models. What changes is how much configuration code you own.

In practice, the skill that matters is knowing the boundary. When behavior surprises you, ask whether it comes from the Framework (how MVC binds a parameter) or from Boot (which converters were registered by default), and reach for the lowest level of override that fixes it: a property, then a customizer, then your own bean. Avoid `@EnableWebMvc` inside Boot apps unless you truly want to own all of MVC. The next lesson builds a Boot application from start.spring.io and walks through every file it generates.
