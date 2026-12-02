# Decorator

A Spring Boot order service calls a shipping provider to get a price before checkout. The call works, but when checkout slows down, the team cannot tell whether the provider is slow or the order service is spending time elsewhere.

The first fix puts a timer inside the provider client. Then support asks for a log entry when a quote fails. The client now has three reasons to change: the provider’s API, the metrics the team collects, and the information support needs.

Not every caller needs the same setup. Checkout needs timing and failure logs. A batch job that checks thousands of addresses needs timing but would flood the logs during an outage. Adding flags to the client makes each new requirement harder to reason about.

Instead, the team leaves the provider client responsible for one thing: obtaining a quote. It puts timing and failure logging in separate objects. Checkout and the batch job can use different combinations without changing the code that asks for a quote.

**A decorator is an object that implements the same contract as the object it wraps, delegates the original operation to that object, and adds behavior around the call.**

## Keep the Contract, Add the Behavior

Start with the question the caller cares about: “What will it cost to ship an order to this postal code?” A *contract* is the set of promises the caller can rely on. Here, `ShippingQuotes` takes a valid US postal code, returns a price in US dollars, and reports a provider failure as `QuoteUnavailableException`. The caller does not need to know who records the duration or who logs a failure.

A *delegate* is the object that receives the forwarded call. The failure-logging decorator takes a `ShippingQuotes` delegate in its constructor. That delegate can be a real provider client or another decorator. The timing decorator works the same way. This is what makes the wrappers stackable: each accepts the same type it implements.

```mermaid
flowchart LR
    Caller["Checkout"] --> Timing["Timed quotes"]
    Timing --> Logs["Failure logging"]
    Logs --> Provider["Provider client"]
```
1. **Checkout** calls the `ShippingQuotes` operation on **Timed quotes**. Checkout depends on the quote contract, not on how the timer works.
2. **Timed quotes** starts measuring and forwards the same postal code to **Failure logging**. Putting the timer here makes it measure the whole wrapped operation.
3. **Failure logging** forwards the postal code to **Provider client**. It waits for the outcome before deciding whether to log.
4. **Provider client** asks the shipping provider for a price. The result or exception travels back through **Failure logging** and **Timed quotes** to **Checkout**.

The stack does not need a common superclass. Each wrapper holds a reference to the next object. That relationship is *composition*: one object does some of its work by calling another object it holds. You choose the combination when you construct the objects, rather than creating subclasses for every combination of behaviors.

The shared contract matters more than the shared method signature. You could write a wrapper that catches a provider failure and returns a quote of zero dollars. It would compile, but checkout could offer free shipping during an outage. A good decorator preserves what the caller relies on. In this lesson, both wrappers preserve the original quote or exception as long as the applicable logging and timing calls complete normally.

A decorator is not automatically the best place for every extra line of code. If the provider changes its response format, modify the provider client. If checkout changes its shipping policy, modify checkout. Timing fits a decorator because it can observe the provider operation without deciding what a valid quote is.

**Key points**
- Decorators and their delegates implement the same contract.
- Wrappers stack because any wrapper can also serve as a delegate.
- Preserve the result and failure semantics unless the contract explicitly allows a change.

## Build the Stack

The example uses a synchronous contract: the calling thread waits until `quoteFor` returns or throws. That makes the timing boundary easy to see. The sample provider returns a fixed quote so you can run the example without credentials or an HTTP server. Each public top-level type belongs in its own file.

```java
package com.example.shipping;

import java.math.BigDecimal;

@FunctionalInterface
public interface ShippingQuotes {
    BigDecimal quoteFor(String postalCode);
}
```

```java
package com.example.shipping;

public final class QuoteUnavailableException extends RuntimeException {
    public QuoteUnavailableException(String message) {
        super(message);
    }
}
```

```java
package com.example.shipping;

import java.math.BigDecimal;

public final class FixedShippingQuotes implements ShippingQuotes {
    private static final BigDecimal PRICE_USD = new BigDecimal("8.50");

    @Override
    public BigDecimal quoteFor(String postalCode) {
        return PRICE_USD;
    }
}
```

`FixedShippingQuotes` stands in for the provider client. The production client would make the remote call and translate provider failures into `QuoteUnavailableException`. Neither decorator needs to know whether the underlying operation is an HTTP call, a calculation, or a test substitute.

For timing, inject a `Timer` from Micrometer, a metrics library. A timer records how many durations it has received and how much time those observations represent. The wrapper reads `System.nanoTime()` at the start and subtracts it at the finish. It needs elapsed time, not a timestamp on a calendar.

```java
package com.example.shipping;

import io.micrometer.core.instrument.Timer;

import java.math.BigDecimal;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

public final class TimedShippingQuotes implements ShippingQuotes {
    private final ShippingQuotes delegate;
    private final Timer timer;

    public TimedShippingQuotes(ShippingQuotes delegate, Timer timer) {
        this.delegate = Objects.requireNonNull(delegate, "delegate");
        this.timer = Objects.requireNonNull(timer, "timer");
    }

    @Override
    public BigDecimal quoteFor(String postalCode) {
        long started = System.nanoTime();
        try {
            return delegate.quoteFor(postalCode);
        } finally {
            // Record the duration whether the call returns or throws.
            timer.record(System.nanoTime() - started, TimeUnit.NANOSECONDS);
        }
    }
}
```

For failure logging, inject an SLF4J `Logger`. The configured logging backend determines whether and where the warning is written. This wrapper catches only the failure named in the quote contract. It does not classify a programming bug as a provider outage. It logs a fixed message rather than copying the postal code or dumping a provider response.

```java
package com.example.shipping;

import org.slf4j.Logger;

import java.math.BigDecimal;
import java.util.Objects;

public final class FailureLoggingShippingQuotes implements ShippingQuotes {
    private final ShippingQuotes delegate;
    private final Logger logger;

    public FailureLoggingShippingQuotes(ShippingQuotes delegate, Logger logger) {
        this.delegate = Objects.requireNonNull(delegate, "delegate");
        this.logger = Objects.requireNonNull(logger, "logger");
    }

    @Override
    public BigDecimal quoteFor(String postalCode) {
        try {
            return delegate.quoteFor(postalCode);
        } catch (QuoteUnavailableException failure) {
            logger.warn("Shipping provider could not supply a quote");
            // Preserve the original exception for the caller.
            throw failure;
        }
    }
}
```

The *composition root* is the place where you choose which concrete objects to construct and how they fit together. In Boot, a configuration class can play that role. This example uses `spring-boot-starter-actuator` to provide a `MeterRegistry` in an ordinarily auto-configured Boot application. A registry is where the application registers meters and retrieves them by name and tags. The only `ShippingQuotes` bean here is the outer wrapper; the two inner objects are not separate bean candidates.

```java
package com.example.shipping;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class ShippingQuoteConfiguration {
    @Bean
    ShippingQuotes shippingQuotes(MeterRegistry registry) {
        ShippingQuotes provider = new FixedShippingQuotes();
        ShippingQuotes logged = new FailureLoggingShippingQuotes(
                provider, LoggerFactory.getLogger(FailureLoggingShippingQuotes.class));
        Timer timer = registry.timer("checkout.shipping.quote");
        return new TimedShippingQuotes(logged, timer);
    }
}
```

```mermaid
flowchart TD
    Config["Quote configuration"] --> Provider["Create provider"]
    Provider --> Logs["Wrap with failure logging"]
    Logs --> Timing["Wrap with timing"]
    Timing --> Bean["Publish ShippingQuotes bean"]
    Bean --> Checkout["Inject into checkout"]
```
1. **Quote configuration** is the assembly point. Spring calls its bean method with a **MeterRegistry** so the configuration can obtain a timer.
2. **Create provider** constructs the object that supplies the actual quote. This is the innermost object, so it does not need another `ShippingQuotes`.
3. **Wrap with failure logging** passes the provider to the logging constructor. That reference determines where the logging wrapper forwards calls.
4. **Wrap with timing** passes the logging wrapper and the registered timer to the timing constructor. Timing is now the outermost behavior.
5. **Publish ShippingQuotes bean** returns the timing wrapper as the managed bean. The provider and logging wrapper remain reachable through that object’s delegate references.
6. **Inject into checkout** gives the checkout consumer the assembled object through its constructor. Checkout does not instantiate or select wrappers when a request arrives.

Construction runs from the inside out. Calls run from the outside in. Read `new TimedShippingQuotes(logged, timer)` as “time everything that `logged.quoteFor` does,” not just “time the provider.” That distinction matters when you interpret the metric.

There is a deliberate trade-off in managing only the outer bean. It keeps injection unambiguous, but an object created with `new` inside the factory method does not become an independently managed Spring bean. If the provider needs its own Spring lifecycle or container-applied advice, register it separately and explicitly qualify the injection used to assemble the stack.

**Key points**
- Assemble the stack in one place and expose the contract to callers.
- The last wrapper constructed is the first one called.
- A manually constructed delegate does not get its own Spring bean lifecycle.

## Under the Hood

There are two separate events to trace. First, Spring constructs the object graph: the objects and references that form the stack. Later, a calling thread walks that graph using ordinary Java method calls. Spring helps with the first event. It does not have to interpret the stack during the second.

When Spring eagerly creates the singleton bean, `DefaultListableBeanFactory` resolves the `MeterRegistry` argument for the `@Bean` method. `ConstructorResolver.instantiateUsingFactoryMethod` handles factory-method instantiation. The factory method executes the `new` expressions and returns the `TimedShippingQuotes` instance. Spring retains the resulting singleton for injection into consumers. Here, *singleton* means one shared bean instance in this container, not one `TimedShippingQuotes` instance across every running process.

The shape of the stack is just data in instance fields. `TimedShippingQuotes.delegate` points to `FailureLoggingShippingQuotes`; that object’s `delegate` points to `FixedShippingQuotes`. The timer and logger are also references stored in fields. There is no list of decorators for Spring to traverse and no per-request construction in the configuration method.

```mermaid
sequenceDiagram
    participant Checkout as Checkout
    participant Timed as Timed
    participant Logged as Logged
    participant Source as Quote delegate
    participant Timer as Timer
    Note over Source: FixedShippingQuotes only returns a price. The failure path uses a different delegate.
    Note over Checkout,Timer: Both paths assume that instrumentation calls return normally.
    Checkout->>Timed: quoteFor postal code
    Timed->>Timed: Read start time
    Timed->>Logged: quoteFor postal code
    Logged->>Source: quoteFor postal code
    alt Quote available
        Source-->>Logged: Return price
        Logged-->>Timed: Return same price
        Timed->>Timer: Record elapsed time
        Timed-->>Checkout: Return same price
    else Quote unavailable
        Source-->>Logged: Throw quote failure
        Logged->>Logger: Call warn with the fixed message
        Logger-->>Logged: Return normally
        Logged-->>Timed: Rethrow same failure
        Timed->>Timer: Record elapsed time
        Timed-->>Checkout: Propagate same failure
    end
```
1. **Checkout** calls `quoteFor` on **Timed** through the `ShippingQuotes` interface. **Timed** reads the start time before delegating.
2. **Timed** passes the original postal code to **Logged**, which passes it to **Source**. Each object calls the next through the reference supplied at construction.
3. In **Quote available**, **Source** returns a price to **Logged**. **Logged** has nothing to report, so it returns the same price to **Timed**.
4. On that success path, **Timed** calls **Timer** from `finally` to record the duration. Once recording completes, **Timed** returns the same price to **Checkout**.
5. In **Quote unavailable**, **Source** throws the contract’s exception. **Logged** emits a warning and rethrows the same exception to **Timed**.
6. On that failure path, **Timed** still calls **Timer** from `finally`. If recording completes normally, **Timed** lets the same exception propagate to **Checkout**.

At a call site whose receiver type is `ShippingQuotes`, Java compiles the call to an `invokeinterface` instruction. The JVM selects the implementation for the actual receiver. For the first call, the receiver is `TimedShippingQuotes`; for the next call, it is `FailureLoggingShippingQuotes`. Java uses the same dispatch mechanism even though one receiver is a decorator and the other might be a plain provider client.

Think of the *call stack* as the active method invocations on the current thread. Conceptually, the caller waits while the timing wrapper calls the logging wrapper, which calls the source. A normal return unwinds those invocations toward the caller. A throw unwinds them too, running the matching `catch` in the logging wrapper and the `finally` in the timing wrapper. The JVM may inline calls when it optimizes the code, but it must preserve these observable results.

Each call to `TimedShippingQuotes.quoteFor` has its own local `started` value. Requests share a timer, not a start time. The wrapper starts no thread and schedules no background work. If a request thread blocks in the provider client for two seconds, the decorators are part of that same blocked call. Adding a timing wrapper does not add a timeout.

The timer receives a duration before control returns to checkout. Recording a duration is not the same thing as exporting a metric. Export depends on the registry and monitoring setup. The measurement ends just before `timer.record`, so the recorded duration includes the delegate’s work but excludes the recording operation itself. The caller still waits for that operation to complete.

### See It Yourself

Run this test with `spring-boot-starter-test` and the Actuator dependency used above. It bypasses Spring’s container on purpose: if the stack behaves correctly here, the behavior comes from the objects you constructed, not from container interception.

```java
package com.example.shipping;

import io.micrometer.core.instrument.Timer;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;

import java.math.BigDecimal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;

class ShippingQuotesTest {
    @Test
    void recordsSuccessAndFailureWithoutChangingEitherOutcome() {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        try {
            Timer timer = registry.timer("checkout.shipping.quote");
            BigDecimal price = new BigDecimal("8.50");
            QuoteUnavailableException outage =
                    new QuoteUnavailableException("Provider unavailable");

            ShippingQuotes provider = postalCode -> {
                if ("02139".equals(postalCode)) {
                    throw outage;
                }
                return price;
            };
            ShippingQuotes logged = new FailureLoggingShippingQuotes(
                    provider, LoggerFactory.getLogger(FailureLoggingShippingQuotes.class));
            ShippingQuotes quotes = new TimedShippingQuotes(logged, timer);

            assertSame(price, quotes.quoteFor("10001"));
            assertEquals(1L, timer.count());

            assertSame(outage, assertThrows(
                    QuoteUnavailableException.class, () -> quotes.quoteFor("02139")));
            assertEquals(2L, timer.count());
        } finally {
            registry.close();
        }
    }
}
```

Set breakpoints in both `quoteFor` implementations and on the `timer.record` line. Step into each call and inspect the runtime type of `delegate`. Then step through the failing call. You will reach the warning before recording the second measurement, even though there is no price to return.

**Key points**
- Spring assembles the stack; ordinary Java dispatch runs it.
- Each request has its own local timing value on the calling thread.
- `finally` records on both paths, and wrapper order sets the timing boundary.

## Design for Failure and Load

A wrapper adds real work to every call it handles. Measure that work in terms of your actual dependencies: a clock read, a meter update, or a log event sent to a configured destination. The cost that matters in production often shows up on the failure path, not in a quiet test of the successful path.

```mermaid
flowchart TD
    Outage["Provider outage"] --> Errors["Many quote failures"]
    Errors --> Logs["Warning per failed call"]
    Logs --> Sink["Slow log destination"]
    Sink -->|Synchronous writes or a full queue that blocks producers| Wait["Requests spend longer logging"]
```
1. **Provider outage** prevents normal quotes from returning while checkout traffic continues to arrive.
2. **Many quote failures** occur because each caller still goes through the provider path and receives its own failure.
3. **Warning per failed call** turns those failures into a burst of log events. The wrapper shown here has no sampling or rate limit.
4. **Slow log destination** may not accept those events at the rate they are produced. What happens next depends on the logging setup.
5. **Requests spend longer logging** when logging is synchronous or when a full logging queue blocks its producers. In the illustrated wrapper order, that extra time also enters the quote metric.

During an outage, a warning for every failure can bury the first useful event. A timer can show how much time calls take, but its count alone does not distinguish success from failure. If you need an alert on failure rate, record failures separately. Keep metric dimensions bounded: an `outcome` tag with a small fixed set of values is reasonable; a tag containing every postal code or order ID creates a different time series for each distinct value. Decide whether the application already logs the failure at a higher boundary before adding another warning here.

**Measure the boundary you name.** Suppose the dashboard promises provider latency, but the timer wraps failure logging. The timing data now includes time spent constructing and passing the warning to the logger. For that dashboard, put the timer nearer the provider. The following factory methods show the mismatch and the correction without changing either decorator.

```java
package com.example.shipping;

import io.micrometer.core.instrument.Timer;
import org.slf4j.Logger;

public final class ShippingQuoteOrderExamples {
    private ShippingQuoteOrderExamples() {
    }

    public static ShippingQuotes misleadingProviderTiming(
            ShippingQuotes provider, Timer providerTimer, Logger logger) {
        ShippingQuotes logged = new FailureLoggingShippingQuotes(provider, logger);
        // Wrong for provider latency: warning time is inside the timer.
        return new TimedShippingQuotes(logged, providerTimer);
    }

    public static ShippingQuotes providerTiming(
            ShippingQuotes provider, Timer providerTimer, Logger logger) {
        ShippingQuotes timed = new TimedShippingQuotes(provider, providerTimer);
        // Measure the provider call before the failure wrapper logs.
        return new FailureLoggingShippingQuotes(timed, logger);
    }
}
```

The first order is still right for a meter named `checkout.shipping.quote` if you intend to measure the wrapped checkout operation. The second order better fits a meter that promises provider-call latency. It does not measure the provider’s server processing time alone; it measures the local client call, including whatever waiting and response handling that client performs.

**Do not put per-call state in a shared field.** A singleton wrapper can receive calls from several threads. If request A saves its start time in an instance field and request B overwrites it before A finishes, A can record a duration based on B’s start. The example below isolates that mistake.

```java
package com.example.shipping;

import io.micrometer.core.instrument.Timer;

import java.math.BigDecimal;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

public final class SharedClockShippingQuotes implements ShippingQuotes {
    private final ShippingQuotes delegate;
    private final Timer timer;
    private long started;

    public SharedClockShippingQuotes(ShippingQuotes delegate, Timer timer) {
        this.delegate = Objects.requireNonNull(delegate, "delegate");
        this.timer = Objects.requireNonNull(timer, "timer");
    }

    @Override
    public BigDecimal quoteFor(String postalCode) {
        started = System.nanoTime(); // Wrong: another request can overwrite it.
        try {
            return delegate.quoteFor(postalCode);
        } finally {
            timer.record(System.nanoTime() - started, TimeUnit.NANOSECONDS);
        }
    }
}
```

`TimedShippingQuotes` fixes this by keeping `started` local. Making the shared field `volatile` would make writes visible, but it would not give each request its own value. Locking the entire method could prevent the overwrite, but it would serialize provider calls. A local variable solves the ownership problem without imposing that cost. The delegate itself must still be safe to share if the assembled bean is a singleton.

**Decide what happens if observation fails.** The examples assume the logger and timer complete normally. If `timer.record` throws from `finally`, it can replace a valid result or mask a provider exception. If `logger.warn` throws, execution never reaches `throw failure`. If you use custom instrumentation that can fail, test those paths and decide which instrumentation failures should be contained. Do not catch failures indiscriminately around the entire shipping call.

Finally, this wrapper is for a synchronous result. If the contract later returns `CompletionStage<BigDecimal>`, measuring around the initial method call measures how long it took to obtain the stage, not how long the quote took to finish. That change requires a different contract and a decorator that observes completion. Leaving the old timer in place may produce a reassuring dashboard while callers are still waiting.

**Key points**
- Wrapper order determines which work the timer includes.
- Keep request-specific state local and metric tag values bounded.
- Evaluate logging and metrics on the outage path, not just the success path.
- A synchronous timer does not measure the completion of asynchronous work.

## What Decorator Is NOT

```mermaid
flowchart TD
    Need["What must change?"] --> Same["Same operation, extra behavior"]
    Need --> Adapt["Different interface"]
    Need --> Access["Mediated access"]
    Need --> Replace["Different implementation"]
    Same --> Decorator["Decorator around delegate"]
```
1. **What must change?** asks you to name the caller’s problem before choosing a pattern.
2. **Same operation, extra behavior** is the case for a **Decorator around delegate**: checkout still requests a quote, and another object observes that request.
3. **Different interface** means the existing object cannot directly satisfy the caller’s contract. An adapter translates between the two.
4. **Mediated access** means an object stands in for another to control how or when it is reached. That is the intent of a proxy.
5. **Different implementation** means you need to select another way of performing the operation. Replacing the provider is not the same as decorating it.

### Not an Adapter

An adapter translates between different interfaces. Suppose a vendor client accepts a country code and postal code and returns a response object with an integer amount in cents. An adapter could call that client and expose the application’s `ShippingQuotes` contract, including the conversion to `BigDecimal` dollars. The timing decorator does none of that translation. It can wrap the adapter once the adapter implements `ShippingQuotes`.

### Not a Proxy by Default

A proxy stands in for another object to mediate access. For example, it might obtain a connection lazily or check whether the caller is allowed to reach a target. A proxy and a decorator can both implement the target’s interface and delegate to it. You cannot always tell the difference from the class diagram alone; name the design for what it is trying to achieve. The timing wrapper exists to observe a call, not to decide whether the call is allowed. It also works without Spring generating a proxy.

### Not a Replacement for the Provider

A second carrier client that calculates its own quote is another implementation of `ShippingQuotes`. It does not need to call the first carrier client. Conversely, `TimedShippingQuotes` cannot quote anything on its own. It needs a delegate. If the requirement is “use a different carrier for this request,” solve the selection problem explicitly rather than disguising carrier selection as instrumentation.

**Key points**
- An adapter changes the interface the caller sees.
- Proxy and decorator can share a shape but serve different purposes.
- A replacement supplies the operation; a decorator adds behavior around it.

## Putting It All Together

Start with the smallest contract your caller needs and make the underlying operation work without wrappers. Then add one wrapper for each behavior that has its own reason to change. For checkout, keeping failure logging and timing separate gives you a choice: measure everything the wrapped checkout call does, or measure just the provider call.

The benefit becomes clearer when the batch job arrives. Reuse the provider and give the job a timing-only stack. It can record its own latency without generating one warning per failed address. In a real application, share the provider instance only if it is safe for both workloads to call concurrently. If the job runs in a separate process, it will construct its own provider instance and stack.

```mermaid
flowchart LR
    Checkout["Checkout"] --> CT["Checkout timer"]
    CT --> Warn["Failure warning"]
    Warn --> Source["Quote provider"]
    Batch["Batch job"] --> BT["Batch timer"]
    BT --> Source
```
1. **Checkout** calls **Checkout timer** through the quote contract. This timer measures the checkout-specific stack so you can interpret it separately from batch work.
2. **Checkout timer** forwards to **Failure warning**, which forwards to **Quote provider**. Any warning runs inside the checkout timing boundary.
3. **Batch job** calls **Batch timer** through the same contract. The batch path has its own metric and does not select behaviors through request flags.
4. **Batch timer** calls **Quote provider** directly. A provider failure still reaches **Batch job**, but this stack does not emit the checkout warning.

Here is an assembly method for that two-caller setup. The record holds two named entry points so the composition root can hand each consumer the right object. The record itself is not a decorator; it does not implement `ShippingQuotes` or forward a call.

```java
package com.example.shipping;

import io.micrometer.core.instrument.MeterRegistry;
import org.slf4j.Logger;

public record ShippingQuotePaths(ShippingQuotes checkout, ShippingQuotes batch) {
    public static ShippingQuotePaths assemble(
            ShippingQuotes provider, MeterRegistry registry, Logger logger) {
        ShippingQuotes checkout = new TimedShippingQuotes(
                new FailureLoggingShippingQuotes(provider, logger),
                registry.timer("checkout.shipping.quote"));
        ShippingQuotes batch = new TimedShippingQuotes(
                provider, registry.timer("batch.shipping.quote"));
        return new ShippingQuotePaths(checkout, batch);
    }
}
```

When you review the result, trace one success and one failure from each entry point. Can you say exactly what the timer includes? Can you identify where the exception is translated, where it is logged, and where it is allowed to propagate? If those answers depend on knowing a hidden default or finding a flag deep in the provider, the assembly is not explicit enough.

You pay for the pattern with more objects, more method boundaries, and an order you must understand. Use it where the same operation needs different combinations of behavior, or where a behavior is worth testing independently. If one caller needs one stable implementation and the extra behavior is inseparable from that implementation, a separate wrapper may cost more to explain than it saves.

**Key points**
- Start with a working provider and a contract callers can rely on.
- Make each caller’s wrapper stack and measurement boundary explicit.
- Test that decoration preserves both the returned value and the failure.
- Stop adding wrappers when the next one makes the call harder to understand.
