# Java Configuration with @Configuration

At 9 a.m., a customer submits order `A-104`. The order service accepts it, but the log records the wrong time. The service calls the system clock directly, so a developer trying to reproduce the problem has to wait for the right time or change the machine clock.

The team gives the service a `Clock`, a Java object that supplies the current time. Now a test can pass a clock fixed at a known instant. The production application still needs someone to choose the real clock and pass it to the service. With one entry point, that takes two lines. With several entry points, those lines start to drift.

Instead of putting those decisions in each entry point, the team puts them in an `OrderConfiguration` class. One method chooses the production clock. Another declares that the order service needs a clock. `OrderService` itself imports nothing from Spring.

The team gives that class to an `ApplicationContext`, the Spring object that builds and manages a set of application objects. An object managed this way is called a *bean*. The test still constructs `OrderService` directly with its fixed clock; only the production assembly moves into Spring.

**Java configuration is the practice of using `@Configuration` classes and `@Bean` factory methods to tell Spring which objects to manage and how to assemble them.**

## Put Assembly in One Place

A *dependency* is an object another object needs to do its work. `Clock` is a dependency of `OrderService`. Passing it through the constructor is *constructor injection*: the service says what it needs, and the caller supplies it. That choice keeps the service usable whether the caller is Spring, a test, or a plain `main` method.

A *factory method* is a method that creates or obtains an object for its caller. Mark one with `@Bean`, and Spring treats it as a recipe for a managed object. Mark the containing class with `@Configuration`, and you make its role explicit: this class describes how to assemble part of the application. Neither annotation, by itself, tells a particular context where to find the class. In this lesson, you register it explicitly.

```mermaid
flowchart LR
    Entry["Entry point"] --> Context["ApplicationContext"]
    Config["OrderConfiguration"] --> Context
    Context --> Clock["Clock bean"]
    Context --> Service["OrderService bean"]
    Clock --> Service
```

1. `Entry point` creates the `ApplicationContext` and asks it for the object it needs to start work.
2. `OrderConfiguration` supplies the `ApplicationContext` with two factory methods.
3. `ApplicationContext` calls one method to obtain the `Clock bean`.
4. `ApplicationContext` calls the other method to obtain the `OrderService bean`.
5. `Clock bean` goes into `OrderService bean` through its constructor. The service uses the clock but does not choose which one to use.

### `@Bean` Versus `@Component`

`@Component` marks a **class** as a candidate for *component scanning*, which is how Spring searches a package for classes to register. If you own a class and Spring can build it from its constructor, marking it as a component can save you from writing a separate factory method. The next lesson covers how to set up that search.

`@Bean` marks a **method** whose return value Spring should manage. Use it when you want to show which constructor or factory to call, when the object comes from a third-party library, or when you're selecting a particular implementation. `Clock.systemUTC()` is a good example: the choice belongs to your application, and you cannot put `@Component` on the JDK's `Clock` class.

Both routes produce beans. The distinction is where the creation instructions live. If you register a class by scanning it **and** declare a factory method for the same type, Spring doesn't deduplicate them by type. Distinct names can leave you with two candidates for a dependency that was supposed to have one. Pick one registration route unless you intend to manage two objects.

### What Java Configuration Replaces

An XML bean file describes objects and references using XML elements. In Java configuration, the `@Bean` method takes the place of a bean declaration, and the method parameter expresses the dependency that XML might name in a constructor argument. You get Java's type checking for constructor calls and IDE navigation from the factory to the implementation. The compiler still cannot tell you whether the context will have exactly one candidate for a dependency at startup.

Java configuration replaces the *job* of an XML bean file; it doesn't remove XML support. You can move one group of beans at a time. It also doesn't replace `application.yml`: use Java to decide how to build an object, and external configuration for values that change across deployments.

**Key points**
- Use `@Bean` when the creation decision belongs in an explicit factory method.
- Use `@Component` when you want scanning to register a class you own.
- Java configuration replaces XML bean declarations, not external application settings.

## Build the Order Service

This example needs Spring Framework's `spring-context` module. Put each public class in its own file under `com.example.orders`. No Spring Boot application or web server is required: the example opens a context, prints one receipt, and closes the context.

```java
package com.example.orders;

import java.time.Clock;
import java.util.Objects;

public final class OrderService {
    private final Clock clock;

    public OrderService(Clock clock) {
        this.clock = Objects.requireNonNull(clock, "clock");
    }

    public String accept(String orderId) {
        return orderId + " accepted at " + clock.instant();
    }
}
```

The service reads the clock when it accepts an order, not when the service is built. That distinction matters: a service that stores the startup timestamp instead of the clock would report the same acceptance time for every order. The service is also `final` on purpose. Making the service a bean does not, on its own, require Spring to subclass it.

```java
package com.example.orders;

import java.time.Clock;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class OrderConfiguration {
    @Bean
    public Clock orderClock() {
        return Clock.systemUTC();
    }

    @Bean
    public OrderService orderService(Clock orderClock) {
        return new OrderService(orderClock); // Use the Clock supplied by Spring.
    }
}
```

By default, the method name becomes the bean name. Here the names are `orderClock` and `orderService`. The `Clock` parameter tells Spring what type of object to supply. There is exactly one `Clock` bean in this context, so the parameter could be renamed to `clock` and still resolve. Don't read `Clock orderClock` as a Java call to the method named `orderClock`.

A *proxy* is a substitute object that can intercept a call before it reaches the original implementation. `proxyBeanMethods = false` tells Spring not to generate the special configuration subclass that intercepts calls between `@Bean` methods. It works here because `orderService` gets its dependency as an argument. It never calls `orderClock()` itself.

```java
package com.example.orders;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class OrdersApplication {
    public static void main(String[] args) {
        try (var context =
                     new AnnotationConfigApplicationContext(OrderConfiguration.class)) {
            OrderService orderService = context.getBean(OrderService.class);
            System.out.println(orderService.accept("A-104"));
        }
    }
}
```

```mermaid
sequenceDiagram
    participant App as App
    participant Ctx as Context
    participant Cfg as Config
    participant Svc as Service
    App->>Ctx: Register config and refresh
    Ctx->>Cfg: Call orderClock
    Cfg-->>Ctx: Return UTC clock
    Ctx->>Cfg: Call orderService with clock
    Cfg->>Svc: Construct with clock
    Svc-->>Cfg: Return service
    Cfg-->>Ctx: Return service instance
    Ctx-->>App: Constructor returns
    App->>Ctx: Look up OrderService
    Ctx-->>App: Return existing service
    App->>Svc: Accept A-104
    Svc-->>App: Return timed receipt
    App->>Ctx: Close context
```

1. `App` gives `Context` the configuration class. The constructor registers it and refreshes the context, which prepares the context for use.
2. `Context` calls `Config.orderClock()` to obtain the dependency. The clock must be available before Spring can call the service factory, regardless of source declaration order.
3. `Config` returns a UTC clock to `Context`, which manages the result.
4. `Context` passes that clock to `Config.orderService(...)`.
5. `Config` constructs `Service` with the clock. The service now has what it needs to accept an order.
6. `Service` construction finishes and hands the instance back to `Config`.
7. `Config` returns the service to `Context`, which finishes preparing it and keeps the resulting managed instance.
8. The `Context` constructor returns to `App` after refresh completes. A startup error instead prevents execution from reaching the lookup.
9. `App` asks `Context` for the bean of type `OrderService`.
10. `Context` supplies the existing `Service`, rather than calling the factory method again.
11. `App` calls `Service.accept("A-104")`, which reads the current time from the injected clock.
12. `Service` returns the receipt to `App`, which prints it.
13. `App` closes `Context` when the `try` block exits, allowing Spring to shut down the objects it manages.

You'll see a line such as `A-104 accepted at 2026-12-01T09:00:00Z`, with the instant from the clock at the time of the call. Keep `getBean` at this boundary: the entry point needs a starting object, but application services should receive their collaborators in their constructors rather than look them up in the context.

**Key points**
- Read each `@Bean` method as a recipe: parameters are inputs, and the return value is the product.
- Prefer factory method parameters to calls between factory methods.
- Get your starting object from the context; give the rest of the application explicit dependencies.

## Under the Hood

There are two things to keep separate: the recipe and the object. Spring represents a recipe with a `BeanDefinition`, a record of how to create and manage a bean. The `BeanFactory` is the part of the context that uses those definitions to find and create objects. A *singleton* is the default scope, or sharing rule: Spring keeps one managed instance per bean definition in that factory, not one instance per JVM or per Java class.

```mermaid
sequenceDiagram
    participant App as App
    participant Ctx as Context
    participant Proc as Config processor
    participant Fac as Bean factory
    participant Cfg as Config
    App->>Ctx: Construct with config class
    Ctx->>Fac: Register config definition
    Ctx->>Proc: Process configuration
    Proc->>Fac: Register factory recipes
    Ctx->>Fac: Pre-instantiate singletons
    Fac->>Cfg: Invoke orderClock
    Cfg-->>Fac: Return clock
    Fac->>Cfg: Invoke orderService with clock
    Cfg-->>Fac: Return service
    Fac-->>Ctx: Finish singleton creation
    Ctx-->>App: Return refreshed context
    App->>Ctx: Get OrderService
    Ctx->>Fac: Resolve service by type
    Fac-->>Ctx: Return cached service
    Ctx-->>App: Return service
```

1. `App` constructs `Context`, an `AnnotationConfigApplicationContext`. Its superclass, `GenericApplicationContext`, creates the `DefaultListableBeanFactory` during construction. That is the `Bean factory` in the diagram.
2. `Context` uses `AnnotatedBeanDefinitionReader` to register `OrderConfiguration` with `Bean factory`. At this point the configuration is a definition, not yet an instance. The reader also arranges for Spring's annotation-processing infrastructure to be registered.
3. During `refresh()`, `Context` runs the early processing phase. `Config processor`, a `ConfigurationClassPostProcessor`, examines the registered configuration before ordinary application beans are built.
4. `Config processor` uses `ConfigurationClassParser` to identify the `@Bean` methods and `ConfigurationClassBeanDefinitionReader` to register their recipes with `Bean factory`. The recipes identify the configuration bean and the factory methods. They don't hold the clock or service instances yet.
5. After registering the processors that can participate in bean creation, `Context` reaches `finishBeanFactoryInitialization`. It tells `Bean factory` to pre-instantiate non-lazy singletons. Spring creates the `Config` instance by the time it needs to invoke its first instance factory method.
6. `Bean factory` invokes `Config.orderClock()`. That method has no arguments for Spring to resolve.
7. `Config` returns the clock. `Bean factory` finishes its creation work and keeps the clock in the singleton registry so references to that bean can share it.
8. To build the service, `Bean factory` resolves the `Clock` argument and invokes `Config.orderService(...)` with that managed clock.
9. `Config` returns the service. `Bean factory` finishes its creation work and adds the managed service to the singleton registry.
10. `Bean factory` finishes creating the eager singletons and returns control to `Context`. If a dependency can't be resolved, this phase can fail instead of producing a partially usable application.
11. `Context` finishes refreshing and returns to `App`. The diagram shows this example's two factory calls, not a promise about the order of unrelated methods.
12. `App` asks `Context` for `OrderService` by type.
13. `Context` delegates the lookup to `Bean factory`, which uses its registered type information to select the matching bean.
14. `Bean factory` retrieves the already-created service from its singleton registry and returns it to `Context`.
15. `Context` returns that service to `App`. Neither the configuration method nor the service constructor runs a second time.

### Why the Phases Are Separate

`AbstractApplicationContext.refresh()` first obtains a bean factory. The method name `obtainFreshBeanFactory` can suggest that a new one is allocated here. In this context, it isn't: `GenericApplicationContext` supplies the factory it already created in its constructor. Definitions registered before refresh are therefore available to the configuration processor during refresh.

The definitions live in a map keyed by bean name in `DefaultListableBeanFactory`. Keeping recipes separate from instances lets Spring discover more recipes before it needs to satisfy the dependencies. If a configuration class asks Spring to scan a package, `ClassPathBeanDefinitionScanner` registers the components it finds. `ConfigurationClassBeanDefinitionReader` handles the configuration-class model and its `@Bean` methods; it isn't the registrar for those scanned components.

The distinction also lets Spring change how application objects are created before any of those objects exist. `ConfigurationClassPostProcessor` can arrange for a default `@Configuration` class to be enhanced with a generated subclass. A call from one `@Bean` method to another can then go through the bean factory. For this example the option is off, so the service obtains its dependency exclusively through parameter resolution. That is easier to trace and doesn't rely on an intercepted Java call.

### What Resolves the Method Argument

The creation path goes through `createBean` and `doCreateBean` in `AbstractAutowireCapableBeanFactory`. For the factory-method path, Spring delegates method selection and argument handling to `ConstructorResolver.instantiateUsingFactoryMethod`. It resolves the `Clock` dependency through the bean factory and invokes the factory method with the resulting object. If creation of `orderService` is requested before `orderClock` has been created, resolving the argument can create the clock first. The dependency determines that order; moving methods around in the file is not a startup-order mechanism.

Returning from `orderService(...)` is not always the end of creation. A `BeanPostProcessor` is an object Spring calls around bean initialization; it can, for example, return a wrapper instead of the original instance. A *lifecycle callback* is a hook invoked when a bean reaches a particular phase. If a bean has a `jakarta.annotation.PostConstruct` method and the common-annotation processor is registered, `CommonAnnotationBeanPostProcessor` invokes it after injection and before `afterPropertiesSet`, the initialization callback on `InitializingBean`. The singleton registry then exposes the finished result of the creation path. The example has no such callback or wrapper.

The registry is a separate data structure from the definitions map. In this synchronous example, configuration processing and eager creation run on the thread that calls the context constructor, the `main` thread. Looking up the service later reads the existing instance. In a server, many request threads can call that same object. The factory's coordination of instance creation doesn't make the object's methods safe to call concurrently.

### See It Yourself

Set a breakpoint on `ConfigurationClassBeanDefinitionReader.loadBeanDefinitions` and another on `ConstructorResolver.instantiateUsingFactoryMethod`. Run `OrdersApplication`. At the first stop, look for bean definitions being registered, not a `Clock` being constructed. At the second stop, follow the factory calls for `orderClock` and `orderService`; you may also see infrastructure beans on that path. Finally, set a breakpoint inside `accept`. The two factory methods have already run when you reach it. Call `context.getBean(OrderService.class)` again in the debugger and check that you get the same reference without hitting the order factory again.

**Key points**
- Registration adds definitions; creation turns definitions into managed instances.
- Spring resolves factory method parameters before invoking the method.
- A second lookup of an eager singleton retrieves the existing managed object.

## Keep Startup Predictable

The most common mistake with `proxyBeanMethods = false` is treating a direct method call as a dependency lookup. It is just a Java call. If that method creates a new object on every invocation, a consuming bean can get an object that is not the managed bean you intended it to use. A clock is a poor way to observe this by identity because a JDK clock factory need not allocate a fresh clock for each call. Use a resource that demonstrably creates a new instance.

Suppose accepted order IDs go into a `BlockingQueue`, a thread-safe handoff that a worker can read. A `LinkedBlockingQueue` built with capacity `256` can hold at most 256 waiting IDs. An ingress object offers IDs to the queue without waiting. A `false` result means the queue is full and the caller must decide what to do; it doesn't mean the order was accepted. This example shows only the handoff, not a worker.

```java
package com.example.orders;

import java.util.Objects;
import java.util.concurrent.BlockingQueue;

public final class OrderIngress {
    private final BlockingQueue<String> queue;

    public OrderIngress(BlockingQueue<String> queue) {
        this.queue = Objects.requireNonNull(queue, "queue");
    }

    public boolean submit(String orderId) {
        return queue.offer(orderId);
    }
}
```

```java
package com.example.orders;

import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class SplitQueueConfiguration {
    @Bean
    public BlockingQueue<String> ordersQueue() {
        return new LinkedBlockingQueue<>(256);
    }

    @Bean
    public OrderIngress orderIngress() {
        return new OrderIngress(ordersQueue()); // Wrong: creates another queue.
    }
}
```

```java
package com.example.orders;

import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class SharedQueueConfiguration {
    @Bean
    public BlockingQueue<String> ordersQueue() {
        return new LinkedBlockingQueue<>(256);
    }

    @Bean
    public OrderIngress orderIngress(BlockingQueue<String> ordersQueue) {
        return new OrderIngress(ordersQueue); // Right: use the managed queue.
    }
}
```

```mermaid
flowchart TD
    Submit["OrderIngress submits an ID"] --> Wired{"How was its queue supplied?"}
    Wired -->|Direct method call| Private["Separate queue"]
    Wired -->|Factory method parameter| Shared["Managed queue"]
    Private --> Idle["Worker watches an empty queue"]
    Shared --> Read["Worker can read the ID"]
```

1. `OrderIngress submits an ID` by offering it to the queue stored in its constructor.
2. `How was its queue supplied?` distinguishes the two wiring choices made at startup, not a decision that happens on each submission.
3. With `Direct method call`, Spring's special method interception is disabled, so the call executes the factory body again and constructs a `Separate queue`.
4. `Worker watches an empty queue` because a worker wired to the managed queue cannot see IDs in the separate one. The initial offers can succeed, but without a consumer the separate queue fills and subsequent offers return `false`.
5. With `Factory method parameter`, Spring supplies the `Managed queue` that the worker would also receive.
6. `Worker can read the ID` once it has been offered successfully. The shared queue can still fill if the worker falls behind; the corrected wiring makes capacity meaningful, not unlimited.

To observe the difference without writing a worker, start one configuration at a time. Submit `"A-104"` through the `OrderIngress` bean and inspect the bean named `ordersQueue`. In the split context, the submission returns `true` and the managed queue is empty. In the shared context, the submission returns `true` and `peek()` on the managed queue returns `"A-104"`.

### When the Default Interception Helps

With plain `@Configuration`, `proxyBeanMethods` defaults to `true`. On a Spring-managed configuration instance enhanced in that mode, a call to another eligible `@Bean` method can be intercepted and resolved through the bean factory. That is why direct calls in existing configurations may be intentional. The same call on a configuration instance you construct with `new` is not intercepted. If you turn the option off, review and convert those calls before shipping the change.

Interception works by subclassing, so a configuration class that needs this enhancement cannot be `final`, and the instance factory methods that need interception must be overridable. The benefit is that the existing call style can respect Spring's sharing rules. The costs are an extra generated class and behavior that changes depending on who constructed the configuration instance. When writing new configuration with explicit parameters, there is no inter-method call to intercept.

### Keep Work Out of the Factory

A factory method runs at creation time. If it opens a slow network connection during refresh, it puts that wait on the startup path. If it downloads a large data set, each new application instance may repeat the work just as traffic causes you to scale out. Conversely, making an essential bean *lazy*, meaning it's not created until needed, can move the same latency or failure onto a request. Use a deliberate startup check with a timeout when failure should prevent the application from serving. Otherwise, construct the object in the factory and let a clearly owned runtime operation do the remote work.

**Key points**
- With method interception disabled, direct factory calls execute ordinary Java code.
- A bean can be correctly constructed but wired to the wrong instance.
- Factory work consumes startup time, or first-use time if creation is deferred.

## What Java Configuration Is NOT

```mermaid
flowchart LR
    Design["A decision to make"] --> Wiring["Object assembly"]
    Design --> Values["Deployment values"]
    Design --> Behavior["Work during a request"]
    Wiring --> Config["Java configuration"]
    Values --> External["External settings"]
    Behavior --> Service["Application service"]
```

1. `A decision to make` starts with a question: are you choosing an object, supplying a value, or implementing behavior?
2. `Object assembly` covers which objects to create and what each needs.
3. `Deployment values` are inputs that can change across environments without changing the Java source.
4. `Work during a request` is what the application does when asked to perform an operation.
5. Put `Object assembly` in `Java configuration` when a named factory makes that choice clear.
6. Put `Deployment values` in `External settings` and pass them to the assembly code that needs them.
7. Put `Work during a request` in an `Application service` so it runs for the request rather than when the context starts.

### Not the End of XML Support

Java configuration is a replacement option, not a requirement to rewrite an older application in one release. If an XML file still owns some beans, you can import that file from a Java configuration class. This example expects `legacy-orders.xml` on the runtime classpath, the set of locations from which Java can load application classes and resources.

```java
package com.example.orders;

import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.ImportResource;

@Configuration(proxyBeanMethods = false)
@ImportResource("classpath:legacy-orders.xml")
public class LegacyOrdersBridge {
}
```

Register `LegacyOrdersBridge` only while that XML resource exists and is still needed. For each bean you migrate, remove the old declaration when you activate its replacement. Running two competing definitions is not a safe way to compare XML and Java wiring.

### Not a Place for Deployment Values

Choosing `Clock.systemUTC()` can be an intentional design choice: order timestamps should represent the same timeline across deployments. Choosing a queue capacity is different if operators need to tune it under load. The `256` in the sample keeps the wiring example self-contained. In a Spring Boot application, a tunable value belongs in external settings such as `application.yml`, with a default and validation appropriate for the application. Moving it into YAML doesn't create the queue. Your factory still needs to receive and use the value.

### Not a Place for Request Logic

`OrderConfiguration` supplies a clock. `OrderService.accept` uses it. Putting `clock.instant()` in the factory and passing the result to the service would capture an instant at startup. The application could still start and return plausible-looking receipts, but they would all use the same time. Place the time read at the point where its meaning is clear: an order has just been accepted.

**Key points**
- XML and Java configuration can coexist during a migration.
- Keep assembly choices in Java and deployment-specific values outside it.
- Construct a dependency at startup; use it when the operation happens.

## Putting It All Together

You can verify the design at two different boundaries. First, check the service directly with a fixed clock. That answers, “Does the service use the clock I gave it?” Second, open a context with `OrderConfiguration`. That answers, “Can Spring assemble the production objects?” Neither check substitutes for the other: a plain Java test cannot detect an absent bean definition, and a successful refresh cannot prove the receipt contains the right instant.

```mermaid
flowchart LR
    Fixed["Fixed clock"] --> Direct["Directly constructed OrderService"]
    Direct --> Receipt["Predictable receipt"]
    Config["OrderConfiguration"] --> Context["Refreshed context"]
    Context --> Managed["Managed OrderService"]
    Managed --> Lookup["Same instance on second lookup"]
```

1. `Fixed clock` supplies one known instant without waiting for the system clock.
2. `Directly constructed OrderService` receives that clock through the same constructor used in production.
3. `Predictable receipt` lets you check the complete string, including its timestamp.
4. `OrderConfiguration` supplies the production recipes to a separate context.
5. `Refreshed context` shows that Spring could register the recipes and satisfy the clock dependency.
6. `Managed OrderService` is the resulting bean retrieved by type.
7. `Same instance on second lookup` confirms the sharing behavior of this bean in this context, not across all contexts.

```java
package com.example.orders;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class OrderConfigurationCheck {
    public static void main(String[] args) {
        Instant instant = Instant.parse("2026-12-01T09:00:00Z");
        Clock fixedClock = Clock.fixed(instant, ZoneOffset.UTC);

        String receipt = new OrderService(fixedClock).accept("A-104");
        if (!receipt.equals("A-104 accepted at 2026-12-01T09:00:00Z")) {
            throw new AssertionError("Unexpected receipt: " + receipt);
        }

        try (var context =
                     new AnnotationConfigApplicationContext(OrderConfiguration.class)) {
            OrderService firstLookup = context.getBean(OrderService.class);
            OrderService secondLookup = context.getBean(OrderService.class);
            if (firstLookup != secondLookup) {
                throw new AssertionError("Expected the same managed service");
            }
        }
    }
}
```

The check needs no test library and reports a failure by throwing `AssertionError`. The identity comparison is intentional: two objects can compare equal and still be different instances. Here the question is whether this context handed both callers the same bean.

You now have a practical decision rule. If you own a straightforward class and the application already scans for it, `@Component` can be enough. If creation needs a library factory, a deliberate implementation choice, or an explicit connection between objects, write a `@Bean` method. Put that method in a configuration class, take dependencies as parameters, and keep the returned object usable without Spring wherever practical. When wiring breaks, debug definition registration and argument resolution before debugging service behavior.

**Key points**
- Test service behavior with explicit dependencies and test production wiring with a context.
- Prefer factory method parameters when one bean depends on another.
- Keep the service responsible for orders and the configuration responsible for assembly.
