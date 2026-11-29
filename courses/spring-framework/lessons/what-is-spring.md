# What is Spring?

An order service rarely works alone. It may need a payment gateway, a pricing policy, an inventory client, and a database connection. Each dependency may have dependencies of its own.

Without a framework, application code or hand-written factories must construct those objects, pass them to one another, and decide when shared resources are ready. As the application grows, setup code can become harder to change than the business rules.

Spring moves much of that setup into a container. You describe the application’s components and their dependencies; the container creates and connects them. Your business classes can focus on what they do rather than on how to find their collaborators.

The word “Spring” can also mean Spring Boot or the wider set of Spring projects. They fit together, but they are not the same thing. This lesson focuses on the framework and its role.

**Spring Framework is a set of Java libraries centered on a container that creates and connects application objects and provides common infrastructure around them.**

## The problem Spring solves

Imagine that `OrderService` constructs its own `PaymentGateway` and `InventoryClient`. It now knows how those collaborators are created as well as how to use them. If the application needs a test gateway, a different inventory endpoint, or a shared connection pool, those construction details can spread through the code.

A container gives that responsibility a single home. Application components declare their needs, and Spring supplies matching objects. In Spring terminology, an object managed by the container is a **bean**. A component does not need to be a special kind of Java object to become a bean; configuration tells Spring which objects to manage.

```mermaid
flowchart LR
    A["OrderService creates collaborators"] --> B["Construction details spread through application"]
    C["Spring configuration describes components"] --> D["Spring container creates and connects beans"]
    D --> E["OrderService receives its collaborators"]
```

The diagram contrasts application code managing construction itself with a container managing object creation and connection.

This arrangement is useful when components have dependencies, shared resources, or configuration that varies between environments. It also makes dependencies visible: a constructor can state what a class requires. You can then create that class directly in a small unit test, without starting a Spring context.

Spring does not make design decisions for you. You still decide which components belong together, what interfaces they should use, and where application boundaries lie. The framework provides mechanisms for assembling and supporting that design.

## What people mean by “Spring”

**Spring Framework** is the foundation. Its core container supports bean creation and dependency injection. Other parts of the framework provide features such as aspect-oriented programming, transaction support, data-access integration, and web frameworks including Spring MVC and WebFlux.

**Spring Boot** builds on Spring Framework. It provides auto-configuration, starter dependencies, and convenient application startup. When you include an appropriate web starter, Boot can configure an embedded server. Boot does not replace the framework’s container; it reduces the amount of setup you need to write.

The **Spring portfolio** contains projects that work with the framework and often with Boot. Spring Security handles application security; Spring Data provides data-access projects; Spring Cloud provides distributed-systems tooling. These are separate projects, not all parts of Spring Framework.

```mermaid
flowchart LR
    A["Spring Framework"] --> B["Spring Boot"]
    A --> C["Spring Security"]
    A --> D["Spring Data"]
    A --> E["Spring Cloud"]
    B --> F["Application setup and auto-configuration"]
```

This map shows Spring Framework as a foundation, with Boot and other Spring projects building on or integrating with it.

For the versions used in this course, the baseline is Java 25, Spring Framework 7.1, and Spring Boot 4.2.0. Framework 7 uses Jakarta EE 11 APIs where those APIs apply, so enterprise imports use `jakarta.*`, not the older `javax.*` packages. You can use Spring Framework without Boot; the small example below does exactly that.

## The container at runtime

A Spring application starts by giving the container configuration. That configuration can declare beans with `@Bean` methods, identify components for scanning, or use other supported configuration mechanisms. Spring turns the configuration into bean definitions, which describe how to create and manage those beans.

When the context is refreshed, Spring creates the singleton beans that are not configured for lazy initialization and resolves their dependencies. A bean’s scope affects whether Spring reuses an instance or creates instances as they are requested. For a beginner’s mental model, think of the default singleton bean as one instance per application context.

```mermaid
sequenceDiagram
    participant Main
    participant Context as Spring application context
    participant Config as Configuration
    participant Service as GreetingService
    Main->>Context: Create context from configuration
    Context->>Config: Read bean definitions
    Context->>Config: Create TimeSource bean
    Config-->>Context: Return TimeSource
    Context->>Config: Create GreetingService with TimeSource
    Config->>Service: Call constructor
    Config-->>Context: Return service bean
    Main->>Context: Request GreetingService
    Context-->>Main: Return managed service
```

The sequence shows the container building the dependencies before application code requests and uses the service.

Some framework features add behavior around selected beans. For example, Spring’s transaction and aspect-oriented support can use proxies to intercept calls and apply behavior. Spring does not wrap every bean automatically, and not every feature works in every calling situation; the relevant configuration and proxy rules matter. Those details belong to later lessons.

## A small Spring application

This example uses Spring Framework directly. Add `spring-context` from Spring Framework 7.1 to the project’s dependencies. The service has no Spring imports; Spring configuration supplies its `TimeSource`.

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
        int hour = timeSource.now().getHour();
        String part = hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening";
        return "Good " + part + ", " + name + "!";
    }
}
```

The constructor makes the dependency explicit. The class neither searches for a `TimeSource` nor creates one. That keeps it usable outside Spring too.

```java
package com.example.intro;

import java.time.LocalTime;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AppConfig {

    @Bean
    public TimeSource timeSource() {
        return () -> LocalTime.of(9, 0);
    }

    @Bean
    public GreetingService greetingService(TimeSource timeSource) {
        return new GreetingService(timeSource);
    }
}
```

Each `@Bean` method declares a bean. When creating `GreetingService`, Spring resolves the method parameter from the `TimeSource` bean and passes it to the constructor. The fixed time makes the example’s result predictable.

```java
package com.example.intro;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class Main {

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(AppConfig.class)) {
            GreetingService service = context.getBean(GreetingService.class);
            System.out.println(service.greet("Ada"));
        }
    }
}
```

The context is created from `AppConfig`, refreshed, and closed by the try-with-resources block. Closing it lets Spring run applicable destruction callbacks. The program prints `Good morning, Ada!`.

You can also test the service without creating a context:

```java
package com.example.intro;

import java.time.LocalTime;

public class GreetingServiceCheck {

    public static void main(String[] args) {
        GreetingService service = new GreetingService(() -> LocalTime.of(9, 0));
        System.out.println(service.greet("Ada"));
    }
}
```

This is not a test framework example; it simply illustrates that the service can be constructed with an ordinary Java expression. Later lessons cover how Spring configures and tests larger applications.

## What Spring Is NOT

### Not the same thing as Spring Boot

Spring Framework supplies the container and framework features. Boot uses them and adds conventions and automatic setup. Many developers meet Spring through Boot, but they are separate projects with separate responsibilities.

### Not an application server

Spring Framework does not require a large Java application server to manage its objects. A Boot application can run with an embedded server when configured with a web starter, and a Spring web application can also be deployed to a compatible servlet container. The choice depends on the application and deployment model.

### Not magic

Annotations and configuration are processed by ordinary framework code. A bean is created because configuration registers it; dependency injection succeeds because Spring can resolve a matching bean. When behavior is surprising, there is a concrete configuration rule or framework mechanism to inspect.

## Putting It All Together

Spring helps with a recurring application problem: many objects need to collaborate, and their creation and configuration should not be scattered through business code. The container manages beans and supplies their declared dependencies. Framework features can add common infrastructure, while your classes can remain ordinary Java.

Keep the names distinct: Spring Framework is the foundation, Spring Boot streamlines application setup, and the Spring portfolio contains other projects that integrate with them. In this course, the next lessons examine the problem in more detail and then explain how inversion of control and dependency injection work.
