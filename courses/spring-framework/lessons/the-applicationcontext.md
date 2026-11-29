# The ApplicationContext

Suppose `CheckoutService` constructs its own `OrderService`, which constructs its own payment client. That works until tests need a sandbox client and production needs a different one. Now the service classes also have to know how every collaborator is created.

Spring moves that work into a container. You declare the objects the application needs and the dependencies between them; the container creates and connects those objects.

This changes when wiring mistakes appear. If a required bean is missing, a refreshed context normally fails during startup rather than waiting for the first checkout request. That gives you a clear place to catch configuration errors.

The container is also more than a factory: it participates in bean lifecycle management and provides facilities such as events, resource loading, messages, and access to the environment.

**The `ApplicationContext` is Spring’s application-level container for creating, wiring, and managing beans, with additional application services beyond basic bean lookup.**

## Core Idea: A BeanFactory with More Services

`BeanFactory` is Spring’s basic container interface. `ApplicationContext` builds on bean-factory interfaces and adds capabilities used by applications, including event publication, message resolution, resource loading, and access to the `Environment`.

```mermaid
classDiagram
  class BeanFactory
  class ListableBeanFactory
  class HierarchicalBeanFactory
  class ApplicationContext
  class ApplicationEventPublisher
  class ResourceLoader
  class ResourcePatternResolver
  class MessageSource
  class EnvironmentCapable
  BeanFactory <|-- ListableBeanFactory
  ListableBeanFactory <|-- ApplicationContext
  HierarchicalBeanFactory <|-- ApplicationContext
  ApplicationEventPublisher <|-- ApplicationContext
  ResourcePatternResolver <|-- ApplicationContext
  ResourceLoader <|-- ResourcePatternResolver
  MessageSource <|-- ApplicationContext
  EnvironmentCapable <|-- ApplicationContext
```

This diagram shows the main interfaces: an `ApplicationContext` supports bean lookup as well as several additional application services.

A common distinction is startup behavior. A plain `BeanFactory` generally creates a singleton when it is first requested, unless it is configured otherwise. Standard `ApplicationContext` implementations normally create non-lazy singleton beans during refresh. That makes missing dependencies and many initialization failures visible before the application begins handling work.

The context also detects and applies infrastructure such as `BeanFactoryPostProcessor` and `BeanPostProcessor` implementations during startup. Post-processors can alter bean definitions or bean instances. Proxying for features such as AOP happens when the corresponding proxying infrastructure is registered; it is not an automatic property of every bean.

| Capability | `BeanFactory` | `ApplicationContext` |
|---|---|---|
| Bean lookup and dependency wiring | Yes | Yes |
| Events, messages, and resource loading | Not provided as context services | Yes |
| Environment access | Not provided as a context service | Yes |
| Typical singleton startup | Often on first lookup | Non-lazy singletons are created during refresh |

## How the Context Works: Refresh

An `ApplicationContext` is an interface, so its exact construction depends on the implementation. For example, `AnnotationConfigApplicationContext` can register configuration classes and refresh itself in its constructor. Other context implementations can be created and refreshed in separate steps.

During refresh, the context prepares its bean factory and infrastructure, invokes factory post-processors, registers bean post-processors, and completes initialization. It then creates the non-lazy singleton beans. This is a high-level view; the exact work and ordering include additional framework steps.

```mermaid
flowchart TD
  A["Load bean definitions"] --> B["Invoke BeanFactoryPostProcessors"]
  B --> C["Register BeanPostProcessors"]
  C --> D["Prepare context services and listeners"]
  D --> E["Create non-lazy singleton beans"]
  E --> F["Complete refresh"]
```

This flow shows why ordinary singleton beans are created only after the context has prepared the infrastructure that processes them.

The definitions say which beans can be created and what they need. During creation, Spring resolves dependencies and applies the registered post-processors. Once refresh completes, callers can look up beans and use the services exposed by the context.

## Code: A Small Explicit Context

The following example uses Spring Framework’s `spring-context` module without Spring Boot. Each class is in package `com.example.ioc`; put the classes in matching source files in a real project.

`OrderService` is an ordinary class with a container-managed destruction callback:

```java
package com.example.ioc;

import org.springframework.beans.factory.DisposableBean;

public class OrderService implements DisposableBean {

    public OrderService() {
        System.out.println("OrderService created");
    }

    public String processOrder(String id) {
        return "Processed order " + id;
    }

    @Override
    public void destroy() {
        System.out.println("OrderService destroyed");
    }
}
```

`DisposableBean.destroy()` is called when the context is closed, provided the bean has been created and is managed by that context.

`CheckoutService` receives its collaborator through its constructor. It does not need to know that Spring exists:

```java
package com.example.ioc;

public class CheckoutService {

    private final OrderService orderService;

    public CheckoutService(OrderService orderService) {
        this.orderService = orderService;
    }

    public String checkout(String id) {
        return orderService.processOrder(id);
    }
}
```

The configuration declares both beans. The method parameter lets Spring resolve `OrderService` when it creates `CheckoutService`:

```java
package com.example.ioc;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AppConfig {

    @Bean
    public OrderService orderService() {
        return new OrderService();
    }

    @Bean
    public CheckoutService checkoutService(OrderService orderService) {
        return new CheckoutService(orderService);
    }
}
```

When a `@Bean` method declares a dependency as a parameter, Spring resolves that parameter from the context. Prefer this style to calling another `@Bean` method yourself: the dependency is explicit, and Spring controls the bean instance.

The entry point creates and closes the context:

```java
package com.example.ioc;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class MainApplication {

    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(AppConfig.class)) {
            OrderService orders = context.getBean(OrderService.class);
            System.out.println(orders.processOrder("A-100"));

            CheckoutService checkout =
                    context.getBean("checkoutService", CheckoutService.class);
            System.out.println(checkout.checkout("A-101"));
        }
    }
}
```

This constructor registers `AppConfig` and refreshes the context before returning. The lookups retrieve the managed beans; they do not create new instances for each call. The try-with-resources block closes the context, triggering the destruction callback for the created `OrderService`.

```mermaid
sequenceDiagram
  participant Main as MainApplication
  participant Ctx as AnnotationConfigApplicationContext
  participant Bean as OrderService
  Main->>Ctx: Create with AppConfig
  Ctx->>Ctx: Register configuration and refresh
  Ctx->>Bean: Create singleton during refresh
  Main->>Ctx: getBean(OrderService.class)
  Ctx-->>Main: Return managed instance
  Main->>Ctx: close()
  Ctx->>Bean: Call destroy()
```

The sequence highlights the lifecycle in this example: refresh creates the bean, lookup returns it, and closing the context runs its destruction callback.

## Production Concerns and Pitfalls

**Do not turn business services into service locators.** Injecting the context and calling `getBean` inside a service hides that service’s dependencies. For example, this class conceals its dependency on `OrderService`:

```java
package com.example.ioc;

import org.springframework.context.ApplicationContext;

public class CheckoutServiceLocator {

    private final ApplicationContext context;

    public CheckoutServiceLocator(ApplicationContext context) {
        this.context = context;
    }

    public String checkout(String id) {
        return context.getBean(OrderService.class).processOrder(id);
    }
}
```

Prefer constructor injection, as in `CheckoutService`. Its requirements are visible, and a unit test can provide an `OrderService` directly. Context lookups are appropriate at application boundaries or in infrastructure code that genuinely needs dynamic bean access, but they should not replace ordinary dependency injection.

**Close contexts you create yourself.** A server or Spring Boot normally manages the application context lifecycle. A standalone program that creates a context should close it so destruction callbacks can run and managed resources can be released. Try-with-resources is a straightforward choice for the `AnnotationConfigApplicationContext` example.

**Do not assume singleton means thread-safe.** A singleton bean is one managed instance per bean definition in a given container. That does not make its mutable state safe to share between concurrent callers. Keep typical service beans stateless, or protect mutable state with appropriate synchronization.

**Keep startup work deliberate.** Non-lazy singleton creation during refresh can expose a slow constructor or an unavailable dependency at startup. Constructors should generally establish the object, not perform long-running work. Startup behavior is a design choice: avoid hiding a required dependency failure merely to postpone it.

**Avoid accidental second contexts.** Creating an extra context inside an application can duplicate singleton beans and resources. In a Boot application, let Boot manage the application context; do not create a separate `AnnotationConfigApplicationContext` for routine application work.

## What the ApplicationContext Is NOT

### It is not a service locator for business code

The context wires application objects. Business classes should normally declare their dependencies in constructors rather than querying the context for collaborators.

### It is not something you normally create by hand in a Boot application

Spring Boot creates and configures the application context for you. The explicit context example is useful for seeing the mechanics; it is not a reason to start a second container inside a Boot application.

### It is not a thread-safety guarantee

A context manages bean instances and their lifecycle. It does not make singleton beans safe for concurrent access, nor does it mean every object in the application is a singleton.

## Putting It All Together

The `ApplicationContext` gives an application a managed place for its beans and the services around them. In a standard annotation-based context, refresh prepares infrastructure and creates non-lazy singleton beans. Constructor injection keeps dependencies visible, while context shutdown gives managed beans a chance to release resources.

- Declare beans in configuration and express dependencies through constructors or `@Bean` method parameters.
- Let one application context manage the application; close contexts created by standalone programs.
- Use direct injection for business dependencies instead of looking them up from the context.
