# Circular Dependencies

Your checkout service used to do one thing: take an order number and reserve stock. Then a new rule arrived: only orders whose status is `OPEN` may reserve stock. The stock service needed a way to check that status, and the checkout service already had a method that returned it.

So you gave each service the other as a constructor argument. The code compiled. But when the application restarted, Spring could not create either service: to call the checkout constructor it needed the stock service, and to call the stock constructor it needed the checkout service.

You could defer one of those lookups and get the application to start. That would move the lookup to a method call without answering the design question: why does the service that reserves stock need to call back into the service that coordinates checkout?

Instead, you move the status lookup into an order-state reader. Checkout still asks stock to reserve, and stock asks the reader whether the order is open. The rule stays where it is enforced, but nothing needs to call back into checkout to evaluate it.

**A circular dependency is a chain of required bean references that leads back to the bean where the chain started.**

## Read the Cycle as a Design Problem

A bean is an object that Spring creates or manages. A *dependency graph* is a picture of the references those objects need: each node is a bean, and each arrow points from the bean asking for a collaborator to the bean that supplies it. Follow arrows in that direction when you read a startup failure. The diagram is a map of requirements, not a timeline of method calls.

```mermaid
flowchart LR
    A["Broken checkout"] --> B["Broken stock"]
    B --> A
    C["Checkout"] --> D["Stock"]
    D --> E["Order-state reader"]
```
1. **Broken checkout** needs **Broken stock** so it can request a reservation.
2. **Broken stock** needs **Broken checkout** so it can read the order status. That arrow closes the loop: picking a different starting node does not remove either requirement.
3. **Checkout** still needs **Stock** after the redesign. The direction of the checkout operation has not changed.
4. **Stock** now needs **Order-state reader**. The reader gets the status without asking **Checkout**, so this chain has a place to stop.

The first design does not lack information. It puts information in the wrong place. Checkout coordinates a use case: it decides when to ask for a reservation. Reading order state is a separate responsibility. Giving that responsibility a narrow interface lets stock enforce the reservation rule without depending on the entire checkout operation.

Start with a small reproduction. Each public type in these examples belongs in its own file. An `@Bean` method tells Spring how to create an object; its parameters tell Spring what the method needs before it can run. Register `BrokenCheckoutConfiguration` in a context of its own when you want to reproduce the failure. Keep it out of the application that uses the repaired configuration.

```java
package com.example.checkout;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class BrokenCheckoutConfiguration {

    @Bean
    BrokenCheckout brokenCheckout(BrokenStock stock) {
        return new BrokenCheckout(stock);
    }

    @Bean
    BrokenStock brokenStock(BrokenCheckout checkout) { // Closes the cycle.
        return new BrokenStock(checkout);
    }
}

final class BrokenCheckout {

    private final BrokenStock stock;

    BrokenCheckout(BrokenStock stock) {
        this.stock = stock;
    }

    void submit(String orderId) {
        stock.reserve(orderId);
    }

    boolean isOpen(String orderId) {
        return "ORD-42".equals(orderId);
    }
}

final class BrokenStock {

    private final BrokenCheckout checkout;

    BrokenStock(BrokenCheckout checkout) {
        this.checkout = checkout;
    }

    void reserve(String orderId) {
        if (!checkout.isOpen(orderId)) {
            throw new IllegalStateException("Order is not open: " + orderId);
        }
    }
}
```

The hard-coded status makes the failure easy to isolate. Neither the status check nor `reserve` needs to run to reproduce it. If Spring starts with `brokenCheckout`, it must resolve `BrokenStock` before it can invoke the factory method. Resolving `BrokenStock` requires `BrokenCheckout`, whose factory method is still waiting. Starting with `brokenStock` reaches the same impasse in reverse.

In a larger application, the first bean in the error may only be the one that exposed the problem. A controller might need checkout, but if no dependency leads back to the controller, it is not part of the cycle. Read the innermost creation error and note the names in order. The first repeated name marks the loop; the beans before it tell you how startup reached it.

**Key points**
- Read each arrow as “this bean needs that bean,” not “this method runs next.”
- A required constructor or factory-method cycle fails before business logic runs.
- Find the repeated bean name before deciding which responsibility to move.

## Remove the Back Edge

A *back edge* is the arrow that returns to a bean already on the current dependency path. The right edge to replace is the one with the wrong responsibility. Here, stock needs the answer to one question about order state; it does not need an object that can submit orders.

```mermaid
flowchart TD
    A["Checkout submits order"] --> B["Stock asks for order state"]
    B --> C{"Order is open"}
    C -->|"Yes"| D["Record reservation"]
    C -->|"No"| E["Reject reservation"]
```
1. **Checkout submits order** by passing the order ID to stock. Checkout owns this step in the use case.
2. **Stock asks for order state** through the reader. It asks for a fact, not for checkout to perform another operation.
3. **Order is open** is the decision stock makes from that fact before changing any state.
4. On **Yes**, **Record reservation** adds the order ID to the example's set of reservations.
5. On **No**, **Reject reservation** raises an error before adding anything to the set.

Make the new dependency explicit as a constructor parameter. The in-memory implementation below recognizes `ORD-42` as open and treats all other orders as not open. The reservation set is safe for concurrent access within one Java process, but it is not a database or an inventory model.

```java
package com.example.checkout;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class CheckoutConfiguration {

    @Bean
    OrderStateReader orderStateReader() {
        return orderId -> "ORD-42".equals(orderId);
    }

    @Bean
    StockService stockService(OrderStateReader orders) {
        return new StockService(orders); // Stock needs a fact, not checkout.
    }

    @Bean
    CheckoutService checkoutService(StockService stock) {
        return new CheckoutService(stock);
    }
}

@FunctionalInterface
interface OrderStateReader {

    boolean isOpen(String orderId);
}

final class StockService {

    private final OrderStateReader orders;
    private final Set<String> reservations = ConcurrentHashMap.newKeySet();

    StockService(OrderStateReader orders) {
        this.orders = orders;
    }

    void reserve(String orderId) {
        if (!orders.isOpen(orderId)) {
            throw new IllegalStateException("Order is not open: " + orderId);
        }
        reservations.add(orderId);
    }

    boolean hasReservation(String orderId) {
        return reservations.contains(orderId);
    }
}

final class CheckoutService {

    private final StockService stock;

    CheckoutService(StockService stock) {
        this.stock = stock;
    }

    void submit(String orderId) {
        stock.reserve(orderId);
    }
}
```

The interface is not what breaks the cycle. The registered implementation breaks it because it does not depend on checkout. If `orderStateReader()` instead returned an adapter that called `CheckoutService`, you would have a longer cycle with the same problem. A useful question in review is: where does the implementation get its answer? In a real service that might be an order repository, an object that reads and writes stored orders. It should not be the workflow that is asking stock to reserve.

There is a cost to the extra interface: you now have one more contract to name, wire, and test. If only checkout ever reserves stock, and stock is intended to work without knowing about orders, an equally reasonable design is to make checkout validate eligibility before it calls stock. That is a different ownership decision. If stock must defend the rule for several callers, as it does here, moving the check up into one of those callers would leave the others free to bypass it.

Test both the wiring and the rule. The first test refreshes the broken context without making any service calls. The second refreshes the repaired context, runs both branches of the example, and verifies that a rejected order leaves no reservation. `AnnotationConfigApplicationContext` is a standalone Spring context; `refresh()` prepares its factory and creates ordinary eager singletons, which are beans with one shared instance per factory and are created at startup by default.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.BeanCreationException;
import org.springframework.beans.factory.BeanCurrentlyInCreationException;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class CheckoutWiringTest {

    @Test
    void rejectsTheFactoryMethodCycleDuringRefresh() {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(BrokenCheckoutConfiguration.class);

            var failure = assertThrows(BeanCreationException.class, context::refresh);
            assertInstanceOf(
                    BeanCurrentlyInCreationException.class, failure.getMostSpecificCause());
        }
    }

    @Test
    void reservesOnlyForAnOpenOrder() {
        try (var context = new AnnotationConfigApplicationContext(CheckoutConfiguration.class)) {
            var checkout = context.getBean(CheckoutService.class);
            var stock = context.getBean(StockService.class);

            checkout.submit("ORD-42");
            assertTrue(stock.hasReservation("ORD-42"));

            assertThrows(IllegalStateException.class, () -> checkout.submit("ORD-99"));
            assertFalse(stock.hasReservation("ORD-99"));
        }
    }
}
```

These tests do not need a web server, a database, or Spring Boot. The narrow context makes it possible to distinguish a wiring failure from a failure in the reservation rule. It also avoids a common testing mistake: replacing one of the two beans with a mock, then concluding that the original dependency graph starts.

**Key points**
- Break the back edge by moving a responsibility, not by renaming a dependency.
- Check what supplies an interface; its implementation can still close the loop.
- Verify that the real beans start and that rejected operations leave no state change.

## Under the Hood

A *bean definition* is Spring's recipe for a bean, not the bean itself. `AnnotationConfigApplicationContext` inherits its `DefaultListableBeanFactory` from `GenericApplicationContext`, which constructs the factory when the context is constructed. During refresh, `AbstractApplicationContext.obtainFreshBeanFactory()` obtains that existing factory; it does not replace it in this kind of context. `ConfigurationClassBeanDefinitionReader` registers definitions for the `@Bean` methods it discovers. At that point those definitions describe which factory method to call, but neither of the two services has been constructed.

Later in refresh, `AbstractApplicationContext.finishBeanFactoryInitialization()` delegates eager singleton creation to `DefaultListableBeanFactory.preInstantiateSingletons()`. For the ordinary, non-background beans in this example, the first lookup and its nested lookups run on the thread calling `refresh()`. Spring is not starting one worker for checkout and another for stock. It follows the requirements synchronously.

```mermaid
sequenceDiagram
    participant CT as Context
    participant BF as Bean factory
    participant SR as Singleton registry
    participant AR as Argument resolver
    CT->>BF: Pre-instantiate singletons
    BF->>SR: Begin brokenCheckout creation
    SR->>BF: Run checkout creation callback
    BF->>AR: Resolve checkout arguments
    AR->>BF: Request brokenStock
    BF->>SR: Begin brokenStock creation
    SR->>BF: Run stock creation callback
    BF->>AR: Resolve stock arguments
    AR->>BF: Request brokenCheckout
    BF->>SR: Try checkout creation again
    SR-->>BF: Reject bean already in creation
    BF-->>CT: Propagate creation failure
```
1. **Context** tells **Bean factory** to pre-instantiate ordinary eager singletons, so missing requirements surface during refresh.
2. **Bean factory** asks **Singleton registry** to create `brokenCheckout` because a finished instance is not available.
3. **Singleton registry** marks `brokenCheckout` as in creation and invokes the callback supplied by **Bean factory**.
4. **Bean factory** asks **Argument resolver** to prepare the parameters of the `brokenCheckout` factory method before invoking it.
5. **Argument resolver** asks **Bean factory** for `brokenStock`, the bean that satisfies the `BrokenStock` parameter.
6. **Bean factory** asks **Singleton registry** to create `brokenStock` because that instance is also absent.
7. **Singleton registry** marks `brokenStock` as in creation and runs its callback in **Bean factory**.
8. **Bean factory** asks **Argument resolver** to prepare the parameters of the `brokenStock` factory method.
9. **Argument resolver** asks **Bean factory** for `brokenCheckout`. This is a nested lookup on the original thread, not another attempt to refresh the context.
10. **Bean factory** has neither a finished checkout singleton nor an early reference to return. It reaches **Singleton registry** again on the singleton creation path.
11. **Singleton registry** rejects the attempt because `brokenCheckout` is already in creation. Calling its factory method a second time would not supply the missing argument.
12. The failure unwinds through the dependency lookups in **Bean factory** and reaches **Context**, which cancels refresh rather than exposing a successfully started context.

The participant names describe roles, not four independent services. `AbstractBeanFactory.doGetBean()` coordinates the lookup. `DefaultSingletonBeanRegistry` supplies the singleton registry behavior inherited by the factory. Its `beforeSingletonCreation()` method adds the name to `singletonsCurrentlyInCreation`, a set of names. On the second creation attempt for checkout, that set already contains `brokenCheckout`, and the registry throws `BeanCurrentlyInCreationException`. The dependency-resolution path can wrap it in `UnsatisfiedDependencyException`, which is a `BeanCreationException`.

The creation callback enters `AbstractAutowireCapableBeanFactory.createBean()` and then `doCreateBean()`. In this example `ConstructorResolver` prepares arguments for a factory method, despite its name. For an automatically supplied argument, it uses the bean factory's dependency resolution machinery. The selected bean name leads to another lookup. With a component that uses constructor injection instead of an `@Bean` method, the same problem occurs while resolving constructor arguments: there is still no instance to hand back before its required arguments exist.

### Why Some Setter Cycles Can Start

An *early reference* is a reference made available after an object has been instantiated but before its normal initialization is complete. Spring distinguishes that reference from a finished singleton. The names `singletonObjects`, `earlySingletonObjects`, and `singletonFactories` describe three stores keyed by bean name: finished shared instances, early references already materialized, and callbacks that can supply early references on demand. A callback is not an object that can be handed out before construction; Spring can only register one for this purpose after an instance exists.

If circular references are allowed, `doCreateBean()` can register such a callback before it populates properties. For example, suppose A can be constructed without B and receives B through a setter. Spring can instantiate A, register A's early-reference callback, and start resolving B for A's setter. If B then needs A, the registry can obtain an early reference to A, allowing B's creation to finish. Spring can then inject B into A and finish initializing A. The same option cannot rescue two mutually required constructor or factory-method arguments: the original lookup has not reached the point where there is an instance to expose.

The callback uses `getEarlyBeanReference()`. It gives a `SmartInstantiationAwareBeanPostProcessor`—an extension that can participate in how a bean is exposed—a chance to return a wrapper instead of the raw object. A wrapper that stands in for the target and intercepts calls is a *proxy*. This hook matters when an interceptor adds behavior such as transaction handling: a collaborator should not keep calling a different, unwrapped object while other callers get the proxy. Spring can reject a creation path that injected a raw instance into a dependent bean and later wrapped that instance.

Even a consistent proxy does not make the target ready. If B calls A during B's initialization, A's setter may not have run. An initialization method annotated with `jakarta.annotation.PostConstruct` runs after injection **for the bean that owns that method**. It does not promise that every object reachable through an early reference has finished its own injection or initialization. That is why a setter cycle that passes refresh can still fail as soon as an initialization method starts using the dependency.

### See It Yourself

In a Boot application, put this level in `application.yml` while reproducing the issue. The factory logger lets you follow creation attempts. `ConstructorResolver` writes its argument-wiring messages through the same factory logger, so you don't need a separate category for it. Leave it at its normal level in production unless you are investigating a specific problem.

```yaml
logging:
  level:
    org.springframework.beans.factory.support.DefaultListableBeanFactory: TRACE
```

For the standalone tests, set a breakpoint in `DefaultSingletonBeanRegistry.beforeSingletonCreation()` and run the failing test. Filter it to `brokenCheckout` and `brokenStock`. The second hit for the starting bean name occurs with that name still in `singletonsCurrentlyInCreation`. Step back up the stack to see the two pending factory-method argument resolutions. Then run the passing test and watch the reader complete without needing another service from the same chain.

**Key points**
- Definitions are registered before eager singleton creation begins.
- A required argument is resolved before the constructor or factory method can run.
- Early exposure requires an existing singleton instance and does not imply that initialization is complete.

## Keep Startup Failures at Startup

Spring Boot defaults to disallowing circular references. Its `spring.main.allow-circular-references` setting controls whether the bean factory may try early exposure. A standalone Spring Framework context does not read Boot's `application.yml` settings, which is why the test explicitly creates the context it wants to exercise. Its required factory-method cycle fails either way.

```mermaid
flowchart TD
    A["Required dependency"] --> B{"Can remove the cycle"}
    B -->|"Yes"| C["Change the dependency graph"]
    B -->|"Not yet"| D{"Is lookup truly optional or deferred"}
    D -->|"Yes"| E["Use an explicit provider"]
    D -->|"No"| F["Fail startup"]
```
1. **Required dependency** is the starting assumption: the service needs a collaborator to be ready for normal work.
2. **Can remove the cycle** asks whether moving a responsibility or narrowing a boundary can make the graph one-way.
3. On **Yes**, **Change the dependency graph** so Spring can build the real collaborators before traffic arrives.
4. On **Not yet**, **Is lookup truly optional or deferred** asks whether there is a legitimate runtime decision about whether or when to obtain a bean.
5. On **Yes**, **Use an explicit provider** so the lookup is visible at the point that needs it.
6. On **No**, **Fail startup** rather than declaring the application ready with a required collaborator it cannot build.

A common wrong fix is to make the Boot setting below the application's permanent configuration. It permits an early-reference attempt for eligible singletons across the factory. It does not fix the constructor or factory-method cycle in this lesson. For cycles that it does permit, it makes the result depend on when objects are constructed, exposed, and used.

```yaml
spring:
  main:
    allow-circular-references: true # Permits early exposure; does not remove the cycle.
```

After removing the cycle, keep the Boot default. You can omit the property, or make the application's policy explicit:

```yaml
spring:
  main:
    allow-circular-references: false # Fail rather than try early exposure.
```

Another workaround is to put `@Lazy` on an injection point. That supplies a proxy that resolves the target when it is used instead of delivering the target immediately. Annotating only a bean definition as lazy is not the same thing: an eager bean that has a direct requirement for it can still pull it into startup. With a lazy injection point, proxyability still matters, and touching the proxy during construction or initialization can bring the lookup straight back into startup. Neither annotation changes who owns the dependency.

Use `ObjectProvider<T>` when the lookup itself is part of the design. A provider is a handle that asks the factory for a bean later. Checkout still requires stock, but an installation might have no reservation metrics integration. In that case it is reasonable to look up the optional integration only when recording a success. The example below is an alternative configuration to register alongside `CheckoutConfiguration` when you want the reporting wrapper; it is not a replacement for the required `StockService` dependency.

```java
package com.example.checkout;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class ReservationReportingConfiguration {

    @Bean
    ReportingCheckout reportingCheckout(
            CheckoutService checkout, ObjectProvider<ReservationMetrics> metrics) {
        return new ReportingCheckout(checkout, metrics);
    }
}

@FunctionalInterface
interface ReservationMetrics {

    void recordSuccess();
}

final class ReportingCheckout {

    private final CheckoutService checkout;
    private final ObjectProvider<ReservationMetrics> metrics;

    ReportingCheckout(CheckoutService checkout, ObjectProvider<ReservationMetrics> metrics) {
        this.checkout = checkout;
        this.metrics = metrics;
    }

    void submit(String orderId) {
        checkout.submit(orderId);
        metrics.ifAvailable(ReservationMetrics::recordSuccess); // No metrics bean is valid.
    }
}
```

`ifAvailable` is not an exception handler. Absence is valid here; an ambiguous match without a winner, a bean that fails to initialize, or a metrics method that throws is a different condition. In the example, metrics runs after stock changes, so a metrics failure can make the caller see an error even though the reservation was recorded. If the metric is best-effort in your application, isolate and report that failure at the metrics boundary instead of making it look like the reservation failed. Also, a provider does not make an otherwise eager bean definition lazy: it postpones *this lookup*, not the factory's normal eager startup work.

The operational cost of deferring a required dependency is paid on the thread that first needs it. If a target really is deferred, a request thread may have to build it, and other requests that need the same singleton may wait for creation to finish. If creation fails, those requests can fail after the application has already been declared ready. If creation succeeds but two service methods keep calling each other, startup checks cannot stop the recursion. A deploy-time failure is usually easier to diagnose than a fault that occurs on the first heavily used route after deployment.

**Key points**
- `spring.main.allow-circular-references` permits a creation strategy; it does not repair a design.
- `@Lazy` on an injection point can move target lookup from startup to use.
- Use an explicit provider for a legitimate runtime choice, not to hide a mandatory collaborator.
- A deferred failure can hit live traffic after readiness has already passed.

## What Circular Dependencies Are NOT

When the application fails to start, separate three questions: which object must exist, which object must start first, and which operation must happen before another. They sound similar in a bug report, but their fixes are different.

```mermaid
flowchart TD
    A["Two services are involved"] --> B["Creation requirements loop"]
    A --> C["Startup activity needs ordering"]
    A --> D["Calls repeat at runtime"]
```
1. **Two services are involved** is the observation, not the diagnosis. Look at the phase in which the failure appears.
2. **Creation requirements loop** means each required bean lookup eventually asks for a bean still being created. Follow the bean names and change the dependency graph.
3. **Startup activity needs ordering** means two beans can exist, but some work must happen in a particular order. Model the sequencing requirement separately.
4. **Calls repeat at runtime** means the objects already exist but their methods call each other without a stopping condition. Follow the call stack and fix control flow.

### Not a Bean Declaration Order Problem

Moving `brokenStock()` above `brokenCheckout()` changes the listing order, not the arguments of either method. `@Order` can arrange elements of an injected list; it does not satisfy a missing constructor argument. `@DependsOn` expresses that a named bean should be initialized before another one. Adding such a requirement cannot give either constructor an instance that does not yet exist. It can even introduce a new ordering cycle into a graph that did not have one.

### Not the Same as Runtime Recursion

Runtime recursion can happen in a context that starts cleanly. Checkout might invoke a callback, and the callback might submit the same order again. The calls can repeat until the thread runs out of stack even when no bean creation was involved. Look for recurring business method frames rather than a `BeanCurrentlyInCreationException`. Conversely, the broken example has no recursive business method calls at all: checkout asks stock to reserve, and stock's state check does not call `submit`. The factory cannot get far enough to run either method.

### Not a Reason to Make Required Injection Mutable

A setter can allow construction to finish before a collaborator is present. That is a change to the class contract, not just a change in wiring syntax. Now an instance can exist in a state that cannot serve its main purpose. Field injection has a similar timing issue because the object exists before Spring sets the field. Keep required dependencies in constructors so tests and production code build the object under the same assumptions. Use optional configuration only where the object has meaningful behavior without it.

**Key points**
- Ordering annotations cannot repair a loop of required references.
- Runtime recursion and a bean creation cycle have different causes and different stack traces.
- An object that can be constructed is not necessarily an object that is ready to use.

## Putting It All Together

When you are on call, start with the first repeated bean name, not with a configuration flag. Write the shortest path from that bean back to itself. For each arrow, write down what the requesting bean actually needs: a fact, an operation, or an initialization promise. In the checkout case that exercise turns “stock needs checkout” into the more accurate requirement “stock needs to know whether this order is open.”

```mermaid
flowchart LR
    A["Find repeated bean"] --> B["Name each requirement"]
    B --> C["Move order lookup"]
    C --> D["Refresh focused context"]
    D --> E["Exercise both outcomes"]
```
1. **Find repeated bean** identifies the cycle itself rather than the controller or runner that happened to trigger creation.
2. **Name each requirement** distinguishes the reservation operation from the order-state fact. That gives you something concrete to move.
3. **Move order lookup** gives stock a reader that never calls checkout. The stock rule survives without the reverse dependency.
4. **Refresh focused context** checks the real bean definitions without substituting mocks or enabling early references in Boot to get them started.
5. **Exercise both outcomes** verifies that the open order reserves and the non-open order does not. Passing startup alone proves neither behavior.

One production problem remains after the wiring is fixed: order state can change between the read and the reservation. Making the in-memory set concurrent does not make those two operations atomic, meaning they do not succeed or fail as one unit. When both states live in a database, enforce the invariant where the reservation is committed, for example with appropriate locking and a recheck in one transaction. If the order authority is a different service, decide what happens when the state changes or the authority is unavailable; a read over the network is not an atomic guarantee that the state will still be valid when you write.

That distinction is why fixing the graph matters. The change gives you a service that Spring can construct and a rule you can locate and test. It does not turn an order-state lookup into a concurrency guarantee. Keep startup responsible for building the required collaborators, keep stock responsible for its reservation rule, and make the persistence design responsible for preserving that rule when requests overlap.

**Key points**
- Diagnose the shortest cycle and state what each edge is actually for.
- Test real startup wiring separately from the operation's positive and negative cases.
- An acyclic graph makes construction possible; it does not make a read and a write atomic.
