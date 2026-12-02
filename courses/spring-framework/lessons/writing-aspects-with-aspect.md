# Writing Aspects with @Aspect

Your parcel service quotes a price for a package. A 750-gram parcel costs 725 cents, and a parcel with an invalid weight gets rejected. When checkout slows down, you want to know how much time the quote operation takes and whether it finishes or throws an exception.

The first fix is to put a clock and a log statement inside `quoteInCents`. Then you add the same code to two other operations. One copy forgets to record failures. Another lets a logging exception replace the quote the customer was supposed to receive.

The better split is to keep pricing in the parcel service and put the measurement policy in one class. You mark the service methods you want to measure. Spring supplies callers with a *proxy*, an object that intercepts calls before forwarding them to the service.

Now `quoteInCents` still owns the price and the weight limit. The measurement code owns the clock, the operation name, and what happens if recording fails. The caller still receives 725 cents for the same request.

**In Spring, an `@Aspect` is a class that groups advice, the extra behavior to run, with pointcuts, the rules that select which method calls receive that behavior.**

## Design the Boundary

Start with the question you want the measurement to answer: “How long does the parcel quote operation take, and does it return or throw?” That is narrower than “What ran during checkout?” The narrow question points to one boundary: the call into `ParcelQuotes.quoteInCents`. It also tells you what not to measure. A call to `currency()` does not belong in the same series just because it lives in the same class.

Spring AOP uses the term *join point* for a method execution that advice can act on. The pointcut selects eligible executions; it does not say what to do with them. For this lesson, the rule is “select a method marked with `@MeasuredOperation`.” The method declaration makes that choice visible to the next person who changes the pricing code.

```mermaid
flowchart LR
    C["Checkout caller"] --> P["ParcelQuotes proxy"]
    P --> A["Timing advice"]
    A --> T["ParcelQuotes target"]
```
1. **Checkout caller** invokes `quoteInCents` through the service reference it obtained from Spring. It does not start a clock or handle a measurement failure.
2. **ParcelQuotes proxy** receives the call and routes the selected method through **Timing advice**. An unselected method such as `currency()` does not enter that advice.
3. **Timing advice** starts the clock and lets the call proceed to **ParcelQuotes target**, the object that contains the pricing implementation.
4. **ParcelQuotes target** computes the quote or throws. **Timing advice** records the outcome and lets the result travel back through **ParcelQuotes proxy** to **Checkout caller**.

The advice here is *around advice*: it controls when the rest of the call runs and gets control back when the call finishes. A *measurement sink* is the code that receives the resulting sample. By keeping the sink separate from the advice, you can write a log line in the demo and capture samples in a test without changing the pricing code or the pointcut.

Use an aspect when you want the **same policy at multiple boundaries** and that policy does not belong to the operation's business rules. If only one method needs a diagnostic while you investigate a bug, put it there. An aspect introduces an indirect call path: the annotation makes the policy visible, but you still have to read another class to understand what runs.

**Key points**
- Pick the operation boundary before you write the pointcut.
- A pointcut selects calls; advice defines what happens on them.
- Keep pricing rules in the service and measurement rules in the aspect.

## Write the Aspect

This example uses a small Spring Framework application context, the container that creates and supplies application objects called *beans*. It enables AOP explicitly so you can see which line turns the annotations into working infrastructure. Put each public type in its matching file under `src/main/java/com/example/quotes`; the build and test are at the end of the lesson.

### Mark the operation

The marker carries a fixed operation name. `RUNTIME` retention keeps the annotation available for Spring to read while the application runs. The name identifies the kind of work, not a particular parcel or customer.

```java
package com.example.quotes;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
public @interface MeasuredOperation {
    String value();
}
```

The target service does not depend on a logger, timer, or Spring AOP API. It validates the weight and charges 600 cents for the first 500 grams, plus 125 cents for each additional started 500-gram band. `currency()` is deliberately left unmarked.

```java
package com.example.quotes;

public class ParcelQuotes {

    @MeasuredOperation("parcel.quote") // Opt in at the operation boundary.
    public int quoteInCents(int weightGrams) {
        if (weightGrams < 1 || weightGrams > 20_000) {
            throw new IllegalArgumentException("weight must be 1 to 20000 grams");
        }

        int extraBands = (weightGrams - 1) / 500;
        return 600 + extraBands * 125;
    }

    public String currency() {
        return "USD";
    }
}
```

The sink receives only a stable name, an outcome, and elapsed time. That narrow contract is deliberate: the advice has no reason to send the parcel weight or the exception message to a shared telemetry system.

```java
package com.example.quotes;

@FunctionalInterface
public interface OperationMeasurements {
    void record(String operation, boolean succeeded, long elapsedNanos);
}
```

### Preserve the result of the call

`@Around` declares both the pointcut and its advice method. The expression `@annotation(operation)` selects marked methods and *binds* the matching annotation: Spring passes that annotation instance into the `operation` parameter. `argNames` makes the binding explicit rather than relying on compiler-retained parameter names.

A `ProceedingJoinPoint` gives around advice a handle on the intercepted call. Its `proceed()` method continues with any remaining advice and then the target. Capturing its result in a local variable makes it clear which value must come back to the caller.

```java
package com.example.quotes;

import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.springframework.core.annotation.Order;

@Aspect
@Order(10)
public class QuoteTimingAspect {

    private final OperationMeasurements measurements;

    public QuoteTimingAspect(OperationMeasurements measurements) {
        this.measurements = measurements;
    }

    @Around(value = "@annotation(operation)", argNames = "joinPoint,operation")
    public Object measure(ProceedingJoinPoint joinPoint, MeasuredOperation operation)
            throws Throwable {
        long startedAt = System.nanoTime();
        boolean succeeded = false;

        try {
            Object result = joinPoint.proceed(); // Continue exactly once.
            succeeded = true;
            return result;
        } finally {
            long elapsedNanos = System.nanoTime() - startedAt;
            try {
                measurements.record(operation.value(), succeeded, elapsedNanos);
            } catch (RuntimeException ignored) {
                // A failed measurement must not replace the business outcome.
            }
        }
    }
}
```

`System.nanoTime()` is for computing elapsed time, not a wall-clock timestamp. Subtracting two readings gives a duration. The second reading precedes the call to `record`, so the sample excludes time spent writing the sample. That does **not** mean the caller avoids that time: the `finally` block finishes before the caller receives the result.

```mermaid
flowchart TD
    A["Timing advice"] --> B["Proceed once"]
    B -->|"Returns"| S["Keep return value"]
    B -->|"Throws"| F["Keep exception"]
    S --> M["Record in finally"]
    F --> M
    M --> C["Complete original call"]
```
1. **Timing advice** starts the clock and reaches **Proceed once**. It has not recorded a success yet.
2. If **Proceed once** returns, **Keep return value** saves that value and marks the sample successful. If it throws, **Keep exception** leaves that exception in flight and the sample unsuccessful.
3. Both paths reach **Record in finally**, where the advice reads the clock and attempts to record one sample.
4. **Complete original call** returns the saved value or propagates the original exception. A `RuntimeException` from the sink does not replace either outcome.

### Register the beans

`@Aspect` describes a class; it does not register an instance in the container. The `@Bean` method supplies that instance, and `@EnableAspectJAutoProxy` enables Spring's support for applying these aspects to beans. Here `proxyTargetClass = true` explicitly selects class-based proxies. `proxyBeanMethods = false` is about calls between methods on the configuration class; it does not turn off AOP for the service bean.

```java
package com.example.quotes;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.EnableAspectJAutoProxy;

@Configuration(proxyBeanMethods = false)
@EnableAspectJAutoProxy(proxyTargetClass = true)
public class QuoteConfiguration {

    @Bean
    ParcelQuotes parcelQuotes() {
        return new ParcelQuotes();
    }

    @Bean
    OperationMeasurements operationMeasurements() {
        System.Logger logger = System.getLogger("com.example.quotes.measurements");
        return (operation, succeeded, elapsedNanos) ->
                logger.log(System.Logger.Level.INFO,
                        () -> "operation=" + operation
                                + " succeeded=" + succeeded
                                + " elapsedNanos=" + elapsedNanos);
    }

    @Bean
    QuoteTimingAspect quoteTimingAspect(OperationMeasurements measurements) {
        return new QuoteTimingAspect(measurements);
    }
}
```

Use narrower advice when you only need one phase of the call. `@Before` runs before the rest of the call; `@AfterReturning` runs on a normal return; `@AfterThrowing` runs when a matching exception escapes; and `@After` runs on either exit, like `finally`. None needs to call `proceed()`. For example, if the requirement were only “write a debug note when a marked quote operation rejects its input,” an alternative to the timer would be:

```java
package com.example.quotes;

import org.aspectj.lang.annotation.AfterThrowing;
import org.aspectj.lang.annotation.Aspect;

@Aspect
public class QuoteRejectionAspect {

    private final System.Logger logger;

    public QuoteRejectionAspect(System.Logger logger) {
        this.logger = logger;
    }

    @AfterThrowing(
            pointcut = "@annotation(com.example.quotes.MeasuredOperation)",
            throwing = "failure",
            argNames = "failure")
    public void rejected(IllegalArgumentException failure) {
        // The parameter type limits this advice to matching exceptions.
        logger.log(System.Logger.Level.DEBUG, "Measured operation rejected input");
    }
}
```

That alternative is not registered in `QuoteConfiguration`. The `throwing` attribute binds the exception and lets its parameter type narrow the match; it does not catch the exception on the caller's behalf. If all you need is an observation on failure, that contract is easier to review than an around method that could skip the call or change its return value.

**Key points**
- Register an `@Aspect` as a bean and enable Spring AOP.
- Bind annotation values explicitly when the advice needs them.
- Use `@Around` for timing across both exits; choose narrower advice for one phase.

## Under the Hood

There are two distinct jobs: deciding which beans need proxies, and running the selected advice on a particular invocation. The first is mostly container setup. The second happens on the thread that calls the service. Keeping those jobs separate explains why a pointcut can be checked as part of proxy creation without the container knowing the parcel weight or the outcome of a future call.

### Startup: turn the aspect into advisors

An *advisor* combines a Spring pointcut and its advice into an object the proxy infrastructure can use. The aspect class is the authoring surface; advisors are what Spring uses to decide which methods to intercept and what to run for them.

```mermaid
sequenceDiagram
    participant C as Context
    participant R as Registrar
    participant A as Creator
    participant F as Advisor factory
    participant P as Proxy factory
    C->>R: Process enable annotation
    R-->>C: Register creator definition
    C->>A: Process initialized ParcelQuotes
    opt Advisors not yet cached
        A->>F: Discover and create advisors
        F-->>A: Return pointcuts and advice
    end
    A->>P: Build subclass proxy
    P-->>A: Return proxy
    A-->>C: Supply proxy as bean
```
1. **Context** processes `@EnableAspectJAutoProxy` while reading the configuration. The annotation imports **Registrar**, `AspectJAutoProxyRegistrar`, so AOP can be enabled through the normal configuration mechanism.
2. **Registrar** calls `AopConfigUtils` to register the infrastructure definition for `AnnotationAwareAspectJAutoProxyCreator`. **Context** creates it as a `BeanPostProcessor`, a container callback that can return a replacement for an initialized bean.
3. **Context** creates and initializes the ordinary `ParcelQuotes` target, then calls **Creator** in the after-initialization phase. The usual path runs through `AbstractAutoProxyCreator.postProcessAfterInitialization` and `wrapIfNecessary`. The target is available, but Spring can still choose which object to expose.
4. If advisors are not yet cached, **Creator** goes through `BeanFactoryAspectJAdvisorsBuilder` to discover aspect bean types. **Advisor factory**, `ReflectiveAspectJAdvisorFactory`, inspects their advice methods and returns advisors. The timing advisor uses an `AspectJExpressionPointcut` for matching and `AspectJAroundAdvice` for invocation. This discovery can already have happened while Spring was evaluating an earlier bean.
5. **Creator** checks advisor applicability against the target class and its methods. The match on `quoteInCents` is enough to justify wrapping this bean. **Proxy factory**, `ProxyFactory`, builds a class-based proxy through Spring's CGLIB proxy implementation because the example explicitly requests class-based proxying.
6. **Proxy factory** returns the proxy to **Creator**, which supplies it to **Context** as the exposed bean. A subsequent `getBean(ParcelQuotes.class)` obtains the proxy. The proxy keeps the original target as the object to which business calls are forwarded.

This work does not turn each annotated method into a rewritten copy of itself. Spring uses AspectJ's annotation and pointcut support, but it arranges interception by exposing a different object to callers. That is why the reference a caller holds matters as much as the annotation on the method.

### Runtime: walk the interceptor chain

An *interceptor chain* is an ordered list of steps the proxy runs for a method. The list describes reusable behavior. A separate invocation object holds the state of one call, including its arguments and where it is in that list.

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Proxy
    participant I as Chain
    participant A as Timing
    participant T as Target
    C->>P: quoteInCents 750
    P->>I: Start method chain
    I->>A: Invoke advice with join point
    A->>I: Proceed once
    I->>T: Call quoteInCents 750
    T-->>I: Return 725
    I-->>A: Return 725
    A->>A: Record outcome and duration
    A-->>I: Return 725
    I-->>P: Return 725
    P-->>C: Return 725
```
1. **Caller** invokes `quoteInCents(750)` on **Proxy**. The generated subclass routes that call into `CglibAopProxy.DynamicAdvisedInterceptor.intercept`, which obtains the target and the chain for the method.
2. **Proxy** starts **Chain**. Spring's `AdvisedSupport` obtains or builds the chain from the configured advisors. Entries that require a runtime match carry a method matcher alongside the interceptor, so the reusable list does not have to contain this call's arguments or bindings.
3. **Chain** advances through `ReflectiveMethodInvocation.proceed()`. For AspectJ advice, `ExposeInvocationInterceptor` makes the current invocation available through thread-local state, meaning state associated with the calling thread. The pointcut's match provides the annotation binding. `AspectJAroundAdvice` invokes **Timing** with that annotation and a `MethodInvocationProceedingJoinPoint`.
4. **Timing** reads the clock and calls `proceed()` once. That join-point implementation continues **Chain** from the current position using an invocation clone. It does not reenter **Proxy** or start the outer timing advice again.
5. At the end of **Chain**, Spring calls **Target** with 750 grams. **Target** returns 725 to **Chain**, which returns it to the pending call in **Timing**.
6. **Timing** records the outcome and duration in `finally` and returns 725 to **Chain**. As the chain unwinds, `ExposeInvocationInterceptor` restores the preceding thread-local state. **Chain** returns to **Proxy**, and **Proxy** returns 725 to **Caller**.

On failure, the return path unwinds with an exception instead of 725. The timing advice still reaches `finally`. Spring does not schedule a new task for this advice: the target call, the nanosecond readings, and the sink call run on the calling thread in this example. The aspect bean is shared, but `startedAt` and `succeeded` are local to each execution. Two simultaneous requests do not overwrite each other's start time.

### See It Yourself

Run `mvn -Dtest=QuoteTimingAspectTest test` with the project setup below. In a debugger, break at `AbstractAutoProxyCreator.wrapIfNecessary` and look for the `parcelQuotes` bean name. Continue to `CglibAopProxy.DynamicAdvisedInterceptor.intercept`, then step into `QuoteTimingAspect.measure` on the call with 750 grams. The test's `currency()` call must not hit the advice breakpoint. Compare the exposed bean's class with the class of `new ParcelQuotes()` to see where the call paths diverge.

**Key points**
- Spring discovers advisors and wraps eligible beans during container setup.
- A proxy reuses chain information but tracks arguments and progress per invocation.
- `proceed()` continues the remaining chain on the calling thread in this example.

## Production Costs and Pitfalls

### Call once and protect the outcome

The two easiest mistakes are to invoke the remaining chain twice and to let observation change the result. This version does both. It is a separate, intentionally wrong aspect; do not register it.

```java
package com.example.quotes;

import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;

@Aspect
public class BrokenQuoteTimingAspect {

    private final OperationMeasurements measurements;

    public BrokenQuoteTimingAspect(OperationMeasurements measurements) {
        this.measurements = measurements;
    }

    @Around(value = "@annotation(operation)", argNames = "joinPoint,operation")
    public Object measure(ProceedingJoinPoint joinPoint, MeasuredOperation operation)
            throws Throwable {
        long startedAt = System.nanoTime();
        boolean succeeded = false;

        try {
            joinPoint.proceed();
            Object result = joinPoint.proceed(); // Wrong: runs the remaining chain again.
            succeeded = true;
            return result;
        } finally {
            // Wrong: an exception here can replace the business outcome.
            measurements.record(
                    operation.value(), succeeded, System.nanoTime() - startedAt);
        }
    }
}
```

A second `proceed()` might look harmless when the target only calculates 725. If a method later reserves a parcel slot or writes an audit row, the same mistake can do that work twice. The correct aspect returns the result of its **first and only** `proceed()`. It also catches sink failures in the narrow recording block, not around the business call.

```mermaid
flowchart TD
    A["Business outcome ready"] --> B["Attempt measurement"]
    B -->|"Sink returns"| D["Keep business outcome"]
    B -->|"Sink throws RuntimeException"| E["Drop sample"]
    E --> D
```
1. **Business outcome ready** means the chain has returned a value or is unwinding with an exception. The timing advice attempts a sample for either outcome.
2. **Attempt measurement** calls the sink. If it returns, **Keep business outcome** lets the pending value or exception reach the caller.
3. If the sink throws a `RuntimeException`, **Drop sample** discards that observation. **Keep business outcome** still lets the original call complete as it would have without the sink.

The policy here is specifically to tolerate ordinary runtime failures from telemetry. It does not catch `Error`, and it does not make a slow sink fast. Silently dropping samples is acceptable for this example, not a complete production policy. In production, make drops observable through a bounded health signal. Logging every dropped sample through the same failing sink can turn one failure into a stream of more failures.

### Know which layers your clock includes

`@Order(10)` sets the aspect's precedence relative to other ordered aspects that match the same call. A smaller order value gives higher precedence: an around advice at order `10` enters before one at order `20` and finishes after it. If the order-`20` layer retries the target, the outer timer sees one overall operation, including the attempts and time between them. Put the timer inside that layer and you can instead get a sample for each attempt. Neither series is inherently better; they answer different questions.

An advice that sits outside the target also sees any exception that escapes the *remaining chain*, not just exceptions thrown by the target body. That distinction matters if an inner policy rejects a call without running the target. Name and document the metric for the boundary you chose, rather than assuming every recorded failure originated in the pricing calculation.

### Budget for the sink under load

The demo writes one log entry per measured call. At high request volume, formatting and emitting those entries consume resources even though the application logic is unchanged. A sink that writes synchronously can block request threads. A sink that hands work to an unbounded queue trades blocked threads for growing memory use when the destination slows down.

Use a bounded recording path and decide what should happen when it is full. Keep the number of distinct operation labels small: `parcel.quote` groups samples usefully, whereas one label per parcel makes each parcel its own series. The clock captures time *inside* the advice boundary, so compare it with caller-observed latency before concluding that telemetry is cheap.

**Key points**
- One `proceed()` preserves the target's call count.
- Isolate recording failures without catching the business exception.
- Ordering defines what the timer includes; the sink still costs caller time.

## What an @Aspect Is NOT

The method annotation is the same in both paths below. The reference at the call site determines whether timing advice runs.

```mermaid
flowchart LR
    C["Call site"] -->|"Managed reference"| P["Spring proxy"]
    C -->|"Direct reference"| T["Plain target"]
    P --> A["Timing advice"]
    A --> T
```
1. **Call site** can use the managed reference returned by Spring. That path enters **Spring proxy**, which selects the advice for `quoteInCents`.
2. **Spring proxy** runs **Timing advice**, which continues the call into **Plain target** through `proceed()`.
3. **Call site** can instead hold a direct reference, such as one created with `new ParcelQuotes()`. That path enters **Plain target** without reaching **Spring proxy** or **Timing advice**.

### Not bean registration

An `@Aspect` class on the classpath does nothing by itself. The example registers it with `@Bean`. A component-scanned application can instead register it using `@Component` on the aspect class, provided the class is in the scan. When advice does not run, check that the aspect is a bean and that the caller holds the managed service before changing the pointcut.

### Not a place to hide pricing rules

The allowed weight range belongs in `ParcelQuotes`, not in the timing advice. A developer should be able to read the service and determine whether zero grams is valid. They should also be able to test the pricing rule on an ordinary instance. Moving that rule into an aspect would make validation depend on which object the caller happened to use.

### Not interception of every Java call

A call from the target to another method on `this` does not go back through the proxy. A direct call on a newly constructed target does not enter it at all. And a class-based proxy cannot override a `final` method: that method won't be advised. A `final` class that Spring needs to proxy with subclassing fails at startup. Keep the operation boundary explicit rather than trying to compensate for these cases by broadening the pointcut.

**Key points**
- `@Aspect` describes advice; bean registration makes it available to Spring.
- Business invariants must hold even when the service is called directly.
- The marker expresses intent; the proxy supplies interception.

## Putting It All Together

Test both layers of the contract: what the caller receives and what the measurement sink sees. A direct unit test can verify the price calculation, but only a test that obtains the service from Spring checks aspect discovery, annotation binding, and interception of the managed call.

```mermaid
flowchart LR
    T["JUnit test"] --> C["Spring context"]
    C --> P["Managed ParcelQuotes"]
    C --> S["Test measurement sink"]
    P --> O["Business outcome"]
    P --> M["Measurement attempt"]
    M --> S
```
1. **JUnit test** starts **Spring context** with the real configuration and supplies a controlled sink.
2. **Spring context** exposes **Managed ParcelQuotes** and injects **Test measurement sink** into the real timing aspect.
3. **Managed ParcelQuotes** yields a **Business outcome** for each call. The test asserts the price or the exception, not just the presence of advice.
4. For a marked call, **Managed ParcelQuotes** also triggers a **Measurement attempt** through its advice. **Test measurement sink** either captures it or throws, depending on the test.

Use this `pom.xml` at the project root. The Boot parent supplies the dependency and plugin versions for the example; the application itself starts a plain Spring Framework context and does not use Boot auto-configuration.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>parcel-quotes</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-context</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-aop</artifactId>
        </dependency>
        <dependency>
            <groupId>org.aspectj</groupId>
            <artifactId>aspectjweaver</artifactId>
        </dependency>
        <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

Put the test in `src/test/java/com/example/quotes/QuoteTimingAspectTest.java`. The test sink is marked *primary*, meaning Spring prefers it when injecting one `OperationMeasurements` bean and both sinks are available. The test makes no assertion about how many nanoseconds the call took. That number varies; the boundary contract does not.

```java
package com.example.quotes;

import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;
import org.springframework.aop.support.AopUtils;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class QuoteTimingAspectTest {

    @Test
    void measuresMarkedManagedCallsOnBothExits() {
        List<Sample> samples = new ArrayList<>();
        OperationMeasurements sink = (operation, succeeded, elapsedNanos) ->
                samples.add(new Sample(operation, succeeded));

        try (var context = quoteContext(sink)) {
            ParcelQuotes quotes = context.getBean(ParcelQuotes.class);
            assertTrue(AopUtils.isCglibProxy(quotes));
            assertEquals(725, quotes.quoteInCents(750));
            assertThrows(IllegalArgumentException.class, () -> quotes.quoteInCents(0));

            assertEquals("USD", quotes.currency()); // Managed, but not marked.
            assertEquals(725, new ParcelQuotes().quoteInCents(750)); // Marked, but not managed.
            assertEquals(List.of(
                    new Sample("parcel.quote", true),
                    new Sample("parcel.quote", false)), samples);
        }
    }

    @Test
    void sinkFailureDoesNotReplaceEitherBusinessOutcome() {
        OperationMeasurements failingSink = (operation, succeeded, elapsedNanos) -> {
            throw new IllegalStateException("measurement sink unavailable");
        };

        try (var context = quoteContext(failingSink)) {
            ParcelQuotes quotes = context.getBean(ParcelQuotes.class);
            assertEquals(725, quotes.quoteInCents(750));

            var failure = assertThrows(IllegalArgumentException.class,
                    () -> quotes.quoteInCents(0));
            assertEquals("weight must be 1 to 20000 grams", failure.getMessage());
        }
    }

    private static AnnotationConfigApplicationContext quoteContext(
            OperationMeasurements sink) {
        var context = new AnnotationConfigApplicationContext();
        context.registerBean("testMeasurements", OperationMeasurements.class,
                () -> sink, definition -> definition.setPrimary(true));
        context.register(QuoteConfiguration.class);
        context.refresh();
        return context;
    }

    private record Sample(String operation, boolean succeeded) {}
}
```

```bash
mvn test
```

The two negative controls catch different mistakes. If `currency()` records a sample, the pointcut is too broad. If the managed quote records nothing but returns the right price, a correct business result is hiding an AOP wiring problem. The deliberately failing sink checks the other side of the contract: telemetry can be unavailable without turning a valid quote into a failure or replacing the original rejection.

**Key points**
- Test the real proxy, not just the service or advice in isolation.
- Verify both selected and unselected calls, and both normal and exceptional exits.
- Treat preserving the caller's outcome as part of the aspect's contract.
