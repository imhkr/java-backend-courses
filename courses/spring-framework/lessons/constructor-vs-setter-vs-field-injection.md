# Constructor vs Setter vs Field Injection

Your checkout endpoint needs to quote a shipping price. The price comes from `ShippingRates`, which returns 499 cents in the running application. `ShippingRates` is a dependency: an object the quote service needs to do its job. In a test, you want to supply a rate of 625 cents so you can check that the service uses the rate it receives.

The first version tells Spring to fill in a field, a variable stored on the service object. It works when Spring creates the service as a bean, which is an object managed by Spring. But when your test creates the same service with `new`, the field stays `null`. The test fails on the first quote, not when it creates the service.

You move the rate dependency into the constructor, the code that initializes a new object. Now the test passes in its own rate, Spring can pass in the application's rate, and neither caller can omit it by accident. The service has the dependency before any caller can ask it for a quote.

Then a storefront asks for a custom shipping label. The quote is still useful without that customization: it can display `499 cents`. You have two different decisions now. What must a caller supply to create a usable service, and what can the service safely default?

**Dependency injection means supplying an object with the collaborators it needs instead of making the object find or create them itself.**

## Decide What Must Exist

Start with what the service promises. A shipping quote must have a price, so `ShippingRates` is mandatory. A custom label is optional because the service can produce a useful label on its own. Make that distinction before deciding where to put an annotation.

With *constructor injection*, the caller supplies the dependency as an argument when creating the object. With *setter injection*, the caller creates the object first, then calls a setter: a method that assigns a value to a field. With *field injection*, Spring writes into a field directly after construction, without calling a setter. All three can supply a required dependency in Spring. Only the constructor makes the dependency an unavoidable part of an ordinary Java call to `new`.

```mermaid
flowchart TD
    Q["Can the service work without it?"]
    R["Require it in the constructor"]
    D["Choose a safe default"]
    F["Keep the choice fixed"]
    S["Allow a separate setup step"]
    Q -->|"No"| R
    Q -->|"Yes"| D
    D -->|"Choose at construction"| F
    D -->|"Choose after construction"| S
```
1. **Can the service work without it?** Ask this separately for the rate and for the custom label. The answers need not match.
2. **Require it in the constructor.** The **No** branch is `ShippingRates`. A caller cannot create the service without supplying a rate source.
3. **Choose a safe default.** The **Yes** branch is a custom label. The default displays the same numeric quote without extra formatting.
4. **Keep the choice fixed.** If the service chooses its labeler at construction, it can hold the chosen labeler in a `final` field.
5. **Allow a separate setup step.** If a caller needs to install the custom labeler after construction, a setter can do that. The default keeps the object usable even if nobody calls it.

The examples use `org.springframework:spring-context`. Each public type belongs in its own Java file. The rate interface is deliberately small: it returns an amount in whole cents and leaves the source of that amount to the caller.

```java
package com.example.shipping;

@FunctionalInterface
public interface ShippingRates {
    int standardCents();
}
```

```java
package com.example.shipping;

import java.util.Objects;

public class QuoteService {
    private final ShippingRates shippingRates;

    public QuoteService(ShippingRates shippingRates) {
        this.shippingRates = Objects.requireNonNull(shippingRates, "shippingRates");
    }

    public int quoteCents() {
        return shippingRates.standardCents();
    }
}
```

There is no `@Autowired` on this constructor. `@Autowired` is the annotation Spring uses to mark dependency injection points explicitly. In an annotation-configured Spring context, a bean with one constructor does not need the annotation on that constructor. Here, Spring sees one constructor and resolves its `ShippingRates` argument. Ordinary Java callers use the same constructor without needing Spring at all.

The constructor signature prevents a caller from leaving out the argument, but Java still lets a caller explicitly pass `null`. The `requireNonNull` check rejects that value during construction rather than letting it cause a failure on a later quote. The `final` field prevents reassignment of the reference in ordinary Java code. It does not freeze the object that the reference points to: `ShippingRates` can still return different prices over time.

**Key points**
- Put dependencies the object needs to work in its constructor.
- In an annotation-configured Spring context, a single constructor does not need `@Autowired`.
- A `final` dependency field fixes the reference, not the referenced object's behavior.

## Write All Three Forms

A Spring application context is the container that registers, creates, and supplies beans. Compare what that container has to do with what an ordinary Java caller has to do. With `QuoteService`, both callers pass the rates into the constructor. The next two versions make that setup a separate step.

```mermaid
flowchart LR
    A["Constructor path"] --> B["Pass rates while creating"]
    B --> G["Ready to quote"]
    C["Setter path"] --> D["Create then call setter"]
    D --> G
    E["Field path"] --> F["Create then write field"]
    F --> G
```
1. **Constructor path:** To **Pass rates while creating**, the caller supplies a `ShippingRates` argument. When the constructor returns, the service is **Ready to quote**.
2. **Setter path:** To **Create then call setter**, the caller first gets an object with no rates and then passes rates into its method. Only after the second step is it **Ready to quote**.
3. **Field path:** To **Create then write field**, Spring first gets an object with no rates and then assigns the field directly. It is **Ready to quote** after the write, not after `new` alone.

### A required setter

This works when Spring manages the bean. `@Autowired` on a setter is required by default, so Spring does not simply leave the object unconfigured if no rates bean exists. The problem is that the Java interface tells a different story: ordinary callers can create the service without providing any rates.

```java
package com.example.shipping;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Autowired;

public class SetterInjectedQuoteService {
    private ShippingRates shippingRates;

    @Autowired
    public void setShippingRates(ShippingRates shippingRates) {
        this.shippingRates = Objects.requireNonNull(shippingRates, "shippingRates");
    }

    public int quoteCents() {
        return shippingRates.standardCents(); // Fails if the caller skipped setup.
    }
}
```

The null check helps only if the setter runs. The public setter also allows a caller to replace the rates after construction. If replacing them is not something the service promises to support, the constructor communicates the intended contract more clearly. A required setter can still be appropriate when you must adapt a class whose construction and configuration are intentionally separate and you cannot change that interface.

### A required field

Field injection removes the setter, but it also removes the dependency from the service's construction interface. Spring can write the private field using Java reflection, which lets framework code inspect and access members at runtime. An ordinary call to `new` does not perform that write.

```java
package com.example.shipping;

import org.springframework.beans.factory.annotation.Autowired;

public class FieldInjectedQuoteService {
    @Autowired
    private ShippingRates shippingRates; // Still null when construction finishes.

    public int quoteCents() {
        return shippingRates.standardCents();
    }
}
```

You get less typing in the class, but callers no longer see what they must supply. A constructor in this version also could not use the injected rates: Spring has not populated the field yet. Do not try to solve that timing problem by putting `final` on an injected field. If the reference should be assigned once as part of construction, put the assignment in the constructor.

### An optional setter

A labeler turns an amount into display text. The example uses the default label if there is no `QuoteLabeler` bean. The service can quote before anyone calls the setter because the field already has a working value.

```java
package com.example.shipping;

@FunctionalInterface
public interface QuoteLabeler {
    String label(int cents);
}
```

```java
package com.example.shipping;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Autowired;

public class SetterConfiguredQuoteService {
    private final ShippingRates shippingRates;
    private QuoteLabeler quoteLabeler = cents -> cents + " cents";

    public SetterConfiguredQuoteService(ShippingRates shippingRates) {
        this.shippingRates = Objects.requireNonNull(shippingRates, "shippingRates");
    }

    @Autowired(required = false)
    public void setQuoteLabeler(QuoteLabeler quoteLabeler) {
        this.quoteLabeler = Objects.requireNonNull(quoteLabeler, "quoteLabeler");
    }

    public String quoteLabel() {
        return quoteLabeler.label(shippingRates.standardCents());
    }
}
```

For this one-argument setter, `required = false` means that if there is no suitable `QuoteLabeler`, Spring skips the method. It does not call the method with `null`. That difference matters: skipping preserves the initialized fallback. It also does not mean Spring can silently ignore several candidates when it cannot choose among them.

Here is a runnable comparison with no server. `refresh()` starts the context and creates ordinary singleton beans that are not marked lazy. A singleton here is one shared instance per bean definition in the container. All four services are created even though the program calls only two of them.

```java
package com.example.shipping;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class InjectionDemo {
    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(
                    QuoteService.class,
                    SetterInjectedQuoteService.class,
                    FieldInjectedQuoteService.class,
                    SetterConfiguredQuoteService.class);
            context.registerBean(ShippingRates.class, () -> () -> 499);
            context.refresh();

            System.out.println(context.getBean(QuoteService.class).quoteCents());
            System.out.println(context.getBean(SetterConfiguredQuoteService.class).quoteLabel());
        }
    }
}
```

The first print writes `499`. The second writes `499 cents`: there is no `QuoteLabeler` registration, so `setQuoteLabeler` is skipped. The outer lambda in `registerBean` tells Spring how to create the rates bean; the inner lambda implements `ShippingRates` and returns the price when called.

**Key points**
- An `@Autowired` setter or field is required by default, even if Java lets a caller omit it.
- An optional setter needs a default that makes the object usable when the setter is skipped.
- A plain call to `new` does not run Spring's field or setter injection.

## Under the Hood

Follow `context.register(QuoteService.class)` from the demo. A *bean definition* is Spring's record of how to create a bean; it is not the bean instance. `AnnotationConfigApplicationContext` extends `GenericApplicationContext`, whose constructor creates the `DefaultListableBeanFactory` that holds those definitions. Refresh uses that existing factory rather than making another one.

The context uses `AnnotatedBeanDefinitionReader` to register explicitly supplied classes. Its annotation infrastructure also registers a definition for `AutowiredAnnotationBeanPostProcessor`. A bean post-processor is a container extension with callbacks during bean creation. This particular processor helps choose constructors and handles `@Autowired` fields and methods. Registering the processor's definition does not run those callbacks yet.

In the sequence, **Context** is `AnnotationConfigApplicationContext`, **Factory** is `DefaultListableBeanFactory`, **Wire** is `AutowiredAnnotationBeanPostProcessor`, **Resolver** is `ConstructorResolver`, and **Quote** is `QuoteService`.

```mermaid
sequenceDiagram
    participant C as Context
    participant F as Factory
    participant W as Wire
    participant R as Resolver
    participant Q as Quote
    C->>F: Obtain and register processors
    C->>F: Pre-instantiate singletons
    F->>W: Ask for constructor candidates
    W-->>F: Return sole constructor
    F->>R: Resolve constructor arguments
    R->>F: Resolve ShippingRates
    F-->>R: Return rates instance
    R->>Q: Invoke constructor with rates
    Q-->>R: Object is constructed
    R-->>F: Return wrapped Quote instance
    F->>W: Process injectable members
    W-->>F: No members to inject
    F->>F: Initialize and cache Quote
    C->>F: Look up QuoteService
    F-->>C: Return cached Quote instance
```
1. **Context** obtains and registers processors with **Factory** during refresh. This creates and installs **Wire** before normal application beans need its callbacks.
2. **Context** asks **Factory** to pre-instantiate singletons. For the quote bean, creation passes through `createBean` and `doCreateBean`, both implemented by `AbstractAutowireCapableBeanFactory`, a superclass of **Factory**.
3. **Factory** asks **Wire** for candidate constructors. **Wire** finds the sole constructor with a parameter and returns it even though the constructor has no `@Autowired`.
4. **Factory** hands argument resolution to **Resolver**. **Resolver** asks **Factory** for a `ShippingRates` dependency. **Factory** finds the matching definition and returns its instance, creating it from the registered supplier if needed.
5. **Resolver** uses Spring's instantiation strategy to invoke the **Quote** constructor with the rates. Java constructs the object, which checks the argument and assigns its `final` field. **Resolver** returns the object to **Factory** in a `BeanWrapper`, a container object that exposes the instance and supports property access.
6. **Factory** moves to property population and calls **Wire** again, this time for injectable fields and methods. **Wire** finds no such members on **Quote**, so there is nothing to assign.
7. **Factory** finishes initialization and stores **Quote** in the singleton cache. The demo does not configure any callbacks that change this bean during initialization.
8. After refresh, the demo calls `getBean` on **Context**. **Context** delegates to **Factory**, which returns the cached **Quote**. It does not invoke the constructor again.

### What changes for a field or a setter?

For `FieldInjectedQuoteService` and `SetterInjectedQuoteService`, the factory first constructs an object with no rates. During `populateBean`, it invokes the processor's `postProcessProperties` callback. `AutowiredAnnotationBeanPostProcessor` uses `InjectionMetadata`, a description of which members need injection. It can cache that information instead of scanning the class on each injection.

The factory receives a `DependencyDescriptor` for the injection point. This describes what the member or constructor parameter asks for, including its type and whether a value is required. `DefaultListableBeanFactory.resolveDependency` uses that information to select a bean. If the required field or setter can be satisfied, the processor sets the field with `Field.set` or invokes the setter with `Method.invoke`. The type may be resolved the same way as a constructor parameter, but the object being injected already exists.

After population, `initializeBean` handles the initialization stage. If the bean declares a Jakarta `@PostConstruct` callback and `CommonAnnotationBeanPostProcessor` is registered, that processor invokes the callback after injection and before `InitializingBean.afterPropertiesSet()`. That order is why an injected field is available in `@PostConstruct` but not in the constructor. It does not make the field available to a test that uses `new` and never runs the container.

In this demo, creation runs on the thread that calls `refresh()`, the `main` thread. The singleton cache in `DefaultSingletonBeanRegistry` holds the finished shared instances. Constructor candidates and injection metadata are cached separately from those instances. A later quote call reads the service's `shippingRates` reference and calls `standardCents()`; it does not repeat the constructor search or the reflective field write. A bean whose creation has been deferred can move this setup to a later lookup, but the order inside creation stays the same.

### See It Yourself

Debug `InjectionDemo` and put a breakpoint in `QuoteService`'s constructor. Inspect `shippingRates`: it already holds the object created by the supplier. Next, break in `AbstractAutowireCapableBeanFactory.populateBean` for `FieldInjectedQuoteService`. Inspect the wrapped bean before property population and its `shippingRates` field is `null`.

Step into `AutowiredAnnotationBeanPostProcessor.postProcessProperties` for that bean, then inspect the field after the callback returns. It now refers to the rates object. Put breakpoints in both setters as well: `setShippingRates` runs, while `setQuoteLabeler` does not. Finally, step past `context.refresh()` and observe that looking up `QuoteService` does not hit the constructor breakpoint a second time.

**Key points**
- Spring resolves constructor arguments before invoking the constructor.
- Spring populates annotated fields and setters after construction and before initialization callbacks.
- The container caches completed singletons; business method calls do not rerun injection.

## Design for Startup and Request Traffic

If the labeler should never change once the application starts, the setter in `SetterConfiguredQuoteService` offers more mutability than you need. You can retain an optional dependency and still choose it in the constructor. `Optional<QuoteLabeler>` represents either a selected labeler or its absence. The service converts that choice into exactly one labeler and keeps the reference final.

```java
package com.example.shipping;

import java.util.Objects;
import java.util.Optional;

public class ImmutableQuoteLabelService {
    private final ShippingRates shippingRates;
    private final QuoteLabeler quoteLabeler;

    public ImmutableQuoteLabelService(
            ShippingRates shippingRates, Optional<QuoteLabeler> quoteLabeler) {
        this.shippingRates = Objects.requireNonNull(shippingRates, "shippingRates");
        this.quoteLabeler = Objects.requireNonNull(quoteLabeler, "quoteLabeler")
                .orElse(cents -> cents + " cents"); // Choose the fallback once.
    }

    public String quoteLabel() {
        return quoteLabeler.label(shippingRates.standardCents());
    }
}
```

Spring supplies `Optional.empty()` when there is no matching labeler and a populated `Optional` when it can select one. A caller using plain Java makes the same choice explicitly. Absence is acceptable; ambiguity is not. If two beans match and Spring cannot select one, treating both as absent would hide a configuration error.

```mermaid
flowchart TD
    A["Create label service"] --> B["Resolve required rates"]
    B -->|"No selectable rates"| C["Fail creation"]
    B -->|"Rates selected"| D["Resolve optional labeler"]
    D -->|"No matching labeler"| E["Choose plain labeler"]
    D -->|"Labeler selected"| F["Keep selected labeler"]
    D -->|"No unique choice"| C
    E --> G["Publish configured service"]
    F --> G
```
1. **Create label service:** Spring starts creating `ImmutableQuoteLabelService` and must **Resolve required rates** before it can call the constructor.
2. **Fail creation:** If required rates cannot be selected, the factory cannot supply the constructor argument. In the default startup path, refresh fails rather than publishing a broken service.
3. **Resolve optional labeler:** With **Rates selected**, Spring also resolves the labeler argument. It distinguishes an absent dependency from a dependency it cannot select.
4. **Choose plain labeler:** With **No matching labeler**, Spring supplies an empty `Optional`, so the constructor chooses the fallback.
5. **Keep selected labeler:** With **Labeler selected**, the constructor keeps the configured implementation instead of the fallback.
6. **Fail creation:** With **No unique choice**, Spring cannot determine which matching labeler to use. It reports the wiring error rather than picking a default.
7. **Publish configured service:** Both successful branches finish construction with a labeler in place. Spring can then expose the initialized singleton to callers.

Failing a context refresh is useful when rates are mandatory. If the deployment forgot to register them, there is no valid quote to serve. If you defer creation of the service and nothing else needs it during startup, the same mistake can instead appear on the first request that needs it. Diagnose the missing or ambiguous dependency named in the error before changing the injection style. Moving rates to a required field or setter does not make the missing bean appear.

Setter mutability has a separate cost under load. The optional setter example is safe to use as a setup mechanism when it runs before the container publishes the bean and callers leave it alone afterward. If an administrative endpoint calls that setter while request threads read the field, the sample provides no synchronization between the write and those reads. Thread visibility now matters: different requests may continue using different labelers. Spring does not turn an injection setter into a live configuration mechanism. If runtime replacement is a real requirement, give it an explicit API with a defined concurrency policy rather than calling the injection method from request code.

Keeping both references `final` avoids concurrent replacement through this service. It does not make the collaborators thread-safe, meaning safe to call from multiple threads at once. A mutable rates implementation still needs to protect its own state. Changing how you inject it will not fix contention or make a slow rate source faster; the quote method still pays the cost of `standardCents()`.

**Key points**
- An optional dependency can be a constructor argument without making the service mutable.
- Missing required beans fail eager creation; deferred creation can move that failure to first use.
- Treat injection setters as setup, not as a concurrent configuration API.

## What Dependency Injection Is NOT

A unit test checks the behavior of a class directly. A context test starts Spring to check container behavior, such as whether Spring can assemble the class from the beans you registered. They answer different questions, even if both tests end by requesting a quote.

```mermaid
flowchart LR
    A["Unit test"] --> B["Supply fake rates"]
    B --> C["Check quote behavior"]
    D["Context test"] --> E["Register beans and refresh"]
    E --> F["Check Spring wiring"]
```
1. **Unit test → Supply fake rates:** Pass a small test implementation to the constructor. This path does not ask Spring to do anything.
2. **Supply fake rates → Check quote behavior:** Assert that the result uses the supplied rate.
3. **Context test → Register beans and refresh:** Give Spring definitions and let it create the objects.
4. **Register beans and refresh → Check Spring wiring:** Observe which dependency Spring selected or what happens when one is missing.

### Not an instruction to annotate every constructor

With a single constructor, the annotation would repeat a choice Spring can already make. With multiple constructors, do not assume Spring will select the one you consider the main entry point. Prefer one clear construction path, or mark the intended constructor explicitly. In this example, the second constructor is a convenience for Java callers supplying a fixed rate; it is not a request for Spring to look up an `int`.

```java
package com.example.shipping;

import java.util.Objects;
import org.springframework.beans.factory.annotation.Autowired;

public class OverloadedQuoteService {
    private final ShippingRates shippingRates;

    @Autowired
    public OverloadedQuoteService(ShippingRates shippingRates) {
        this.shippingRates = Objects.requireNonNull(shippingRates, "shippingRates");
    }

    public OverloadedQuoteService(int fixedCents) {
        this(() -> fixedCents);
    }

    public int quoteCents() {
        return shippingRates.standardCents();
    }
}
```

### Not a way to make a required dependency optional

A bare `@Autowired` field or method is required. A setter marked `required = false` lets Spring skip setup; it does not supply working behavior in the absence of a collaborator. The labeler example works because it has a usable default, not because the annotation makes a null reference safe. If the service cannot quote without rates, keep rates required and make the constructor say so.

### Not a reason to start Spring for every test

A fake is a small test implementation of a dependency. Here, `() -> 625` is enough. Compare that call with the field-injected form: both are ordinary Java, but only one can accept its required collaborator at construction. These tests use `org.junit.jupiter:junit-jupiter`.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class QuoteServiceTest {
    @Test
    void usesTheSuppliedRate() {
        var service = new QuoteService(() -> 625);
        assertEquals(625, service.quoteCents());
    }

    @Test
    void directConstructionDoesNotInjectAField() {
        var service = new FieldInjectedQuoteService(); // No Spring setup occurs.
        assertThrows(NullPointerException.class, service::quoteCents);
    }
}
```

The second test demonstrates the design problem; it is not a behavior you want to preserve in your application. Starting a context for every rate calculation would make these tests do more work than their question demands. Save the context test for the decisions that really belong to Spring.

**Key points**
- If you need overloaded constructors, make Spring's construction path explicit.
- Optional injection is useful only if absence has defined behavior.
- Test business behavior with plain Java and test bean selection with a context.

## Putting It All Together

When refactoring an existing service, start with fields the business methods assume are already present. Move the required ones into the constructor and update the places that create the service. Leave genuinely optional behavior with an explicit fallback. Keep a setter only if separate setup is part of the interface you intend callers to use.

For the shipping example, `QuoteService` is enough if you only need the amount. Use `ImmutableQuoteLabelService` when you also need display text and want the labeler choice fixed during startup. You can verify both the configured case and the missing-rates case without starting an HTTP server.

```mermaid
flowchart LR
    A["Register rates"] --> B["Choose whether to register labeler"]
    B --> C["Refresh context"]
    C --> D["Read quote label"]
    E["Omit required rates"] --> F["Refresh fails"]
```
1. **Register rates:** Give the context a `ShippingRates` definition so it can provide the mandatory constructor argument.
2. **Choose whether to register labeler:** Register a custom labeler to override plain text, or omit it to exercise the fallback.
3. **Refresh context:** Let Spring resolve the arguments and construct the service. The chosen labeler is fixed before the service is available.
4. **Read quote label:** Look up the service and call `quoteLabel()`. This checks the result of the wiring rather than inspecting private fields.
5. **Omit required rates:** In a separate context, register the service but not the rates. **Refresh fails** because there is no valid way to construct the service.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.UnsatisfiedDependencyException;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class QuoteWiringTest {
    @Test
    void usesPlainLabelWhenNoLabelerIsRegistered() {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(ImmutableQuoteLabelService.class);
            context.registerBean(ShippingRates.class, () -> () -> 499);
            context.refresh();

            var service = context.getBean(ImmutableQuoteLabelService.class);
            assertEquals("499 cents", service.quoteLabel());
        }
    }

    @Test
    void usesRegisteredLabelerWhenPresent() {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(ImmutableQuoteLabelService.class);
            context.registerBean(ShippingRates.class, () -> () -> 499);
            context.registerBean(QuoteLabeler.class, () -> cents -> "Shipping: " + cents);
            context.refresh();

            var service = context.getBean(ImmutableQuoteLabelService.class);
            assertEquals("Shipping: 499", service.quoteLabel());
        }
    }

    @Test
    void rejectsMissingRequiredRatesDuringRefresh() {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(ImmutableQuoteLabelService.class);
            assertThrows(UnsatisfiedDependencyException.class, context::refresh);
        }
    }
}
```

The three cases pin down the service's contract: rates must be present, a labeler may be absent, and a supplied labeler takes precedence over the default. You can read that contract from the constructor without reading the Spring setup, and the context tests verify that the real wiring honors it.

**Key points**
- Prefer one constructor that makes the difference between required and optional dependencies visible.
- Keep a setter when separate setup is intentional; avoid hiding required collaborators in injected fields.
- Verify startup failure for missing requirements and usable defaults for absent options.
