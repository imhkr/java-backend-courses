# Dependency Injection Fundamentals

At 9 a.m., a customer calls to ask whether an order is ready. Your `OrderService` can mark the order ready and send a notice, but it creates an email sender inside its own constructor. To test the order logic, you now have to deal with an email sender you never wanted to run.

The next morning, the warehouse asks to send text messages instead. The order logic hasn't changed, but you still have to edit `OrderService`: it owns both the rule for marking an order ready and the choice of how to notify the customer.

Give the service a constructor that accepts a `NoticeSender` instead. The order service still decides *when* to send a notice. Whoever creates the service decides *how* to send it. A test can hand it a list that records notices; the application can hand it an email sender.

You can make those connections yourself with `new`. When many objects need to be connected, Spring can do that work at startup. The constructor stays the same either way, and sending a notice later doesn't require asking Spring for anything.

**Dependency injection means giving an object the collaborators it needs from the outside instead of having the object create or look them up itself.**

## Separate Using a Dependency from Choosing It

A *dependency* is something an object needs to do its job. For `OrderService`, that means an object capable of sending a notice. A *collaborator* is the object that does that work. `NoticeSender` is an interface: it tells the service what operation it can call without telling it how that operation is implemented.

The problem isn't the `new` keyword. The problem is putting `new EmailNoticeSender()` in the part of the program that decides when an order is ready. That decision shouldn't change when the delivery channel changes. Keep `new` where you assemble the application, and keep the order rule in the service.

```mermaid
flowchart LR
    A["Application setup"] -->|"Creates"| B["StdoutNoticeSender"]
    A -->|"Passes sender to constructor"| C["OrderService"]
    C -->|"Calls send through NoticeSender"| B
```
1. `Application setup` creates `StdoutNoticeSender`, which writes notices to standard output so you can run the example locally.
2. `Application setup` passes that sender to the `OrderService` constructor. The service stores the reference rather than choosing an implementation.
3. When an order is ready, `OrderService` calls `send` through the `NoticeSender` interface. That call reaches `StdoutNoticeSender` because it is the object the service received.

The sender's contract is small enough to make the test example easy:

```java
package com.example.orders;

@FunctionalInterface
public interface NoticeSender {
    void send(String message);
}
```

Here is the tightly coupled version. It works, but every caller gets the same sender, and no caller can substitute one without changing the class.

```java
package com.example.orders;

import java.util.Objects;

public final class FixedSenderOrderService {
    private final NoticeSender sender = new StdoutNoticeSender(); // The service chooses the sender.

    public void markReady(String orderId) {
        Objects.requireNonNull(orderId, "orderId");
        sender.send("Order " + orderId + " is ready");
    }
}
```

Put assembly at the edge of the application instead. The production example uses standard output to keep it runnable; the test uses an ordinary list. Neither needs a Spring container.

```java
package com.example.orders;

public final class StdoutNoticeSender implements NoticeSender {
    @Override
    public void send(String message) {
        System.out.println(message);
    }
}
```

```java
package com.example.orders;

import java.util.Objects;

public final class OrderService {
    private final NoticeSender sender;

    public OrderService(NoticeSender sender) {
        this.sender = Objects.requireNonNull(sender, "sender"); // Every instance needs a sender.
    }

    public void markReady(String orderId) {
        Objects.requireNonNull(orderId, "orderId");
        sender.send("Order " + orderId + " is ready");
    }
}
```

```java
package com.example.orders;

import java.util.ArrayList;
import java.util.List;

public final class ManualWiringDemo {
    public static void main(String[] args) {
        var recordedNotices = new ArrayList<String>();
        var serviceUnderTest = new OrderService(recordedNotices::add);

        serviceUnderTest.markReady("A-1042");

        if (!recordedNotices.equals(List.of("Order A-1042 is ready"))) {
            throw new AssertionError(recordedNotices);
        }

        var applicationService = new OrderService(new StdoutNoticeSender());
        applicationService.markReady("A-1042");
    }
}
```

The test checks the exact message without capturing console output. `recordedNotices::add` is a method reference: Java uses it as the implementation of `NoticeSender.send`, discarding the list method's return value. The last line prints `Order A-1042 is ready`.

Use an interface here because the sender is a boundary to something you want to replace. A constructor can also accept a concrete class. Don't create an interface for every dependency just to make the code look like Spring code. Likewise, there's no reason to inject the message string or every short-lived collection a method creates.

**Key points**
- Separate the code that chooses a collaborator from the code that uses it.
- You can use dependency injection without Spring, annotations, or a mocking library.
- An interface is useful at a real substitution boundary; it is not a requirement for injection.

## Choose the Injection Point

An *injection point* is the place where a dependency enters an object. A constructor parameter makes the dependency part of construction. A setter is a method that assigns a value after construction. Field injection means the container assigns the field directly after construction. The choice tells readers when the dependency becomes available and whether it can change.

A Spring *bean* is an object managed by Spring. An *application context* is the Spring container you use to configure and obtain those objects. A *bean definition* is the container's recipe for producing a bean, including information such as its class or factory method. An `@Bean` method is a factory method: Spring registers a recipe for calling it and manages the result.

```mermaid
flowchart TD
    A["Choose an injection point"] -->|"Object cannot work without it"| B["Constructor parameter"]
    A -->|"Object has a useful default"| C["Optional setter"]
    A -->|"Existing class has an injected field"| D["Field injection"]
    B -->|"Reference is set before construction returns"| E["Ready when constructed"]
    C -->|"Spring invokes the method after construction"| F["Updated during population"]
    D -->|"Spring writes the field after construction"| F
```
1. `Choose an injection point` by asking whether the object can be used before it receives the collaborator.
2. Use a `Constructor parameter` for a required collaborator. The constructor can reject a missing value and assign a `final` reference, making the object `Ready when constructed`.
3. An `Optional setter` can replace a useful default. If Spring resolves that setter's dependency, it invokes the method after construction; the object is `Updated during population`.
4. With `Field injection`, Spring writes the value directly after construction. This also leaves the object `Updated during population`, but gives callers no constructor parameter or setter with which to provide the dependency.

### Constructor: Make the Requirement Visible

`OrderService` already declares what it needs. This configuration keeps its code free of Spring annotations. `@Configuration` tells Spring the class supplies bean definitions; `proxyBeanMethods = false` is appropriate because neither factory method calls the other directly.

```java
package com.example.orders;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class OrdersConfiguration {
    @Bean
    NoticeSender noticeSender() {
        return new StdoutNoticeSender();
    }

    @Bean
    OrderService orderService(NoticeSender noticeSender) {
        return new OrderService(noticeSender); // Spring supplies the factory method argument.
    }
}
```

There's a useful distinction here: Spring resolves the `@Bean` method parameter; your Java code then calls the service constructor. If you instead register `OrderService` itself by class, Spring can resolve and invoke its sole constructor without `@Autowired`. Both result in the same dependency being available on construction, but the line that invokes the constructor is different.

### Setter: Give Optional Features a Clear Default

An *audit trail* is a record of actions, separate here from the customer notice. In this example it's an optional diagnostic, not a compliance requirement. The service remains useful without it. `@Autowired(required = false)` tells Spring to skip the setter if the dependency cannot be supplied; it does not tell Spring how to choose between equally suitable beans.

```java
package com.example.orders;

@FunctionalInterface
public interface ReadinessAudit {
    void record(String orderId);
}
```

```java
package com.example.orders;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Autowired;

public final class AuditedOrderService {
    private final OrderService orders;
    private ReadinessAudit audit = orderId -> {};

    public AuditedOrderService(OrderService orders) {
        this.orders = Objects.requireNonNull(orders, "orders");
    }

    @Autowired(required = false)
    public void setAudit(ReadinessAudit audit) {
        this.audit = Objects.requireNonNull(audit, "audit"); // Replace the no-op only if supplied.
    }

    public void markReady(String orderId) {
        orders.markReady(orderId);
        audit.record(orderId);
    }
}
```

Here `orders` is required; the audit is not. You could instead use constructor injection with a no-op audit implementation selected at assembly time. That works well if you want all collaborators fixed once the object is created. For a legally or operationally required audit, don't silently default to doing nothing.

### Field: Recognize the Hidden Requirement

You will encounter field injection in existing applications. A Spring-managed instance can work, but the class isn't safe to use as its constructor suggests. A caller can construct this example and immediately hit a `NullPointerException`.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Autowired;

public final class FieldInjectedOrderService {
    @Autowired
    private NoticeSender sender; // Spring writes this field after the constructor returns.

    public void markReady(String orderId) {
        sender.send("Order " + orderId + " is ready");
    }
}
```

For application code, replace that field with the constructor in `OrderService`. Field injection can be a pragmatic fit in a framework-managed test fixture whose dependencies are deliberately supplied by the test framework and whose constructor isn't an API for other code. It buys less boilerplate at the cost of hiding requirements and making the object harder to construct on its own.

### Constructor Plus Setter: The Second Write Wins

Don't configure two injection points to assign the same field. If the setter runs and assigns to the field, it runs after the constructor and replaces what the constructor put there. That is Java assignment order, not a rule about which annotation has higher priority.

```java
package com.example.orders;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Autowired;

public final class TwiceWiredOrderService {
    private NoticeSender sender;

    public TwiceWiredOrderService(NoticeSender sender) {
        this.sender = Objects.requireNonNull(sender, "sender");
    }

    @Autowired
    public void setSender(NoticeSender sender) {
        this.sender = Objects.requireNonNull(sender, "sender"); // This later assignment wins.
    }

    public void markReady(String orderId) {
        sender.send("Order " + orderId + " is ready");
    }
}
```

With one eligible sender bean, both injection points normally get the same reference, so the mistake can go unnoticed. If the two points select different senders, the setter's sender handles later calls. If the setter is optional and skipped, the constructor value stays. Use the constructor alone for a required, fixed sender.

**Key points**
- Use constructor injection for required dependencies; a `final` reference prevents later reassignment.
- Use an optional setter when the object has a valid default and can operate without the replacement.
- Spring injects fields after construction, so a plain `new` does not fill them in.
- A setter that assigns the same field after construction replaces the constructor's value.

## Under the Hood

Follow the version where Spring invokes the constructor directly. The caller registers the nested `SenderConfiguration` for the sender and registers `OrderService` by class. It does **not** also register the `orderService` factory method shown earlier; this demo has its own configuration to keep the two registration paths separate.

```java
package com.example.orders;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

public final class SpringWiringDemo {
    @Configuration(proxyBeanMethods = false)
    public static class SenderConfiguration {
        @Bean
        NoticeSender noticeSender() {
            return new StdoutNoticeSender();
        }
    }

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(SenderConfiguration.class, OrderService.class);
            context.refresh(); // Ordinary non-lazy singleton beans are created here.
            context.getBean(OrderService.class).markReady("A-1042");
        }
    }
}
```

In this example, a *singleton* is a bean whose instance is shared by lookups of that bean in the container. A *non-lazy* singleton is normally created during `refresh()` rather than waiting for the first use. A *bean post-processor* is a container extension that participates in creating beans, for example by finding and populating `@Autowired` members.

```mermaid
sequenceDiagram
    participant App as App
    participant Context as Context
    participant Factory as Factory
    participant Ctor as Constructor resolver
    participant Injector as Injection processor
    App->>Context: register and refresh
    Context->>Factory: Prepare and create singletons
    Factory->>Injector: Find candidate constructors
    Injector-->>Factory: Return sole constructor
    Factory->>Ctor: Resolve arguments and instantiate
    Ctor->>Factory: Resolve NoticeSender
    Factory-->>Ctor: Return sender bean
    Ctor-->>Factory: Return constructed service
    Factory->>Injector: Populate annotated members
    Injector-->>Factory: Return populated service
    Factory-->>Context: Singleton creation completes
    Context-->>App: Refresh returns
    App->>Context: getBean by type
    Context->>Factory: Find shared service
    Factory-->>Context: Return stored service
    Context-->>App: Return service reference
```
1. `App` calls `register` and then `refresh` on `Context`. Registration records recipes; refreshing turns those recipes into a working container.
2. `Context` prepares `Factory`, including the annotation processors, and asks it to create ordinary non-lazy singletons. Configuration processing registers the `noticeSender` recipe before this creation phase.
3. When `Factory` creates `OrderService`, it asks `Injection processor` for constructor candidates. The processor returns the sole parameterized constructor even though it has no `@Autowired`.
4. `Factory` asks `Constructor resolver` to resolve the constructor arguments and instantiate the service. The resolver represents `NoticeSender` as a required dependency and asks `Factory` for a matching bean.
5. `Factory` returns the sender bean, creating it from `SenderConfiguration.noticeSender()` if it wasn't already created. As a singleton, the sender doesn't need to be recreated for every consumer.
6. `Constructor resolver` invokes the constructor and returns the constructed service to `Factory`. At this point, `OrderService` already holds its sender.
7. `Factory` asks `Injection processor` to populate annotated fields and methods. This service has none, so the processor returns it without additional assignments. A field or setter variant would receive its additional values at this point.
8. `Factory` finishes initialization and stores the singleton before creation completes. `Context` finishes refresh and returns control to `App`.
9. `App` asks `Context` for the service by type. `Context` delegates the lookup to `Factory`, which returns its stored service. `Context` gives `App` that same reference. The subsequent `markReady` and `send` calls are ordinary Java calls, not container lookups.

### What Spring Stores Before It Creates Objects

`AnnotationConfigApplicationContext` extends `GenericApplicationContext`, which creates the `DefaultListableBeanFactory` in its constructor. The factory does not first appear during `refresh()`: `obtainFreshBeanFactory()` obtains the existing factory in this context. That distinction explains how `context.register(...)` can record definitions before refresh starts.

The factory keeps definitions by bean name and stores completed singleton objects separately. A definition for `OrderService` says how to create it; it is not the service itself. During refresh, `ConfigurationClassPostProcessor` processes configuration classes, and `ConfigurationClassBeanDefinitionReader` registers definitions for their `@Bean` methods. The sender definition names a factory method; the service definition in this demo names a class to instantiate.

### How a Constructor Parameter Becomes a Bean Reference

The creation path goes through `AbstractAutowireCapableBeanFactory.createBean` and `doCreateBean`. To instantiate this bean, Spring's `AutowiredAnnotationBeanPostProcessor` identifies the constructor candidate. `ConstructorResolver.autowireConstructor` resolves its arguments. For the earlier `@Bean` version of `OrderService`, the related path is `ConstructorResolver.instantiateUsingFactoryMethod`: Spring supplies the method argument, and the method body invokes `new OrderService(...)`.

Spring describes an injection point with a `DependencyDescriptor`, which holds information about the required type and the point requesting it. `DefaultListableBeanFactory.resolveDependency` resolves that descriptor. For the required `NoticeSender` parameter, the factory looks for an eligible bean of that type. If it finds no eligible bean, or finds several and cannot choose one, creation fails instead of supplying `null` or picking one at random. Once an argument is resolved, Spring can pass it to the constructor through Java reflection, the runtime API for inspecting and invoking members.

### What Runs After Construction

After the constructor returns, `AbstractAutowireCapableBeanFactory.populateBean` handles property population. `AutowiredAnnotationBeanPostProcessor.postProcessProperties` uses injection metadata describing annotated fields and methods. For a field, it resolves the dependency, makes the field accessible where Java permits it, and assigns it with reflective `Field.set`. For an annotated setter, it resolves the argument and invokes the method reflectively. That is why the constructor cannot read a value that will only arrive through field injection, and why a setter can replace a value assigned in the constructor.

Initialization callbacks run after population. For example, when `CommonAnnotationBeanPostProcessor` is registered, it invokes a Jakarta `@PostConstruct` method after injection and before `InitializingBean.afterPropertiesSet`. These callbacks don't make a missing field available any earlier to the constructor.

For this program, all the creation work shown happens on the thread that calls `refresh()`, the `main` thread. There is no separate worker assigned to each dependency. A blocked constructor or initialization callback therefore delays refresh. Later callers of `markReady` don't repeat candidate selection or field injection. They use the sender reference that was already stored.

### See It Yourself

Run `SpringWiringDemo` with debugger breakpoints at `ConstructorResolver.autowireConstructor`, `DefaultListableBeanFactory.resolveDependency`, and `OrderService`'s constructor. Filter the resolver stop to `OrderService` if you hit infrastructure beans first. At the dependency breakpoint, inspect the descriptor's type; at the constructor, inspect the argument. It is already a `StdoutNoticeSender`.

To see the second assignment, change the demo's class registration from `OrderService.class` to `TwiceWiredOrderService.class` and change the final lookup to match. Break in its constructor and setter. Both breakpoints hit during `refresh()`, with the setter second. For the field case, register and look up `FieldInjectedOrderService` instead, then watch `sender` change after the no-argument constructor returns. Each experiment prints `Order A-1042 is ready` once.

**Key points**
- Registration records recipes; refresh normally creates non-lazy singleton objects.
- Spring resolves constructor arguments before construction and annotated fields and setters afterward.
- Field injection is a reflective write, not a constructor argument or a setter call.
- After startup, this service calls its stored collaborator without consulting the container.

## Design for Startup and Load

Dependency injection moves many configuration errors to startup. If a required `NoticeSender` is missing, it is better for the service to fail to start than to accept orders and fail on the first notification. The trade-off is that a broken dependency can stop an entire application instance from joining a rollout. Read the failure at the injection point: which bean was being created, which type did it need, and which candidates were available?

```mermaid
flowchart TD
    A["Resolve NoticeSender at startup"] -->|"No eligible sender"| B["Fail startup"]
    A -->|"Several and no clear choice"| C["Make the binding explicit"]
    C -->|"Configure and restart"| A
    A -->|"One selected sender"| D["Shared OrderService"]
    D -->|"Concurrent callers use stored reference"| E["Shared NoticeSender"]
    E -->|"Slow synchronous delivery"| F["Callers wait"]
```
1. `Resolve NoticeSender at startup` means the container needs a concrete sender before it can construct the required consumer.
2. With no eligible sender, `Fail startup` prevents a misconfigured service from operating.
3. With several eligible senders and no clear choice, `Make the binding explicit`. Configure which one the service should receive and restart so Spring can resolve the injection point again.
4. With one selected sender, Spring creates the `Shared OrderService` in this example. Subsequent lookups return that service, not a separate instance for each caller.
5. Concurrent callers use the reference to the `Shared NoticeSender`. Dependency injection does not serialize calls or make the sender's mutable state safe.
6. If the implementation performs slow synchronous delivery, `Callers wait`. Choosing the sender at startup removes repeated assembly work, not the cost of sending messages.

### Make the Choice at the Wiring Boundary

If there are two delivery channels, name the one this service needs rather than relying on incidental candidate selection. A *qualifier* narrows the eligible beans at a particular injection point. This small configuration uses bean names as qualifier values. It is an alternative to `OrdersConfiguration`, not something to register alongside it.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class NamedSenderConfiguration {
    @Bean
    NoticeSender customerSender() {
        return new StdoutNoticeSender();
    }

    @Bean
    NoticeSender operationsSender() {
        return message -> System.out.println("Operations: " + message);
    }

    @Bean
    OrderService orderService(@Qualifier("customerSender") NoticeSender sender) {
        return new OrderService(sender); // This service uses the customer channel.
    }
}
```

Two candidates don't necessarily mean failure: Spring has mechanisms for selecting one. The failure occurs when the candidates remain ambiguous. If only one sender is supposed to exist in this application, fixing an accidental second registration is better than adding a qualifier to hide it.

### Treat Sharing and I/O as Separate Design Decisions

The `ArrayList` in the manual test is fine because only the test's main thread uses it. Reuse that recording sender as a singleton in an application handling concurrent requests, and calls can race while modifying the list. Also, `final` protects the service's *reference* to the sender; it doesn't make the sender immutable or safe to share. Keep per-call data in method-local variables and use collaborators designed for concurrent use when you share them.

An email adapter may wait on a network call. If that call stalls, synchronous callers stay occupied until it finishes or times out. Enough waiting callers can exhaust the threads or connections available to serve traffic. Put a bounded timeout on the external delivery operation and decide what failure means for the order flow. In this toy example, nothing is persisted; in a real service, decide whether the order remains ready when delivery fails. Injection lets you replace the delivery implementation; it doesn't make a database update and an email send succeed or fail together.

Keep constructors focused on checking inputs and storing references. If constructing a sender requires a remote service to respond, a remote outage can prevent healthy code from starting. Eager construction is useful for checking local wiring; it is not a reason to contact every external system from every constructor. Likewise, if two required constructors need each other, neither object can be constructed first. Making one dependency a setter may obscure that design problem. Ask whether one responsibility belongs elsewhere so the dependency can point in one direction.

**Key points**
- Prefer a startup failure to a missing required collaborator discovered on a live request.
- Make an intentional choice explicit when several implementations are eligible.
- Shared beans are not automatically thread-safe; `final` does not protect a collaborator's mutable state.
- Keep constructors cheap and put time limits on external calls.

## What Dependency Injection Is NOT

```mermaid
flowchart TD
    A["How is the sender obtained"] -->|"Service builds or looks up sender"| B["Service owns assembly"]
    A -->|"Caller passes sender using new"| C["Manual injection"]
    A -->|"Spring passes sender"| D["Container-managed injection"]
    D -->|"Request later uses sender field"| E["Ordinary Java call"]
```
1. `How is the sender obtained` asks about where the service gets its collaborator, not about which annotations appear in the file.
2. When the service builds or looks up its sender, `Service owns assembly`. The service itself decides or requests what it needs.
3. When a caller uses `new` and passes a sender to the constructor, that is `Manual injection`. The caller owns assembly.
4. When Spring passes the sender as part of creating the bean, that is `Container-managed injection`. Spring owns the assembly step described by the configuration.
5. When a request later uses the sender field, it makes an `Ordinary Java call`. The fact that Spring assembled the objects does not turn every call into a lookup.

### Not Looking Up Beans Inside Business Code

A *service locator* is a registry an object queries to find its collaborators. If `OrderService` took an application context and called `getBean(NoticeSender.class)` whenever it was ready to send, the constructor would advertise a dependency on the container while hiding the dependency the service actually needs. `SpringWiringDemo` uses `getBean` at the application entry point to obtain the assembled service. That is different from making the service query the context while processing an order.

### Not a Ban on `new`

`new OrderService(new StdoutNoticeSender())` is constructor injection. The caller owns both allocations and passes one object to the other. In the Spring configuration, `new StdoutNoticeSender()` creates the bean's value and `new OrderService(noticeSender)` gives the service its collaborator. Use `new` for assembly code and for ordinary values that don't need independent selection or management. You don't need a bean definition for every object you allocate.

### Not an Annotation That Changes Java Construction

`@Autowired` marks a point for Spring to process when Spring manages the object. It does not change what Java's `new` operator does. `new FieldInjectedOrderService()` leaves `sender` unset. Adding `@Autowired` to `OrderService`'s sole constructor would not let you call `new OrderService()` without an argument either. The required parameter works precisely because it is part of the Java API, whether Spring or a test supplies it.

**Key points**
- Looking up a collaborator inside business code is not the same as receiving it.
- Manual wiring with `new` is dependency injection when a caller supplies the collaborator.
- Spring annotations do not modify how plain Java object construction works.

## Putting It All Together

When the warehouse asks for another delivery channel, the useful question is: *Which line should change?* In this design you edit the assembly that selects the sender. You don't change `OrderService.markReady`, and you keep the test that checks `Order A-1042 is ready` without sending an external message.

```mermaid
flowchart LR
    A["Declare NoticeSender in constructor"] --> B["Test with recording sender"]
    B --> C["Configure application sender"]
    C --> D["Verify startup resolves sender"]
    D --> E["Process orders through stored sender"]
```
1. `Declare NoticeSender in constructor` makes the service's requirement visible and gives every constructed service a valid sender reference.
2. `Test with recording sender` checks when and what the service sends without paying for container startup or external I/O.
3. `Configure application sender` makes the environment-specific choice in a bean definition or in explicit Java assembly.
4. `Verify startup resolves sender` checks that the application's configuration supplies a valid, unambiguous binding. The plain Java test does not cover that binding.
5. `Process orders through stored sender` uses the collaborator already supplied. Evaluate its concurrency, timeouts, and failure behavior separately from the wiring.

There are two distinct checks worth keeping. Run `ManualWiringDemo` to catch mistakes in the order message, using a sender that only records calls. Run `SpringWiringDemo` to see whether the bean definitions assemble a working service. If the first passes and the second fails, start with configuration rather than changing the order logic. If both pass but production delivery is slow, measure the time spent inside the real sender, not the time Spring took to resolve the constructor.

When you review a new class, read its constructor before its annotations. You should be able to tell what the class needs to work. Use a setter only where the default behavior is valid and the replacement is intentional. Treat an injected field in existing code as a dependency to make explicit when you next need to test or change that class.

**Key points**
- Test the service's behavior separately from the application's wiring.
- Keep required collaborators visible in the constructor and implementation choices in assembly code.
- When delivery changes, change the sender binding rather than the order rule.
