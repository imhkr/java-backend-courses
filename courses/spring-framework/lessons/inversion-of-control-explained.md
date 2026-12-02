# Inversion of Control Explained

Your checkout service charges 500 cents to ship an order. It creates the flat-rate rule itself, which works as long as every storefront charges the same price.

Then a second storefront starts charging 450 cents per parcel. Two parcels should cost 900 cents there and still cost 500 cents at the original storefront. The service knows how to produce a quote, but it has also taken on a decision that belongs to the storefront: which rule to use.

You change the service to accept a rule in its constructor. It still checks the parcel count and returns a price. Now the original storefront can give it the flat rule and the new storefront can give it the per-parcel rule.

You can connect these objects yourself in `main`, the program’s entry point. In a Spring application, you can describe the connections and let Spring make them at startup. The quote calculation stays the same either way.

**Inversion of control (IoC) means giving an outside caller or framework control over work your code would otherwise do itself, such as choosing and assembling the objects it needs.**

## Who Chooses the Shipping Rate?

A *dependency* is something an object needs to do its job. The quote service needs a rule that accepts a parcel count and returns a fee in cents. A Java interface gives the two storefront rules a common contract.

```java
package com.example.shipping;

public interface ShippingRate {
    long feeInCents(int parcelCount);
}
```

```java
package com.example.shipping;

public class FlatShipmentRate implements ShippingRate {
    @Override
    public long feeInCents(int parcelCount) {
        return 500L;
    }
}
```

```java
package com.example.shipping;

public final class PerParcelRate implements ShippingRate {
    @Override
    public long feeInCents(int parcelCount) {
        return 450L * parcelCount;
    }
}
```

*Coupling* describes what one piece of code depends on in another. This service declares its field as `ShippingRate`, but it still depends on the concrete `FlatShipmentRate` class because it constructs one. Moving that `new` into a private method would move the line, not the decision.

```java
package com.example.shipping;

public final class HardwiredQuoteService {
    private final ShippingRate rate = new FlatShipmentRate(); // The service chooses.

    public long quoteInCents(int parcelCount) {
        if (parcelCount < 1) {
            throw new IllegalArgumentException("At least one parcel is required");
        }
        return rate.feeInCents(parcelCount);
    }
}
```

Inheritance introduces *is-a* coupling: Java lets you use the subclass wherever its parent type is expected. Extending `FlatShipmentRate` to reuse a calculation makes the quote service itself a rate. A caller can then invoke the inherited `feeInCents` method directly, bypassing `quoteInCents` and its validation.

```java
package com.example.shipping;

public final class InheritedQuoteService extends FlatShipmentRate { // Exposes the rate API.
    public long quoteInCents(int parcelCount) {
        if (parcelCount < 1) {
            throw new IllegalArgumentException("At least one parcel is required");
        }
        return feeInCents(parcelCount);
    }
}
```

The relationship you want is *has-a*: the quote service holds a rate and asks it to calculate the fee. Building an object from collaborators this way is *composition*. Supplying a collaborator from outside is *dependency injection* (DI). Here it’s *constructor injection* because the service receives the rate through its constructor.

```java
package com.example.shipping;

import java.util.Objects;

public final class QuoteService {
    private final ShippingRate rate;

    public QuoteService(ShippingRate rate) {
        this.rate = Objects.requireNonNull(rate, "rate"); // The caller chooses.
    }

    public long quoteInCents(int parcelCount) {
        if (parcelCount < 1) {
            throw new IllegalArgumentException("At least one parcel is required");
        }
        return rate.feeInCents(parcelCount);
    }
}
```

```mermaid
classDiagram
    ShippingRate <|.. FlatShipmentRate
    ShippingRate <|.. PerParcelRate
    FlatShipmentRate <|-- InheritedQuoteService
    QuoteService --> ShippingRate : holds
```

1. `FlatShipmentRate` implements `ShippingRate`. Callers can use it through the rate interface without knowing that it always returns 500 cents.
2. `PerParcelRate` also implements `ShippingRate`. It accepts the same input and returns the same unit, but calculates the fee per parcel.
3. `InheritedQuoteService` extends `FlatShipmentRate`. Java treats it as a flat rate even though its intended job is to validate and quote a shipment.
4. `QuoteService` holds a `ShippingRate`. It delegates the calculation without exposing the rate’s methods as part of its own interface.

The goal isn’t to remove all coupling. `QuoteService` still relies on a rate accepting a parcel count and returning cents. That’s a useful dependency. It no longer relies on the flat-rate implementation or needs to know what the second storefront charges.

**Key points**
- *Is-a* makes a type usable in place of another; *has-a* lets an object delegate to a collaborator.
- An interface doesn’t remove a concrete dependency if the consumer still creates the implementation.
- Constructor injection makes the dependency visible and moves the choice outside the consumer.

## Wire by Hand or with Spring

*Wiring* means creating objects and connecting them to their dependencies. In plain Java, `main` can wire both versions of the quote service. It chooses the rate once for each service, not once for each quote.

```java
package com.example.shipping;

public final class ManualQuoteDemo {
    public static void main(String[] args) {
        QuoteService original = new QuoteService(new FlatShipmentRate());
        QuoteService parcel = new QuoteService(new PerParcelRate());

        System.out.println(original.quoteInCents(2));
        System.out.println(parcel.quoteInCents(2));
    }
}
```

This prints `500` and then `900`. The service gets its dependency through its constructor, so this is DI even though there’s no Spring code. For a small program with a few connections, manual wiring may be all you need.

An *IoC container* reads configuration, assembles objects, and manages their creation and cleanup. Spring calls an object it manages a *bean*. A *bean definition* is the recipe for obtaining and managing a bean, not the object itself. `@Configuration` marks a class that supplies configuration, and `@Bean` marks a method Spring can call to produce a bean.

```java
package com.example.shipping;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class QuoteConfiguration {
    @Bean
    public QuoteService quoteService(ShippingRate rate) { // Spring supplies the argument.
        return new QuoteService(rate);
    }

    @Bean
    public ShippingRate shippingRate() {
        return new PerParcelRate();
    }
}
```

`AnnotationConfigApplicationContext` is a Spring container you can start with annotation-based Java configuration. The example registers only `QuoteConfiguration`, so Spring has one rate to choose from. The entry point retrieves the assembled service and calls it. The quote prints `900`, and the `try` closes the context when the demo finishes.

```java
package com.example.shipping;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class SpringQuoteDemo {
    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext(QuoteConfiguration.class)) {
            QuoteService service = context.getBean(QuoteService.class);
            System.out.println(service.quoteInCents(2));
        }
    }
}
```

```mermaid
flowchart LR
    Manual["Manual main"] --> New["Explicit construction"]
    New --> Service["QuoteService"]
    Spring["Spring main"] --> Context["Application context"]
    Context --> Methods["QuoteConfiguration methods"]
    Methods --> Service
```

1. `Manual main` uses `Explicit construction`: it calls `new` for the rate and supplies it to the service constructor.
2. `Explicit construction` produces a ready `QuoteService`. There’s no container involved.
3. `Spring main` starts an `Application context` instead of making the rate itself.
4. `Application context` reads the `QuoteConfiguration methods` and calls them with the dependencies they declare.
5. `QuoteConfiguration methods` produce the same `QuoteService` type. The programs create separate instances, but neither needs a different service class.

`BeanFactory` is Spring’s core interface for obtaining beans, including through `getBean`. `ApplicationContext` extends that capability with application events, resource loading, and localized messages. The context used here also coordinates startup: it discovers and runs configuration processors and creates the shared beans that aren’t deferred. A raw `DefaultListableBeanFactory` can create and initialize beans, but doesn’t set up that same startup process on its own.

If infrastructure code only needs bean lookup, `BeanFactory` is the smaller interface. If it also needs to publish an application event or load a resource, `ApplicationContext` offers those operations. `QuoteService` needs neither interface. Its constructor asks for the thing it uses: a `ShippingRate`.

**Key points**
- DI supplies collaborators; an IoC container can also assemble, share, and clean up beans.
- `BeanFactory` provides core bean access; `ApplicationContext` adds application services and coordinates container startup.
- A service that only needs a rate should accept a rate, not a container.

## Under the Hood

The important change happens before the first quote. The context turns the `@Bean` methods into definitions, then uses those definitions to create the service and its rate. In this command-line demo, `main` does the startup work on its own thread; there is no web server.

```mermaid
sequenceDiagram
    participant Main as Main
    participant Ctx as Context
    participant Proc as Processor
    participant Fac as Factory
    participant Config as Quote config
    Main->>Ctx: Construct context
    Ctx->>Fac: Register config
    Ctx->>Proc: Process config
    Proc->>Fac: Register bean definitions
    Ctx->>Fac: Create eager singletons
    opt Rate not yet cached
        Fac->>Config: Call shippingRate
        Config-->>Fac: PerParcelRate
    end
    Fac->>Config: Call quoteService with rate
    Config-->>Fac: QuoteService
    Ctx-->>Main: Context ready
    Main->>Ctx: Get QuoteService
    Ctx->>Fac: Find bean by type
    Fac-->>Ctx: Shared QuoteService
    Ctx-->>Main: Shared QuoteService
```

1. `Main` constructs `Context`. Its `GenericApplicationContext` superclass creates the `DefaultListableBeanFactory` shown as `Factory`.
2. `Context` registers the `QuoteConfiguration` class with `Factory`, then calls `refresh()`, the startup procedure. This context uses the factory it already created.
3. During refresh, `Context` runs `Processor`, the `ConfigurationClassPostProcessor`, to read the registered configuration. No component scan is needed for this example.
4. `Processor` uses `ConfigurationClassBeanDefinitionReader` to register the two method recipes with `Factory`. The factory’s `beanDefinitionMap` indexes definitions by bean name.
5. `Context` calls `preInstantiateSingletons()` on `Factory`. A *singleton* here is one shared instance for a bean definition in this container. *Eager* means it is built at startup, not on its first use.
6. To call `quoteService`, `Factory` uses `resolveDependency()` to find a `ShippingRate`. If the rate isn’t cached yet, `Factory` calls `shippingRate` on `Quote config`, which returns a `PerParcelRate`. Otherwise it reuses the rate already created in this startup pass.
7. `Factory` passes the rate to `quoteService` on `Quote config`. Your method calls `new QuoteService(rate)` and returns the result. Spring supplies the factory method argument; your Java code calls the service constructor.
8. `Factory` keeps the initialized service in the singleton registry’s `singletonObjects` map. `Context` returns control to `Main` when refresh completes.
9. `Main` calls `getBean` on `Context`, which asks `Factory` to find the bean by type. `Factory` returns the existing `QuoteService` through `Context` to `Main`.

When `main` calls `quoteInCents(2)`, Java follows the stored rate reference. Spring doesn’t search for a rate again. Putting `shippingRate()` below `quoteService()` in the file is also harmless: the parameter declares what must be available before the method can run.

### When Initialization and Cleanup Run

A *lifecycle callback* is a method the container calls at a stage in a bean’s life. After constructing a bean and applying dependency injection, Spring’s `CommonAnnotationBeanPostProcessor` invokes its Jakarta `@PostConstruct` method, if it has one. If the bean implements `InitializingBean`, Spring calls `afterPropertiesSet()` after any separate `@PostConstruct` callback. If `afterPropertiesSet()` itself is annotated with `@PostConstruct`, Spring invokes it only once. Both are initialization callbacks, not constructor calls. The plain arithmetic rates need neither; this wrapper prints the order so you can observe it.

```java
package com.example.shipping;

import jakarta.annotation.PostConstruct;
import org.springframework.beans.factory.InitializingBean;

public final class LifecycleTracingRate implements ShippingRate, InitializingBean, AutoCloseable {
    private final ShippingRate delegate;

    public LifecycleTracingRate(ShippingRate delegate) {
        this.delegate = delegate;
    }

    @PostConstruct
    public void afterInjection() {
        System.out.println("rate: @PostConstruct");
    }

    @Override
    public void afterPropertiesSet() {
        System.out.println("rate: afterPropertiesSet");
    }

    @Override
    public long feeInCents(int parcelCount) {
        return delegate.feeInCents(parcelCount);
    }

    @Override
    public void close() {
        System.out.println("rate: close");
    }
}
```

The storefront configuration below registers `close` as the bean’s destruction method. Closing that context calls it for the managed rate. If you construct the same rate yourself and never register it, Spring runs neither initialization callback and won’t close it. The creating code owns any setup and cleanup; the manual check uses `try`-with-resources to call `close()`. Giving a manual object to a managed service does not make the object a bean.

### See It Yourself

Break in `QuoteConfiguration.shippingRate`, `QuoteConfiguration.quoteService`, and `QuoteService.quoteInCents`. Run `SpringQuoteDemo`. The rate factory runs before the service factory, and both run before the context constructor returns. At the quote breakpoint, the call stack leads back to `SpringQuoteDemo.main`, not to a rate lookup. For the callback order, run `StorefrontQuoteCheck` at the end of the lesson and compare its manual and managed runs.

**Key points**
- Refresh registers recipes and creates eager singletons; the recipe and instance maps hold different things.
- A factory method’s parameters drive dependency order, not its position in the source file.
- `@PostConstruct` runs after injection and before `afterPropertiesSet()`; cleanup belongs to the code or container that owns the instance.

## Choose a Rate at the Right Time

When both storefronts share a context, Spring needs to distinguish two beans with the same `ShippingRate` type. An *injection point* is a place where Spring supplies a dependency, such as a factory method parameter. A *candidate* is a bean eligible for that point. Here the standard quote service uses the preferred rate for an unqualified request, while the parcel quote service asks for one specific candidate.

```java
package com.example.shipping;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;

@Configuration(proxyBeanMethods = false)
public class StorefrontQuoteConfiguration {
    @Bean
    @Primary
    public ShippingRate flatRate() {
        return new FlatShipmentRate();
    }

    @Bean(destroyMethod = "close")
    public LifecycleTracingRate perParcelRate() {
        return new LifecycleTracingRate(new PerParcelRate());
    }

    @Bean
    public QuoteService standardQuotes(ShippingRate rate) {
        return new QuoteService(rate);
    }

    @Bean
    public QuoteService parcelQuotes(@Qualifier("perParcelRate") ShippingRate rate) {
        return new QuoteService(rate); // Only this injection point asks for the parcel rate.
    }

    @Bean
    public StorefrontQuotes storefrontQuotes(
            @Qualifier("standardQuotes") QuoteService standard,
            @Qualifier("parcelQuotes") QuoteService parcel) {
        return new StorefrontQuotes(standard, parcel);
    }
}
```

`@Qualifier` narrows the type-matched candidates. Here `perParcelRate` matches the bean name, so `flatRate` isn’t a candidate for `parcelQuotes`, even though it’s marked `@Primary`. `@Primary` prefers one eligible bean when Spring needs a single value; it doesn’t override an explicit qualifier. That’s how you choose the parcel rate for this service without making it the default elsewhere.

Try removing `@Primary` and starting this configuration again. Both rates now qualify for the unqualified `standardQuotes(ShippingRate rate)` parameter, with no winner. Look for `NoUniqueBeanDefinitionException` in the startup error. Start your diagnosis with the required type, qualifiers, and registered candidates, not with the parameter name.

- **Default eligibility:** With `@Primary` still removed, change the parcel annotation to `@Bean(defaultCandidate = false, destroyMethod = "close")`. The parcel bean no longer participates in plain type-only injection. `standardQuotes` gets the flat rate, while the explicitly qualified `parcelQuotes` still gets the parcel rate.
- **Name matching:** Restore the original parcel annotation but leave `@Primary` off. Rename the parameter of `standardQuotes` from `rate` to `flatRate`, including its use in the method body. With parameter names retained by `-parameters`, Spring can match the eligible bean by name when no stronger selection decides the choice. Use a qualifier when a particular implementation is a requirement, not just a naming convention.

With `proxyBeanMethods = false`, calling `perParcelRate()` yourself inside another factory method would be an ordinary Java call. It would create a separate rate that Spring does not manage. The qualified parameter asks for the managed instance instead, so its initialization and cleanup belong to the context.

The qualifiers choose what goes into each service **at startup**. They do not choose a service for a customer **at request time**. For that second decision, pass the storefront into the method and select between the two services already wired.

```java
package com.example.shipping;

public final class StorefrontQuotes {
    public enum Storefront {
        ORIGINAL, PARCEL
    }

    private final QuoteService standard;
    private final QuoteService parcel;

    public StorefrontQuotes(QuoteService standard, QuoteService parcel) {
        this.standard = standard;
        this.parcel = parcel;
    }

    public long quoteInCents(Storefront storefront, int parcelCount) {
        QuoteService selected = switch (storefront) { // The choice belongs to this call.
            case ORIGINAL -> standard;
            case PARCEL -> parcel;
        };
        return selected.quoteInCents(parcelCount);
    }
}
```

```mermaid
flowchart LR
    Request["Storefront and parcel count"] --> Router["StorefrontQuotes"]
    Router -->|ORIGINAL| Standard["standardQuotes"]
    Router -->|PARCEL| Parcel["parcelQuotes"]
    Standard --> Flat["500 cents for two parcels"]
    Parcel --> Per["900 cents for two parcels"]
```

1. `Storefront and parcel count` arrive together as method arguments. The caller supplies the facts for this quote.
2. `StorefrontQuotes` sends `ORIGINAL` to `standardQuotes`, using the reference injected at startup.
3. `StorefrontQuotes` sends `PARCEL` to `parcelQuotes`, using the other reference. Neither branch asks Spring to find a rate.
4. `standardQuotes` uses the flat rule, so the result is `500 cents for two parcels`.
5. `parcelQuotes` uses the per-parcel rule, so the result is `900 cents for two parcels`.

The demos run one call at a time. In a deployed web application, requests can overlap on the same singleton. The following version stores the request’s storefront in a shared field instead of passing it straight through.

```java
package com.example.shipping;

import com.example.shipping.StorefrontQuotes.Storefront;

public final class StatefulStorefrontQuotes {
    private final StorefrontQuotes quotes;
    private Storefront currentStorefront;

    public StatefulStorefrontQuotes(StorefrontQuotes quotes) {
        this.quotes = quotes;
    }

    public long quoteInCents(Storefront storefront, int parcelCount) {
        currentStorefront = storefront; // An overlapping request can replace this value.
        return quotes.quoteInCents(currentStorefront, parcelCount);
    }
}
```

Request A writes `ORIGINAL`. Request B writes `PARCEL` before A reads the field. A can now quote 900 cents instead of 500. In `StorefrontQuotes`, the method parameter and local variable belong to each call, while the fields contain only stable service references. That avoids this race without serializing requests. It does not make a stateful collaborator thread-safe or stop a slow carrier call from holding up the thread that makes it.

**Key points**
- Use `@Qualifier` for a local choice and `@Primary` for a preferred eligible bean.
- `defaultCandidate = false` keeps a bean out of plain type-only injection; it can still match a qualifier.
- Wire the available services at startup and pass the storefront as data on each call.
- A singleton shares its fields across callers; don’t put the current request in one.

## What Inversion of Control Is NOT

### Not Another Name for Dependency Injection

IoC answers *who controls the work?* DI answers *how does the dependency reach the object?* Both demos invert the choice from `QuoteService`’s perspective: something outside the service supplies its rate. Only the Spring demo delegates assembly to a container. Sharing instances and invoking cleanup callbacks are container responsibilities, not features of a Java constructor.

### Not a Requirement to Look Up Every Dependency

A *service locator* is a registry a consumer calls to find its collaborators. This version receives an `ApplicationContext` through its constructor, but its real pricing dependency is hidden in the method body.

```java
package com.example.shipping;

import org.springframework.context.ApplicationContext;

public final class LookupQuoteService {
    private final ApplicationContext context;

    public LookupQuoteService(ApplicationContext context) {
        this.context = context;
    }

    public long quoteInCents(int parcelCount) {
        if (parcelCount < 1) {
            throw new IllegalArgumentException("At least one parcel is required");
        }
        ShippingRate rate = context.getBean(ShippingRate.class); // Selection waits for a quote.
        return rate.feeInCents(parcelCount);
    }
}
```

```mermaid
flowchart LR
    Entry["Entry point"] --> Ready["Ready QuoteService"]
    Ready --> Injected["Injected ShippingRate"]
    Hidden["LookupQuoteService"] -->|Valid parcel count| Lookup["Lookup after validation"]
    Hidden -->|Invalid parcel count| Invalid["IllegalArgumentException"]
    Lookup --> Result["Rate found or lookup fails"]
```

1. `Entry point` retrieves a `Ready QuoteService` after the context has started. The entry point knows about Spring so the service doesn’t have to.
2. `Ready QuoteService` calls its `Injected ShippingRate` through a stored reference; its constructor already declares that dependency.
3. `LookupQuoteService` throws `IllegalArgumentException` for counts below one. For valid counts, it performs `Lookup after validation` on every call. Its constructor requires a registry but doesn’t tell you a rate must be registered.
4. `Lookup after validation` leads to `Rate found or lookup fails`. If no other bean requires the missing rate, startup can succeed and the first call with a valid count can fail at lookup.

### Not a Ban on `new`

The working configuration calls `new QuoteService(rate)`. That line is in the right place because configuration owns assembly. The service still calls `new IllegalArgumentException(...)` for an invalid parcel count. That decision belongs to the service, and the exception doesn’t need to be a bean. Use the container for objects whose wiring or lifecycle it needs to manage, not for every value your program creates.

**Key points**
- DI can implement IoC without using Spring.
- Look up the assembled service at the application boundary, not its required dependencies inside business logic.
- Ask who should own a construction decision, not whether the code contains `new`.

## Putting It All Together

Check the service with a rate that returns a distinctive result. This verifies that the service uses the supplied collaborator and passes it the parcel count. It doesn’t verify that Spring selects the intended rule.

```java
package com.example.shipping;

public final class QuoteServiceCheck {
    public static void main(String[] args) {
        ShippingRate testRate = parcelCount -> {
            if (parcelCount != 2) {
                throw new AssertionError("Unexpected parcel count: " + parcelCount);
            }
            return 700L;
        };

        long actual = new QuoteService(testRate).quoteInCents(2);
        if (actual != 700L) {
            throw new AssertionError("Expected 700 cents, got " + actual);
        }
    }
}
```

Check the storefront configuration separately. The first `try` creates the tracing rate by hand: it prints `manual: 900` and then `rate: close`, with no initialization messages. The second `try` starts Spring: `@PostConstruct` prints first, then `afterPropertiesSet`, then `managed: 500 / 900`. The managed `rate: close` prints when the context closes.

```java
package com.example.shipping;

import com.example.shipping.StorefrontQuotes.Storefront;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class StorefrontQuoteCheck {
    public static void main(String[] args) {
        try (var rate = new LifecycleTracingRate(new PerParcelRate())) {
            System.out.println("manual: " + new QuoteService(rate).quoteInCents(2));
        }

        try (var context = new AnnotationConfigApplicationContext(StorefrontQuoteConfiguration.class)) {
            StorefrontQuotes quotes = context.getBean(StorefrontQuotes.class);
            long original = quotes.quoteInCents(Storefront.ORIGINAL, 2);
            long parcel = quotes.quoteInCents(Storefront.PARCEL, 2);
            if (original != 500L || parcel != 900L) {
                throw new AssertionError("Unexpected quotes: " + original + " / " + parcel);
            }
            System.out.println("managed: " + original + " / " + parcel);
        }
    }
}
```

```mermaid
flowchart LR
    Check["QuoteServiceCheck"] --> Demo["SpringQuoteDemo"]
    Demo --> Stores["StorefrontQuoteCheck"]
```

1. `QuoteServiceCheck` verifies that the service delegates to an injected rate without starting Spring.
2. `SpringQuoteDemo` exercises one rate and one service in a container. It should print `900`.
3. `StorefrontQuoteCheck` exercises both storefronts in one context and shows who invokes the lifecycle callbacks. The arrows indicate the order to run the checks, not calls between the programs.

Put each public top-level type in a matching file under `src/main/java/com/example/shipping`. This `pom.xml` pins Spring Framework 7.1.0 as the course baseline and retains Java parameter names for the name-matching exercise. No `application.yml` is needed: all wiring is in Java, and the demo doesn’t start a server.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>shipping-quotes</artifactId>
    <version>1.0.0</version>
    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <maven.compiler.parameters>true</maven.compiler.parameters>
        <spring-framework.version>7.1.0</spring-framework.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-context</artifactId>
            <version>${spring-framework.version}</version>
        </dependency>
        <dependency>
            <groupId>jakarta.annotation</groupId>
            <artifactId>jakarta.annotation-api</artifactId>
            <version>3.0.0</version>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
        </plugins>
    </build>
</project>
```

Run these commands from the project directory in Bash. Use Maven 3.9 or newer and check that both `mvn -v` and `java -version` report Java 25 before debugging the code. If Maven uses a different JDK, point `JAVA_HOME` at JDK 25 and put its `bin` directory first on `PATH`. A dependency resolution error is separate: check that your Maven repository can serve the pinned patch, or set `spring-framework.version` to the 7.1 patch provided by your course environment.

```bash
mvn -v
java -version
mvn -q compile dependency:copy-dependencies
java -cp target/classes com.example.shipping.QuoteServiceCheck
java -cp target/classes com.example.shipping.ManualQuoteDemo
java -cp 'target/classes:target/dependency/*' com.example.shipping.SpringQuoteDemo
java -cp 'target/classes:target/dependency/*' com.example.shipping.StorefrontQuoteCheck
```

If you don’t have JDK 25 yet, you can still run the plain Java exercise with JDK 17 or 21. This bypasses Maven and Spring; it verifies the design, not the container wiring.

```bash
mkdir -p target/plain
javac -d target/plain src/main/java/com/example/shipping/{ShippingRate,FlatShipmentRate,PerParcelRate,QuoteService,ManualQuoteDemo,QuoteServiceCheck}.java
java -cp target/plain com.example.shipping.ManualQuoteDemo
java -cp target/plain com.example.shipping.QuoteServiceCheck
```

Finally, change `QuoteConfiguration.shippingRate()` to return `new FlatShipmentRate()`. Recompile and run `SpringQuoteDemo` again: two parcels now cost `500` instead of `900`. That change selects a different existing rule, so it belongs in the wiring. If the price per parcel changes from 450 to 475 cents, change `PerParcelRate` instead. Neither change requires editing `QuoteService`.

**Key points**
- Check service behavior without Spring, then start the real configuration to verify bean selection.
- Choose an existing rule in the wiring; change a formula in the rule implementation.
- Keep the quote service responsible for using the rule, not choosing it.
