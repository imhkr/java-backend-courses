# Singleton

Your store shows a local delivery fee of $4.99 on the quote screen. At checkout, the same address costs $5.99. The quote and checkout services each build their own fee table. A developer changed one table and missed the other.

You move the rules into a `DeliveryFeePolicy`. Now there is one place to edit them, but you still have a design choice: should each service create its own policy, or should the application create one and give both services the same object?

You choose to share a policy whose fee table cannot change after construction. The application checks the table at startup. The quote and checkout services receive the policy when they are created, and each request passes in its own delivery zone.

The result is one checked set of rules for both services in that running application. A second copy of the application still has its own policy, and neither copy remembers the fee a customer was quoted yesterday. Those are different problems with different owners.

**Singleton is a creational pattern that provides one instance within a defined boundary and a controlled way to obtain that instance.**

## Choose Who Owns the Instance

Before choosing an implementation, ask what needs to be shared. In this checkout application, a delivery fee policy maps a zone to a fee in cents. The quote service reports that fee. The checkout service adds it to an order subtotal. They do different jobs, but they should consult the same set of rules.

An instance's *scope* describes where it is reused and for how long. In Spring, a *bean* is an object managed by an `ApplicationContext`, the container that creates objects and connects their dependencies. The default bean scope is singleton: the container shares one instance for a bean definition. A bean definition is the recipe for creating that object, not the object itself.

```mermaid
flowchart LR
    Q["Quote service"] --> P["Delivery fee policy"]
    C["Checkout service"] --> P
    P -->|Reads| F["Fixed fee table"]
```

1. The **Quote service** asks the **Delivery fee policy** for the fee it should show a customer.
2. The **Checkout service** asks the same **Delivery fee policy** for the fee it should add to the subtotal.
3. The **Delivery fee policy** reads the **Fixed fee table**. Neither service can change the shared table. Both services use this policy instead of maintaining their own rules.

Start with ordinary Java. The two zones are the only inputs this version of the policy accepts. The amounts are whole cents so the examples don't have to round fractional dollars.

```java
package com.example.checkout;

public enum Zone {
    LOCAL,
    REMOTE
}
```

```java
package com.example.checkout;

import java.util.Map;

public final class DeliveryFeePolicy {
    private final Map<Zone, Integer> fees;

    public DeliveryFeePolicy(Map<Zone, Integer> fees) {
        this.fees = Map.copyOf(fees); // Later edits to the input cannot change the policy.
        for (var zone : Zone.values()) {
            var amount = this.fees.get(zone);
            if (amount == null || amount < 0) {
                throw new IllegalArgumentException("Missing or negative fee for " + zone);
            }
        }
    }

    public int feeInCents(Zone zone) {
        return fees.get(zone);
    }
}
```

This policy is *immutable*: its rules cannot change after construction. A `final` field alone would only prevent assigning a different map to the field. `Map.copyOf` also gives the policy an unmodifiable table independent of later edits to the input. The keys and values carry no mutable fee data, so there are no nested objects for a caller to edit.

Give each service its dependency through its constructor. This is *constructor injection*: the caller supplies what the object needs instead of the object finding or creating it for itself.

```java
package com.example.checkout;

public final class QuoteService {
    private final DeliveryFeePolicy policy;

    public QuoteService(DeliveryFeePolicy policy) {
        this.policy = policy;
    }

    public int deliveryFeeInCents(Zone zone) {
        return policy.feeInCents(zone); // This request's zone stays in the method.
    }
}
```

```java
package com.example.checkout;

public final class CheckoutService {
    private final DeliveryFeePolicy policy;

    public CheckoutService(DeliveryFeePolicy policy) {
        this.policy = policy;
    }

    public long totalInCents(long subtotalInCents, Zone zone) {
        return Math.addExact(subtotalInCents, policy.feeInCents(zone));
    }
}
```

In Spring, a `@Configuration` class declares how objects fit together. Each `@Bean` method below registers a recipe. A parameter on a `@Bean` method asks Spring to supply a dependency from the container. The two services don't call the policy factory method directly.

```java
package com.example.checkout;

import java.util.Map;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class CheckoutConfiguration {
    @Bean
    DeliveryFeePolicy deliveryFeePolicy() {
        return new DeliveryFeePolicy(Map.of(Zone.LOCAL, 499, Zone.REMOTE, 899));
    }

    @Bean
    QuoteService quoteService(DeliveryFeePolicy policy) {
        return new QuoteService(policy);
    }

    @Bean
    CheckoutService checkoutService(DeliveryFeePolicy policy) {
        return new CheckoutService(policy); // Spring supplies the managed policy.
    }
}
```

The distinction matters with `proxyBeanMethods = false`: Spring does not intercept direct calls between these methods. If `checkoutService` called `deliveryFeePolicy()` itself, that call would execute `new DeliveryFeePolicy(...)` rather than retrieve the managed bean. Method parameters make the dependency explicit and keep construction under the container's control.

Nothing about the policy class requires one instance everywhere. A test can construct one with different fees, and another application can use the class with different rules. If two immutable policies with the same values would be interchangeable for your use case, there is no reason to restrict construction in Java. In this example, sharing is a decision about who creates and validates the production rules.

**Key points**
- Choose the scope from the problem, not from the class name.
- Spring shares one singleton bean instance per bean definition in its owning container.
- Constructor injection keeps the shared lifetime separate from the business code.

## Enforce One Instance in Plain Java

Without a container, the class itself can control access. A classic Singleton uses a private constructor to prevent ordinary callers from creating instances and a static method to hand out the shared one. A static member belongs to the class rather than to any one object.

You might also want *lazy initialization*: don't build the object until someone asks for it. The tempting implementation checks whether a static field is empty, then fills it. The check and the write are separate actions.

```java
package com.example.checkout;

import java.util.Map;

public final class UnsafeJvmDeliveryFees {
    private static UnsafeJvmDeliveryFees current;

    private final DeliveryFeePolicy policy =
            new DeliveryFeePolicy(Map.of(Zone.LOCAL, 499, Zone.REMOTE, 899));

    private UnsafeJvmDeliveryFees() {
    }

    public static UnsafeJvmDeliveryFees instance() {
        if (current == null) { // Two callers can both pass this check.
            current = new UnsafeJvmDeliveryFees();
        }
        return current;
    }

    public int feeInCents(Zone zone) {
        return policy.feeInCents(zone);
    }
}
```

A *race* occurs when the result depends on how concurrent operations are interleaved. This race can break the one-instance guarantee even though the policy itself is immutable.

```mermaid
sequenceDiagram
    participant A as Thread A
    participant B as Thread B
    participant S as Instance slot
    A->>S: Read current
    S-->>A: Null
    B->>S: Read current
    S-->>B: Null
    A->>S: Store first object
    S-->>A: Read back first object
    B->>S: Store second object
    S-->>B: Read back second object
```

1. **Thread A** reads `current` from the **Instance slot** and gets `null`, so it enters the initialization branch.
2. **Thread B** reads the same **Instance slot** before anything is stored. It also gets `null` and enters the branch.
3. **Thread A** constructs and stores its object, then reads it back to return it to its caller.
4. **Thread B** resumes inside the branch it already entered. It constructs a second object, overwrites the **Instance slot**, and returns that second object. The first caller can still hold the first one.

Making `current` `volatile` would address visibility of the field across threads, but it would not turn the check and the construction into one action. Both threads could still read `null` before either writes. A synchronized accessor could protect the entire operation, but for a simple lazy Singleton you can let Java coordinate initialization instead.

The *initialization-on-demand holder* is a nested class that contains the only instance. The outer class exposes the accessor; the nested class constructs the object when that accessor first reads its field. The Java virtual machine, or JVM, coordinates class initialization.

```java
package com.example.checkout;

import java.util.Map;

public final class JvmDeliveryFees {
    private final DeliveryFeePolicy policy =
            new DeliveryFeePolicy(Map.of(Zone.LOCAL, 499, Zone.REMOTE, 899));

    private JvmDeliveryFees() {
    }

    public static JvmDeliveryFees instance() {
        return Holder.INSTANCE; // The first read triggers Holder initialization.
    }

    public int feeInCents(Zone zone) {
        return policy.feeInCents(zone);
    }

    private static final class Holder {
        private static final JvmDeliveryFees INSTANCE = new JvmDeliveryFees();
    }
}
```

Use this as an alternative to the Spring configuration, not as an extra layer around it. The static accessor gives callers a fixed dependency they cannot substitute at construction time. That cost is worth considering even for a small command-line program. If `main` can construct one policy and pass it to its consumers, you may not need a class that forbids other instances at all.

**Key points**
- A private constructor controls ordinary construction, not concurrent access to a static field.
- A null check followed by construction is a race unless the whole operation is coordinated.
- The holder uses JVM class initialization to construct and share one instance safely.

## Under the Hood

### What the JVM Does on the First Call

A *class loader* makes Java classes available to the JVM. The JVM identifies a class by its binary name and its defining class loader. Loading makes the class available; *initialization* runs the work that gives its static fields their initial values. A nested class has its own identity and initialization, even when its source appears inside another class.

When you call `JvmDeliveryFees.instance()`, invoking the static method first requires `JvmDeliveryFees` to be initialized. That does not initialize `Holder`. Inside `instance()`, the compiled code reads `Holder.INSTANCE` with the `getstatic` bytecode instruction. The field contains an object reference, not a value the Java compiler can substitute as a compile-time constant. The first read therefore requires `Holder` to be initialized.

```mermaid
sequenceDiagram
    participant A as First caller
    participant B as Second caller
    participant H as Holder
    A->>H: Read INSTANCE
    H->>H: Start class initialization
    B->>H: Read INSTANCE during init
    Note over B,H: Second caller waits
    H->>H: Assign and finish initialization
    H-->>A: Return initialized instance
    H-->>B: Return same instance
```

1. The **First caller** tries to read `INSTANCE` from **Holder**. The JVM sees that **Holder** has not yet been initialized.
2. **Holder** starts class initialization on the **First caller**'s thread. There is no separate initialization worker in this example.
3. The **Second caller** reaches the same field read while initialization is in progress. It waits rather than running the same initializer or observing the default `null` value.
4. **Holder** constructs `JvmDeliveryFees`, including its policy and fee table, assigns the reference to `INSTANCE`, and completes initialization.
5. The **First caller** and the **Second caller** both obtain that reference. The diagram shows one possible return order; it is the completed initialization, not the return order, that matters.

This gives you *safe publication*: a thread that obtains the instance this way can see the writes made during its construction. Initialization supplies the visibility guarantee; the `final` on `INSTANCE` is not a substitute for coordinating the reads and writes in the unsafe version. After initialization, callers use the field without any lock in your accessor code.

The boundary is the defining class loader, not necessarily the whole JVM. If two independent loaders each define `JvmDeliveryFees` and its holder, they can each initialize a distinct instance. If they both use the same class defined by a common parent loader, they use the same class identity and share its static state.

### What Spring Does Before a Request Arrives

Consider `new AnnotationConfigApplicationContext(CheckoutConfiguration.class)`. This constructor registers the configuration and refreshes the context. The underlying `GenericApplicationContext` already has a `DefaultListableBeanFactory`, the object that holds bean definitions and supplies bean instances. Refresh does not create a fresh bean factory for this context.

During `AbstractApplicationContext.refresh()`, `ConfigurationClassPostProcessor` processes the configuration. It uses `ConfigurationClassBeanDefinitionReader` to register definitions for the `@Bean` methods. At this stage, the definition for `deliveryFeePolicy` describes how to create the policy. Registering the definition does not yet run `new DeliveryFeePolicy(...)`.

Later, `finishBeanFactoryInitialization()` calls into the factory to pre-instantiate non-lazy singletons. These beans are not marked for deferred creation, so Spring builds them during refresh. The example uses the thread that called refresh. It does not depend on a particular order among unrelated bean definitions: when Spring needs the policy to create a service, it resolves that dependency before invoking the service's factory method.

```mermaid
sequenceDiagram
    participant T as Refresh thread
    participant F as Bean factory
    participant R as Singleton registry
    participant C as Checkout config
    T->>F: Pre-create singletons
    F->>R: Look up deliveryFeePolicy
    alt Policy not yet created
        R-->>F: No shared instance
        F->>C: Call deliveryFeePolicy
        C-->>F: Return new policy
        F->>R: Store finished policy
    else Policy already created
        R-->>F: Return existing policy
    end
    F->>C: Call checkoutService with policy
    C-->>F: Return checkout service
    F->>R: Store checkout service
    F-->>T: Return from singleton pre-instantiation
```

1. The **Refresh thread** asks the **Bean factory** to create the ordinary non-lazy singletons. The diagram follows the part of that work that builds the checkout service.
2. The **Bean factory** needs a policy for the `checkoutService` parameter. It resolves the dependency and looks for the bean named `deliveryFeePolicy` in the **Singleton registry**.
3. If the **Singleton registry** has no shared instance, the **Bean factory** creates the policy by invoking `deliveryFeePolicy` on **Checkout config**. The configuration returns a new policy, and the factory registers the finished instance for reuse.
4. If the **Singleton registry** already has the policy, it returns that instance instead. The factory does not invoke `deliveryFeePolicy` again.
5. The **Bean factory** passes the policy to `checkoutService` on **Checkout config**. The configuration constructs the service, whose constructor stores the policy reference, and returns it to the factory.
6. The **Bean factory** registers the finished checkout service in the **Singleton registry** as well. The **Refresh thread** continues once this startup work is complete. The quote service gets the policy through the same dependency-resolution path.

In the code, `AbstractBeanFactory.doGetBean()` handles bean lookup and checks for a shared instance. `DefaultSingletonBeanRegistry` owns the singleton bookkeeping; its completed instances are held in a concurrent map keyed by bean name. If an instance needs to be created, `AbstractAutowireCapableBeanFactory.createBean()` and `doCreateBean()` handle creation. For these definitions, that work includes resolving the factory method's arguments and invoking the method.

The registry coordinates the lifetime of the bean; it does not coordinate calls to its business methods. After startup, `CheckoutService.totalInCents()` reads the reference stored by its constructor and calls `feeInCents()` directly. A request does not look up the policy in the singleton map, rebuild the fee table, or wait for another request using the same policy.

### See It Yourself

For the JVM version, put this entry point alongside the plain Java classes. It asks for the same instance twice and compares object identity, meaning whether the two references point to the same object.

```java
package com.example.checkout;

public final class SingletonTrace {
    public static void main(String[] args) {
        var first = JvmDeliveryFees.instance();
        var second = JvmDeliveryFees.instance();
        System.out.println(first == second);
    }
}
```

With the main classes compiled into `target/classes`, run these commands on a Java 25 HotSpot JVM. The first command lets you find `getstatic` in `instance()`. The second logs class initialization; look for `JvmDeliveryFees$Holder` among the startup messages. The program itself prints `true`.

```bash
javap -c -classpath target/classes com.example.checkout.JvmDeliveryFees
java -Xlog:class+init=info -cp target/classes com.example.checkout.SingletonTrace
```

For Spring, run the test in the final section with breakpoints in `CheckoutConfiguration.deliveryFeePolicy()` and `AbstractAutowireCapableBeanFactory.doCreateBean()`. In the factory, watch for the bean name `deliveryFeePolicy`. The policy factory method is reached once for each of the two context startups, not once for each service or each later bean lookup. Step out to see the registry's creation path on the call stack.

**Key points**
- The holder is initialized on first use, and successful class initialization safely publishes the instance.
- Spring registers creation recipes first, then builds and stores the non-lazy singletons during refresh.
- Once a service has its dependency, business calls use the stored reference rather than the container.

## Keep Request State Out of Shared Objects

The common production mistake is not a broken Singleton accessor. It's putting request data into a field on an otherwise ordinary Spring singleton. A developer wants to reuse the zone in a second method and promotes it from an argument to a field. Tests that call the service one request at a time still pass.

Here's the wrong version of the quote service. If you register it in place of `QuoteService`, all calls to that bean share `currentZone`.

```java
package com.example.checkout;

public final class UnsafeQuoteService {
    private final DeliveryFeePolicy policy;
    private Zone currentZone;

    public UnsafeQuoteService(DeliveryFeePolicy policy) {
        this.policy = policy;
    }

    public int deliveryFeeInCents(Zone zone) {
        currentZone = zone; // This field belongs to the service, not the request.
        return policy.feeInCents(currentZone);
    }
}
```

```mermaid
sequenceDiagram
    participant A as Local request
    participant B as Remote request
    participant Q as Shared quote service
    A->>Q: Set currentZone to LOCAL
    B->>Q: Set currentZone to REMOTE
    A->>Q: Use currentZone for fee
    Q-->>A: Return 899 cents
```

1. The **Local request** invokes the **Shared quote service** and sets `currentZone` to `LOCAL`. Its thread pauses before reading the field again.
2. The **Remote request** enters the same **Shared quote service** and sets `currentZone` to `REMOTE`. The field stores one value for the whole object, not one value per call.
3. The **Local request** resumes and uses the **Shared quote service**'s field to look up a fee. In this interleaving it reads `REMOTE`.
4. The **Shared quote service** returns 899 cents to the **Local request**, which should have received 499. The shared fee table is correct; the service gave it the wrong input.

The right implementation is the earlier `QuoteService`: `return policy.feeInCents(zone);`. Pass the argument to any helper that needs it. Each invocation keeps its own argument, while the shared field holds only the immutable policy. Making `currentZone` `volatile` would not give each request a private field. Synchronizing the whole method could stop this interleaving, but would make unrelated quotes wait for one another to protect state the method doesn't need to store.

There are legitimate reasons to share mutable state, but they require a separate concurrency design. Ask what invariants must hold when multiple callers update it. A lock that protects an entire shared service can turn one slow call into a queue of unrelated requests. In particular, avoid holding such a lock while waiting for a database or a remote service. For the fee calculation, removing the shared mutation is simpler and lets callers proceed independently.

Creation timing also matters under load. The holder delays setup until first access. If construction does expensive work, the first caller pays for it and concurrent callers can wait for initialization. Worse, if a runtime exception escapes the holder's static initialization, the initiating call fails with `ExceptionInInitializerError`; later attempts to use that holder class fail with `NoClassDefFoundError` rather than retrying initialization. That makes it a poor place for network work that you expect to retry. The Spring example validates local rules during startup, so a bad table prevents that application instance from starting instead of breaking its first quote.

A shared object lives longer than a request. If it retains data from every request, that data can stay reachable for as long as the service does. For the same reason, give long-lived resources an explicit owner that can close them on shutdown. This policy owns a small, fixed table and needs no cleanup. Don't infer from that example that a static field is an appropriate owner for an open connection.

**Key points**
- Share immutable rules and keep request data in arguments or local variables.
- Fix accidental shared state by removing it before reaching for a lock.
- Decide whether construction cost and failure belong at startup or on first use.

## What Singleton Is NOT

A *replica* is a separately running copy of the application. Suppose you run two replicas so one can still serve requests if the other stops. Each replica runs in its own process, creates its own Spring context, and builds its own policy.

```mermaid
flowchart LR
    A["Replica A"] --> PA["Policy A"]
    B["Replica B"] --> PB["Policy B"]
```

1. **Replica A** creates and uses **Policy A**. Its quote and checkout services share that instance inside its context.
2. **Replica B** creates and uses **Policy B**. Its services can calculate the same fees, but they have a different object.
3. **Policy A** and **Policy B** stay in their respective processes. There is no shared Java reference between the replicas.

### Not a Requirement for Global Access

How long an object lives and how callers obtain it are separate choices. The Spring policy is shared, but `QuoteService` does not call a static accessor or look up the container. Its constructor tells you exactly what it needs. You can test it with a different fee table without resetting a static field or relying on test execution order.

Prefer that explicit dependency when you control construction of the consumer. A globally callable accessor is useful only when that access model is itself part of the design. It is not a perk you need to add merely because an object is reused.

### Not One Object per Java Type

Spring associates singleton identity with the bean definition in its owning container, not the class. You could register two separate definitions that each create a `DeliveryFeePolicy`, one for home delivery and one for business delivery. Each definition could have singleton scope. An injection point would then need a way to select the intended policy when more than one candidate matches.

The same distinction applies to manually constructed objects: Spring does not intercept `new DeliveryFeePolicy(...)` to prevent additional instances. The container controls the instances it manages, not every use of the type.

### Not a Fleet-Wide Guarantee

A singleton cannot ensure that two replicas use the same version of the rules. During a rollout, a quote might go to the old replica and checkout to the new one. Both replicas can be internally consistent and still disagree. If the requirement is to honor an accepted quote, record the quoted amount or the applicable rule version and use it at checkout. Sharing a local reference cannot recover a past decision.

Likewise, a lock on a singleton service only coordinates threads sharing that object. If two replicas must not create the same order twice, put the uniqueness rule in a system both access, such as a database constraint on a shared order key.

**Key points**
- Shared lifetime does not require a global accessor.
- Bean identity is not the same as Java type identity.
- An in-process instance cannot enforce agreement between replicas or preserve a past quote.

## Putting It All Together

For this checkout application, keep `DeliveryFeePolicy` as an ordinary immutable Java class. Let Spring create and validate one policy for the context, and inject it into the two services. Reserve the holder implementation for cases without a container where the class itself really must enforce one instance for ordinary callers.

Verify two things separately. An identity check confirms what the container shares. Behavior checks confirm what the customer sees: the quote and checkout should agree on the delivery fee, and the quote service should accept a different policy when constructed on its own.

```mermaid
flowchart LR
    T["Scope test"] --> A["First context"]
    T --> B["Second context"]
    A --> PA["First policy"]
    B --> PB["Second policy"]
    PA --> I["Identity assertions"]
    PB --> I
```

1. The **Scope test** starts the **First context** and the **Second context** with the same configuration. Each context loads its own definitions and runs its own startup.
2. The **First context** creates the **First policy**. A lookup by type and a lookup by name both return that policy.
3. The **Second context** creates the **Second policy** with the same fee values, but with a separate call to the factory method.
4. The **Identity assertions** verify that the two lookups within the **First context** return the same object and that the **Second policy** is a different object. They make no claim that distinct instances must have different values.

```java
package com.example.checkout;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertSame;

import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

class SingletonScopeTest {
    @Test
    void sharesOnePolicyWithinEachContext() {
        try (var first = new AnnotationConfigApplicationContext(CheckoutConfiguration.class);
             var second = new AnnotationConfigApplicationContext(CheckoutConfiguration.class)) {
            var firstPolicy = first.getBean(DeliveryFeePolicy.class);
            assertSame(firstPolicy, first.getBean("deliveryFeePolicy", DeliveryFeePolicy.class));
            assertNotSame(firstPolicy, second.getBean(DeliveryFeePolicy.class));

            var quotes = first.getBean(QuoteService.class);
            var checkout = first.getBean(CheckoutService.class);
            assertEquals(499, quotes.deliveryFeeInCents(Zone.LOCAL));
            assertEquals(5_499L, checkout.totalInCents(5_000L, Zone.LOCAL));
        }
    }

    @Test
    void acceptsADifferentPolicyWithoutStartingSpring() {
        var policy = new DeliveryFeePolicy(Map.of(Zone.LOCAL, 250, Zone.REMOTE, 750));
        var quotes = new QuoteService(policy);
        assertEquals(250, quotes.deliveryFeeInCents(Zone.LOCAL));
    }
}
```

The first test establishes the sharing boundary without starting a web server. The second test checks that the quote service returns the supplied policy's fee for the tested zone; it does not rule out every possible global lookup. It would catch a change that made the service ignore the supplied policy and always use the production fees.

When you review a proposed Singleton, ask who owns it, what can change after construction, and what happens when two callers arrive at once. Then ask whether a second context or process is supposed to share the same guarantee. For the fee policy, the answers are concrete: Spring owns the production instance, the rules don't change, parallel calls use separate inputs, and another process owns a different instance.

**Key points**
- Share a managed dependency when one owner should construct and validate it.
- Test object identity within the intended scope and business behavior separately.
- Reach for a Java-level Singleton only when restricting construction is part of the requirement.
