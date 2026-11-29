# Your First Spring Application

A small console program starts with one job: print a greeting. In the first version, `main` creates a greeting service, passes it to a printer, and calls `print()`. That is simple until another class needs to be added to the chain.

For a test, you want a different greeting. Later, the printer may need a logger or another collaborator. If `main` constructs every object, it becomes the place where each change to the application’s wiring must be handled.

With Spring, the classes still do the work, but the container creates the objects and connects them. Each class declares what it needs, usually through a constructor, and the application starts by asking Spring for the top-level object.

This lesson builds that console application with plain Spring Framework. It uses `AnnotationConfigApplicationContext` and component scanning; it does not require Spring Boot. The only Spring dependency needed for these examples is `spring-context`.

**A Spring application delegates object creation and wiring to a container, while its classes declare the dependencies they need.**

## The Problem: Who Creates the Objects?

Here is the manual version. It works, but `main` knows the concrete classes involved and the order in which to construct them.

```java
package com.example.ioc;

import com.example.ioc.greeting.ConsoleGreetingService;
import com.example.ioc.greeting.GreetingPrinter;

public class ManualGreetingApplication {

    public static void main(String[] args) {
        var printer = new GreetingPrinter(new ConsoleGreetingService());
        printer.print();
    }
}
```

```mermaid
flowchart TD
    A["main method"] --> B["new ConsoleGreetingService()"] --> C["new GreetingPrinter(service)"] --> D["printer.print()"]
```

This diagram shows how the entry point builds the object chain itself. As the chain grows, more construction and wiring decisions accumulate in `main`.

Manual construction is not inherently wrong. You will still use `new` for ordinary objects that do not need to be managed by Spring. The distinction is whether an object should participate in container-managed behavior. For example, Spring applies configured transaction or AOP infrastructure to beans; an object created directly with `new` does not receive that container-applied behavior.

## Declaring Components and Injecting Through the Constructor

Start with an interface for the greeting. The printer can depend on that contract instead of knowing which class supplies the text.

```java
package com.example.ioc.greeting;

public interface GreetingService {
    String getGreeting();
}
```

The implementation is a regular Java class. `@Component` marks it as a candidate for component scanning, which you will enable in the configuration.

```java
package com.example.ioc.greeting;

import org.springframework.stereotype.Component;

@Component
public class ConsoleGreetingService implements GreetingService {

    @Override
    public String getGreeting() {
        return "Hello from Spring!";
    }
}
```

The printer declares its dependency in its constructor. This is constructor injection: the object cannot be constructed without a `GreetingService`.

```java
package com.example.ioc.greeting;

import org.springframework.stereotype.Component;

@Component
public class GreetingPrinter {

    private final GreetingService greetingService;

    public GreetingPrinter(GreetingService greetingService) {
        this.greetingService = greetingService;
    }

    public void print() {
        System.out.println(greetingService.getGreeting());
    }
}
```

The `final` field keeps the reference fixed after construction. Depending on an interface makes it easier to provide another implementation, such as a test fake. Because this class has a single constructor, Spring can use it without an `@Autowired` annotation.

Now tell Spring which package to scan. The package name is deliberately narrow: it contains the greeting components but not the application entry point or unrelated packages.

```java
package com.example.ioc.config;

import org.springframework.context.annotation.ComponentScan;
import org.springframework.context.annotation.Configuration;

@Configuration
@ComponentScan(basePackages = "com.example.ioc.greeting")
public class AppConfig {
}
```

Finally, create the context and retrieve the object the application needs. The context is closed at the end of the `try` block.

```java
package com.example.ioc;

import com.example.ioc.config.AppConfig;
import com.example.ioc.greeting.GreetingPrinter;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class Application {

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(AppConfig.class)) {
            context.getBean(GreetingPrinter.class).print();
        }
    }
}
```

Run the application and it prints `Hello from Spring!`. The entry point asks for a `GreetingPrinter`; the container resolves its constructor parameter and supplies the matching `GreetingService` bean. The wiring is still real, but the entry point no longer spells out each construction step.

## What Happens Inside the Container at Startup

Passing `AppConfig.class` to `AnnotationConfigApplicationContext` registers the configuration and refreshes the context. During refresh, Spring processes the configuration, finds the components, and registers bean definitions. It then prepares its bean post-processors and creates non-lazy singleton beans by default.

A `BeanDefinition` is metadata describing how Spring should create and manage a bean. It can describe the bean class, scope, dependencies, and lifecycle settings; the specific metadata depends on how the bean was configured. A bean definition is not the bean instance itself.

When Spring creates `GreetingPrinter`, it sees a constructor parameter of type `GreetingService`. There is one matching component, so Spring creates `ConsoleGreetingService` first and passes it to the printer’s constructor. Initialization processing then runs before the finished bean is made available. This includes applicable bean post-processors and configured initialization callbacks.

```mermaid
sequenceDiagram
    participant App as Application
    participant Ctx as AnnotationConfigApplicationContext
    participant Factory as BeanFactory
    App->>Ctx: create context with AppConfig
    Ctx->>Factory: process configuration and register definitions
    Ctx->>Factory: refresh and create eager singletons
    Factory->>Factory: create ConsoleGreetingService
    Factory->>Factory: create GreetingPrinter with that service
    Factory->>Factory: apply post-processors and initialization
    App->>Ctx: getBean(GreetingPrinter.class)
    Ctx-->>App: return managed instance
```

The sequence shows why the example’s beans are ready before `getBean` is called: the context constructor refreshes the context first. Non-lazy singleton instances are created during that refresh; lazy beans can be created later when requested.

| Phase | What Spring does |
|---|---|
| Configuration | Reads `AppConfig` and processes component scanning |
| Registration | Stores bean definitions for discovered components |
| Creation | Resolves dependencies and constructs non-lazy singletons |
| Initialization | Applies post-processors and configured callbacks |
| Lookup | Returns the managed bean when the application requests it |

The container may return a proxy instead of the underlying instance when configured infrastructure requires one. For this greeting example, there is no such infrastructure, so the printer behaves like an ordinary object.

## Running, Closing, and Production Pitfalls

Closing the context lets Spring run destruction callbacks for beans that define them and release resources those beans manage. Examples include a bean’s configured destroy method or, when the Jakarta Annotations API is available, a method marked with `jakarta.annotation.PreDestroy`. Closing the context does not automatically close every object in the JVM; the object must be managed by Spring and expose or be configured with an appropriate cleanup mechanism.

The try-with-resources pattern is a clear fit for a short-lived console program. In a long-running application, keep the context available for the application’s lifetime and close it during shutdown. `registerShutdownHook()` can arrange for closure during normal JVM shutdown, but it is not a substitute for explicit cleanup in tests.

```mermaid
stateDiagram-v2
    [*] --> Configured
    Configured --> Refreshed: context refreshes
    Refreshed --> Running: application uses beans
    Running --> Closed: context closes
    Closed --> [*]
```

The diagram shows the context’s basic lifecycle: creation and refresh prepare it for use, and closing it triggers managed cleanup.

A few practical mistakes are easy to avoid:

- **Constructing managed objects manually.** If application code uses `new GreetingPrinter(...)`, Spring did not create that printer and will not apply container-managed processing to it. Keep direct construction at the application boundary for objects that are not intended to be Spring beans.
- **Using the context as a service locator.** Calling `context.getBean(...)` inside business classes hides their dependencies and couples them to Spring. Keep container lookups at the application boundary and pass collaborators through constructors.
- **Scanning the wrong package.** A scan that is too narrow can miss components, leading to an unsatisfied dependency when the context starts. A scan that is too broad can pick up components you did not intend to include. Choose a base package that matches the application’s component layout.

## What Your First Spring Application Is NOT

### It Is Not a Complete Spring Boot Application

This example uses Spring Framework directly. It starts an `AnnotationConfigApplicationContext` and supplies a configuration class itself. Spring Boot adds conventions and application startup support, but that is not needed to learn how a container creates and wires a few beans.

### It Is Not a Guarantee That Every Bean Is Created Immediately

By default, an `ApplicationContext` creates non-lazy singleton beans during refresh. A lazy bean may be created only when first requested, and other configuration choices can affect when beans are created. In this example, the two components are ordinary non-lazy singletons, so their creation happens during startup.

### It Is Not Automatic Constructor Selection for Every Class

A class with one constructor is straightforward: Spring can use that constructor without `@Autowired`. If a class has multiple constructors, do not assume Spring will choose the one you intended. Mark the appropriate constructor according to Spring’s constructor-selection rules, or keep a single constructor for a component. Constructor injection also makes dependencies explicit and allows plain unit tests to instantiate a class with a fake collaborator.

## Putting It All Together

The application follows a small set of steps:

- `GreetingService` defines the contract, and `ConsoleGreetingService` provides an implementation marked with `@Component`.
- `GreetingPrinter` declares its dependency through a constructor.
- `AppConfig` enables component scanning for the greeting package.
- `Application` creates and closes the context, then asks it for the top-level `GreetingPrinter` bean.

The important change is not that Spring replaces your classes or their behavior. It takes responsibility for assembling the objects that you choose to make container-managed. Your classes state what they need; the application boundary starts the container and chooses what to run.
