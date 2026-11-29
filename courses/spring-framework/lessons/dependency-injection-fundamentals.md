# Dependency Injection Fundamentals

A new order service starts small: it validates an order, then saves it. The first version creates its own repository with `new`. That works until a test needs to run without a database, or the application needs a different storage implementation.

You could add conditionals to the service to select between implementations. But now the service must know about storage choices as well as order rules. Every new option adds more wiring decisions to a class that should be focused on orders.

Instead, let the service say what it needs and let something outside it choose the implementation. In a plain Java program, that “something” can be your `main` method. In a Spring application, it can be the Spring container.

The design works without Spring. Spring makes it easier to create and connect objects as the application grows.

**Dependency injection is the practice of supplying an object’s collaborators from outside the object, usually through its constructor.**

## The Problem: Classes That Build Their Own Collaborators

A dependency is an object a class needs to do its work. An order service might depend on a repository that stores orders. The service is the **dependent**; the repository is its **dependency** or **collaborator**.

When `OrderService` constructs a specific repository, it commits to that implementation. Replacing it for a test or a different environment means changing the service. It also becomes harder to test order logic in isolation: constructing the service constructs the real collaborator too.

```mermaid
flowchart LR
    A["OrderService"] -->|"constructs directly"| B["InMemoryOrderRepository"]
```

Here the service chooses its collaborator, so changing that choice requires changing the service itself.

## The Core Idea: Pure Java DI

With dependency injection, the class declares what it needs but does not decide which concrete object to create. An interface is useful when multiple implementations are meaningful, though DI does not require every dependency to have an interface.

```java
package com.example.di;

import java.math.BigDecimal;

public record Order(String id, BigDecimal total) {
}
```

```java
package com.example.di;

public interface OrderRepository {
    void save(Order order);
}
```

A simple implementation makes the example runnable without a database:

```java
package com.example.di;

import java.util.ArrayList;
import java.util.List;

public class InMemoryOrderRepository implements OrderRepository {

    private final List<Order> orders = new ArrayList<>();

    @Override
    public void save(Order order) {
        orders.add(order);
    }

    public List<Order> findAll() {
        return List.copyOf(orders);
    }
}
```

`OrderService` receives its repository in its constructor and keeps it in a `final` field. Its code depends on the repository contract, not on the implementation.

```java
package com.example.di;

public class OrderService {

    private final OrderRepository repository;

    public OrderService(OrderRepository repository) {
        this.repository = repository;
    }

    public void placeOrder(Order order) {
        repository.save(order);
    }
}
```

The code that creates and connects the objects is the **assembler**. A `main` method is enough for a small application:

```java
package com.example.di;

import java.math.BigDecimal;

public class ManualDiDemo {

    public static void main(String[] args) {
        var repository = new InMemoryOrderRepository();
        var service = new OrderService(repository);

        service.placeOrder(new Order("A-1", new BigDecimal("42.50")));
    }
}
```

```mermaid
sequenceDiagram
    participant M as ManualDiDemo
    participant R as InMemoryOrderRepository
    participant S as OrderService
    M->>R: create repository
    R-->>M: return instance
    M->>S: create service with repository
    S-->>M: return instance
    M->>S: placeOrder(order)
```

The assembler creates the repository, passes it to the service, and then calls the service; the service never selects its own repository.

This approach is often called **manual DI**. It is useful in small programs and tests, not a temporary trick that must be replaced. The design benefit comes from the dependency being supplied from outside; a framework is not required.

For a test, supply a small fake that records what was saved:

```java
package com.example.di;

import java.util.ArrayList;
import java.util.List;

public class FakeOrderRepository implements OrderRepository {

    private final List<Order> saved = new ArrayList<>();

    @Override
    public void save(Order order) {
        saved.add(order);
    }

    public List<Order> savedOrders() {
        return List.copyOf(saved);
    }
}
```

A test can construct `new OrderService(new FakeOrderRepository())`, call `placeOrder`, and inspect the fake’s saved orders. The service’s order logic can be checked without a database or network. In a larger test suite, a test framework can make assertions and manage test execution; the important point here is that the constructor lets the test supply a collaborator.

## How Spring Wires the Graph

Spring automates the assembler’s work. You declare bean definitions; Spring creates the corresponding objects and supplies their dependencies. In this example, `@Bean` methods declare the repository and service. The parameter of `orderService` tells Spring which dependency to provide.

```java
package com.example.di;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AppConfig {

    @Bean
    OrderRepository orderRepository() {
        return new InMemoryOrderRepository();
    }

    @Bean
    OrderService orderService(OrderRepository orderRepository) {
        return new OrderService(orderRepository);
    }
}
```

The service class is unchanged: it still declares its dependency through the constructor. The `@Bean` method is the Spring-managed factory for the service. Spring resolves the method parameter from the beans available in the context.

```mermaid
flowchart TD
    A["Spring context"] -->|"creates"| B["OrderRepository bean"]
    A -->|"creates using dependency"| C["OrderService bean"]
    C -->|"receives"| B
```

The context creates the repository bean and supplies it when it creates the service bean.

You can start a context from Java configuration and ask it for the service:

```java
package com.example.di;

import java.math.BigDecimal;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class SpringWiringDemo {

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(AppConfig.class)) {
            OrderService service = context.getBean(OrderService.class);
            service.placeOrder(new Order("A-2", new BigDecimal("19.99")));
        }
    }
}
```

For this example, `AnnotationConfigApplicationContext` reads `AppConfig` and manages the declared beans. In a typical context refresh, Spring creates non-lazy singleton beans and resolves their dependencies. A dependency has to be available when Spring invokes the constructor or factory method that needs it. This often means dependencies are created before their dependents, but it is not a promise that every application’s full object graph is created in one simple, fixed order. Scope, lazy creation, and other container features affect the details.

Spring resolves a dependency against bean definitions in the context. If more than one bean matches a required type, the container needs an unambiguous choice; otherwise, startup reports the problem. Later lessons cover ways to resolve that ambiguity. A constructor cycle, such as one class requiring another that in turn requires the first, also cannot be satisfied by constructing either one first.

Keep the basic distinction clear: your class declares what it needs; the context supplies it. How the context discovers bean definitions is configuration, not a reason to put container lookups inside application classes.

## Production Choices and Pitfalls

**Prefer constructor injection for required dependencies.** A constructor makes the requirements visible and prevents the object from being created without them. `final` fields make it clear that those references do not change after construction. Setter injection can suit a genuinely optional or replaceable setting, but it allows an object to exist before the setter has run. Field injection hides requirements from the constructor and makes plain Java construction less convenient.

**Do not confuse abstraction with ceremony.** Use an interface when it expresses a useful boundary or when more than one implementation is a real possibility. A one-method interface created only to avoid a concrete dependency can make a small design harder to follow. Dependency injection is about who supplies an object, not a rule that every class must depend on an interface.

**Watch constructor growth.** A constructor with many unrelated dependencies can signal that a class has too many responsibilities. Do not hide the dependencies to make the constructor shorter. Reconsider the class’s responsibilities and split it when that makes the design clearer.

**Treat shared state deliberately.** Spring’s default bean scope is singleton: one bean instance is shared within its application context. That does not make mutable fields safe for concurrent requests. Keep request-specific values in method parameters and local variables; do not store a “current order” in a shared service field.

**Keep framework access at the boundary.** A service that calls `context.getBean(...)` to obtain collaborators is still choosing what it needs at runtime. Prefer declaring required dependencies in its constructor. That keeps the class usable without a Spring context and makes its requirements visible to its callers.

## What Dependency Injection Is NOT

### It Is Not All of Inversion of Control

Inversion of Control (IoC) is the broader idea that control of some activity is handled outside the code performing the work. Dependency injection is one way to apply that idea to object dependencies. Callbacks and framework-managed request handling are other examples of control being handed to an outside mechanism.

### It Is Not Exclusive to Spring

The `ManualDiDemo` example uses dependency injection without a framework. Spring automates object creation and wiring, and its container provides additional management. The constructor-based design remains ordinary Java and can be used in a program with no Spring dependency.

### It Is Not a Service Locator

A service locator lets a class ask a central registry for dependencies when it needs them. Dependency injection supplies them to the class, making required collaborators visible in its constructor. Calling `context.getBean(OrderRepository.class)` from inside `OrderService` would hide that requirement rather than inject it.

## Putting It All Together

A service that constructs its own collaborators makes its own implementation choices, which couples its behavior to those choices. With dependency injection, the service declares its requirements and an assembler supplies the objects. In plain Java, that assembler can be a `main` method. In Spring, bean definitions and the application context handle the wiring.

For required dependencies, start with constructor injection and store the references in `final` fields. Use an interface when it represents a useful boundary, and keep per-request state out of shared singleton fields. The next lesson looks more closely at the `ApplicationContext` that manages Spring beans.
