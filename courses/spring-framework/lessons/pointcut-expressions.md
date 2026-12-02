# Pointcut Expressions

Checkout has two operations: `approve` records a decision, while `preview` tells a customer what would happen without recording anything. You want to time approvals because they do the costly work. You don't need a timing event every time someone refreshes a preview.

The first version times every public method in the checkout package. It catches `approve`, but it also catches `preview`. When a teammate adds a frequently called status lookup, that method starts emitting timing events too. Nobody changed the timing code, yet the volume and meaning of its output changed.

Spring calls an object it manages a *bean*. It can hand callers a *proxy*, an object that receives method calls and decides whether to run extra code before forwarding them to the real object, called the *target*. That extra code is *advice*. The timing advice is fine here; the rule deciding where it runs is too broad.

You replace the package-wide rule with three requirements: the method must be public, belong to checkout application code, and carry a marker annotation, a label written on the method declaration. Now a new lookup stays quiet by default, and a marked method in a sandbox can't accidentally count as a checkout approval.

**A pointcut expression is a rule Spring AOP uses to select the method executions at which advice can run.**

## Choose the Boundary

Aspect-oriented programming, or AOP, lets you put behavior that cuts across methods, such as timing, in one place. A *join point* is a location where that behavior can run. In Spring's proxy-based AOP, those locations are method executions reached through a proxy. An *aspect* groups advice with the rules that select those executions. Think of the aspect as answering two separate questions: what should happen, and where should it happen?

Start with what must **not** match. A preview is in the right package but has no marker. A sandbox approval has the marker but is in the wrong package. An internal helper doesn't meet the public-method rule. Each exclusion prevents a different mistake, so each earns a place in the expression.

```mermaid
flowchart TD
    M["Method on a Spring bean"] --> P{"Public method?"}
    P -->|Yes| W{"Declared in checkout app?"}
    P -->|No| S["Skip timing advice"]
    W -->|Yes| A{"TimedCheckout present?"}
    W -->|No| S
    A -->|Yes| T["Match timing pointcut"]
    A -->|No| S
```

1. **Method on a Spring bean** is the candidate. **Public method?** checks whether it belongs to the surface you intend to time. A no goes straight to **Skip timing advice**.
2. A yes moves to **Declared in checkout app?**. A method outside that package boundary goes to **Skip timing advice**, even if someone marked it.
3. An in-package method reaches **TimedCheckout present?**. A missing marker goes to **Skip timing advice**, so adding public methods doesn't silently expand timing coverage.
4. A public, in-package, marked method reaches **Match timing pointcut**. This is the rule's logical outcome, not a promise about the order Spring evaluates its predicates or proof that a particular call crossed a proxy.

The expression uses three *designators*, the named tests that make up an AspectJ-style expression. `execution(public * *(..))` matches a public method execution: the first `*` accepts any return type, the second accepts any method name, and `(..)` accepts zero or more parameters of any type. You can replace `(..)` with `(java.lang.String)` when the method must declare exactly one `String` parameter.

`within(com.example.checkout.app..*)` limits the match to code declared in types in `com.example.checkout.app` or its subpackages. The `..` in a type pattern spans package levels; it isn't the parameter-list wildcard in the previous example. `within` isn't a test of who called the method. If you move an implementation into a base class outside the package, test that inherited method rather than assuming the subclass's package is enough.

`@annotation(com.example.checkout.aop.TimedCheckout)` tests for the marker on the method. `&&` requires both sides to match, `||` accepts either side, and `!` negates a test. The package is a boundary, not the reason to time a method. The annotation is the opt-in. If you own exactly one stable method and don't expect the policy to grow, an exact `execution` expression may be simpler than creating an annotation.

**Key points**
- Use `execution` for a method signature, `within` for a declaring-type boundary, and `@annotation` for method-level opt-in.
- Decide which near misses must stay unmatched before you write the rule.
- A matching expression selects an execution for advice; it doesn't make calls cross a proxy.

## Write the Expression

This example uses a plain Spring application context, the object that creates and manages the beans. Use `org.springframework:spring-context` and `org.springframework:spring-aop` from the same Spring Framework 7.1 release, and put `org.aspectj:aspectjweaver` on the classpath for the AspectJ annotations and expression parser. This example doesn't use a Java agent or rewrite application classes.

```mermaid
flowchart LR
    C["Checkout configuration"] --> S["Checkout service"]
    C --> A["Timing aspect"]
    M["TimedCheckout marker"] --> S
    T["Timing sink"] --> A
```

1. **Checkout configuration** registers **Checkout service** as a managed object, so Spring can expose a proxy for it.
2. **Checkout configuration** also registers **Timing aspect**, which declares the selection rule and the code to run when it matches.
3. **TimedCheckout marker** labels `approve` on **Checkout service**. The unmarked `preview` method stays outside the rule.
4. **Timing sink** supplies the output boundary for **Timing aspect**. Changing how you record timings doesn't require changing which methods match.

The marker can be applied only to methods. Runtime retention makes it available to the matcher after the code has been compiled.

```java
package com.example.checkout.aop;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
public @interface TimedCheckout {
}
```

Put the marker on the implementation you expect to time. An annotation on an interface method isn't automatically copied to its implementation, and overriding an annotated method doesn't copy the marker to the override.

```java
package com.example.checkout.app;

import com.example.checkout.aop.TimedCheckout;

import java.util.Objects;

public class CheckoutService {

    public String preview(CharSequence orderId) {
        return "preview:" + orderId;
    }

    @TimedCheckout // Opt in here, not on every method in the class.
    public String approve(String orderId) {
        return "approved:" + Objects.requireNonNull(orderId, "orderId");
    }
}
```

These return values stand in for actual checkout work. Keeping them simple makes it possible to check that timing doesn't change what the caller receives. The output contract takes a method name and a duration, not the order identifier.

```java
package com.example.checkout.aop;

@FunctionalInterface
public interface TimingSink {

    void record(String operation, long elapsedNanos);
}
```

A *named pointcut* gives an expression a name that advice can reference. The `@Pointcut` method below returns `void` and has an empty body. `timedCheckoutOperation()` inside `@Around` is a reference in the expression language. It isn't a Java call to that empty method.

```java
package com.example.checkout.aop;

import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.annotation.Pointcut;

@Aspect
public class CheckoutTimingAspect {

    private final TimingSink sink;

    public CheckoutTimingAspect(TimingSink sink) {
        this.sink = sink;
    }

    @Pointcut("execution(public * *(..))"
            + " && within(com.example.checkout.app..*)"
            + " && @annotation(com.example.checkout.aop.TimedCheckout)")
    private void timedCheckoutOperation() {
    }

    @Around("timedCheckoutOperation()")
    public Object time(ProceedingJoinPoint invocation) throws Throwable {
        long startedAt = System.nanoTime();
        try {
            return invocation.proceed(); // Continue to the target and preserve its result.
        } finally {
            sink.record(invocation.getSignature().getName(), System.nanoTime() - startedAt);
        }
    }
}
```

Around advice can run code on both sides of a call. `ProceedingJoinPoint` represents the current execution and lets the advice continue it. Call `proceed()` once here: skipping it skips the operation, and calling it twice can run an approval twice. `System.nanoTime()` measures elapsed time by subtraction. `finally` records the time even when approval throws, provided the sink itself doesn't interfere.

```java
package com.example.checkout.config;

import com.example.checkout.aop.CheckoutTimingAspect;
import com.example.checkout.aop.TimingSink;
import com.example.checkout.app.CheckoutService;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.EnableAspectJAutoProxy;

@Configuration(proxyBeanMethods = false)
@EnableAspectJAutoProxy(proxyTargetClass = true)
public class CheckoutConfiguration {

    @Bean
    CheckoutService checkoutService() {
        return new CheckoutService();
    }

    @Bean
    CheckoutTimingAspect checkoutTimingAspect(TimingSink sink) {
        return new CheckoutTimingAspect(sink);
    }
}
```

`@Aspect` describes the class; the `@Bean` method registers it. `@EnableAspectJAutoProxy` enables processing of the aspect, and `proxyTargetClass = true` requests a subclass-based proxy for this example. The configuration class's `proxyBeanMethods = false` is a separate setting about calls between its `@Bean` methods. It doesn't disable advice on `CheckoutService`. The caller that sets up the context supplies the `TimingSink`, as the test at the end does.

**Key points**
- Register the aspect as a bean; `@Aspect` alone doesn't do that.
- Give the matching rule a name that describes the selected execution, not its current wildcard syntax.
- Keep the advice narrow: proceed once, preserve the result, and send only the data the sink needs.

## Under the Hood

Java stores the expression as text in an annotation. The Java compiler checks the annotation usage, not whether the expression is valid or selects the intended method. Spring has to turn that text into a matcher, decide which beans need a proxy, then choose what to run for each call. Those are separate jobs.

### Startup: From Expression Text to a Proxy

An *advisor* is Spring's pairing of advice with a selection rule. For the timing advisor, Spring needs to know whether there is any eligible method on a bean before it spends the effort to wrap that bean. It doesn't need an order ID to make that decision.

```mermaid
sequenceDiagram
    participant C as Context
    participant A as Auto-proxy creator
    participant F as Advisor factory
    participant M as Pointcut matcher
    participant P as Proxy
    C->>A: Register creator
    C->>A: Post-process checkout
    A->>F: Find aspect advisors
    F-->>A: Return timing advisor
    A->>M: Check class and methods
    M-->>A: Approve can match
    A->>P: Build class proxy
    A-->>C: Expose checkout proxy
```

1. **Context** processes `@EnableAspectJAutoProxy`. `AspectJAutoProxyRegistrar` registers `AnnotationAwareAspectJAutoProxyCreator`, the **Auto-proxy creator**, so Spring can apply it as a bean post-processor. A bean post-processor can inspect a bean as Spring creates it and return a replacement reference.
2. **Context** passes the initialized checkout bean to **Auto-proxy creator**. In this ordinary singleton creation path, `AbstractAutoProxyCreator.postProcessAfterInitialization` calls `wrapIfNecessary` to decide whether to replace the reference.
3. **Auto-proxy creator** looks for candidate advisors. `BeanFactoryAspectJAdvisorsBuilder` discovers registered aspect types and uses `ReflectiveAspectJAdvisorFactory`, the **Advisor factory**, to turn advice declarations into advisors. Discovery can happen while Spring processes an earlier bean; it isn't redone from scratch for every bean.
4. **Advisor factory** returns the timing advisor. Its `AspectJExpressionPointcut` holds the selection rule, and `AspectJAroundAdvice` represents the call to `time`. The empty `@Pointcut` declaration supplies a reusable name; it isn't itself advice.
5. **Auto-proxy creator** asks **Pointcut matcher** whether the advisor can apply. `AopUtils` uses the pointcut's `ClassFilter` to reject irrelevant types and its `MethodMatcher` to check candidate methods. The pointcut uses AspectJ's `PointcutParser` to turn the expression into a matcher when needed and resolves implementation methods against the target class.
6. **Pointcut matcher** reports that `approve` can match. AspectJ's method-level result is a `ShadowMatch`: it can say that a method always matches, never matches, or needs more information from a call. A bean can need a proxy even though most of its methods don't need this advice.
7. **Auto-proxy creator** uses `ProxyFactory` to build **Proxy**. Here Spring uses a CGLIB subclass, a generated subtype that can intercept calls to overridable methods. The initialized `CheckoutService` remains the target.
8. **Auto-proxy creator** returns **Proxy** to **Context** as the exposed bean reference. A lookup of `CheckoutService` returns that reference. In this example this work happens during `refresh()`, on the thread that called it.

### Runtime: From Proxy Entry to the Target

An *interceptor* is a unit of code Spring can run around a method invocation. For a proxy method, Spring obtains a method-specific list of interceptors, called the *chain*. `DefaultAdvisorChainFactory` builds the list from applicable advisors, and `AdvisedSupport` can reuse the resulting chain. `preview` doesn't include the timing interceptor simply because `approve` on the same object does.

```mermaid
sequenceDiagram
    participant C as Caller
    participant P as Proxy
    participant I as Invocation
    participant A as Timing advice
    participant T as Checkout target
    C->>P: Call approve
    P->>I: Start interceptor chain
    I->>A: Invoke timing advice
    A->>I: Proceed with remaining chain
    I->>T: Call approve
    T-->>I: Return approval
    I-->>A: Return approval
    A-->>I: Record time and return
    I-->>P: Return result
    P-->>C: Return result
```

1. **Caller** calls `approve` on **Proxy**. The generated subclass intercepts that entry, so Spring sees the method and its arguments before **Checkout target** runs.
2. **Proxy** starts the chain through **Invocation**. `ReflectiveMethodInvocation` carries the proxy, target, method, arguments, and current chain position. The list can be reused; the position and arguments belong to this call.
3. **Invocation** advances to **Timing advice** after any earlier interceptors. For the AspectJ-style advisor, Spring also inserts `ExposeInvocationInterceptor` ahead of the advice. It makes the current invocation available on the calling thread and restores the previous value on exit, so nested calls don't leave the wrong invocation in place.
4. **Timing advice** starts the clock and calls `proceed()`. Spring supplies a `MethodInvocationProceedingJoinPoint` to the advice. Its `proceed()` resumes **Invocation** using an invocable clone positioned at the rest of the chain, rather than entering **Proxy** again.
5. Once the remaining chain is exhausted, **Invocation** calls `approve` on **Checkout target**. The target executes the business method; it doesn't evaluate the timing rule.
6. **Checkout target** returns the approval to **Invocation**, which returns it to **Timing advice**. On failure, the exception travels back through the same call stack instead.
7. **Timing advice** records the elapsed time and returns the original result to **Invocation**. On the exceptional path, `finally` still runs and the original exception continues outward if the sink returns normally.
8. **Invocation** hands the result to **Proxy**, and **Proxy** returns it to **Caller**. No worker thread was created for this advice. If three callers enter at once, they run three invocations and share the same singleton aspect and sink.

There is an important difference between method eligibility and a condition that depends on a particular call. For example, `args(java.lang.String)` can narrow a method that declares a broader parameter type to executions with a `String` argument. If `MethodMatcher.isRuntime()` says a call-time test is needed, the chain carries the interceptor together with its matcher. `ReflectiveMethodInvocation.proceed()` evaluates that check against the current arguments when it reaches the entry. A false result skips the interceptor, not the business method. Spring can cache the chain, but it can't cache the answer for all future arguments.

### See It Yourself

Set a breakpoint in `AbstractAutoProxyCreator.wrapIfNecessary` while the context refreshes. Follow the `CheckoutService` bean into `AspectJExpressionPointcut.matches` and inspect the method and target class. Spring checks candidate methods as needed; don't expect it to visit them in source order.

Then set breakpoints in `ReflectiveMethodInvocation.proceed` and `CheckoutTimingAspect.time`. Run the test in the final section. `approve` on the managed bean reaches `time`; `preview` and the sandbox approval don't. Step through `invocation.proceed()` on a matching call to see the target return before the sink receives a record.

**Key points**
- Spring builds advisors and decides which beans need proxies during bean creation; it doesn't parse the annotation text on every call.
- Static checks narrow the set of methods; a runtime matcher narrows individual calls when necessary.
- The chain can be reused, but arguments and progress through the chain belong to one invocation.
- Around advice runs on the caller's thread unless some other part of the call explicitly changes threads.

## Keep the Pointcut Safe in Production

Imagine you're rolling out `@TimedCheckout` gradually. For one release, you want to keep timing the old `approve(String)` method in checkout application code even if its marker hasn't landed yet. The risk is not in adding the exception. It's in letting that exception escape the package boundary.

```mermaid
flowchart TD
    B["Sandbox approve"] --> L{"Loose expression"}
    L -->|Name branch passes| W["Unexpected timing"]
    B --> S{"Scoped expression"}
    S -->|Package check fails| N["No timing"]
    C["Checkout approve"] --> S
    S -->|Package and method pass| Y["Expected timing"]
```

1. **Sandbox approve** enters **Loose expression**. The signature branch can pass by itself, so the sandbox call produces **Unexpected timing**.
2. **Sandbox approve** also illustrates the **Scoped expression**. Its package check fails regardless of the method name or marker, so the result is **No timing**.
3. **Checkout approve** enters **Scoped expression** from the intended package. It passes the public-method check and matches the marker or the exact fallback signature, giving **Expected timing**.

The following is a comparison, not a second aspect to register alongside the working one. It also collects a few useful alternative selectors in one place.

```java
package com.example.checkout.aop;

import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.annotation.Pointcut;

@Aspect
public class CheckoutPointcutExamples {

    @Pointcut("execution(public * *(..)) && within(com.example.checkout.app..*)")
    public void publicCheckoutMethod() {
    }

    @Pointcut("@annotation(com.example.checkout.aop.TimedCheckout)")
    public void timingMarker() {
    }

    @Pointcut("publicCheckoutMethod() && timingMarker() || execution(* approve(java.lang.String))") // Wrong: the fallback escapes the boundary.
    public void looseAlternative() {
    }

    @Pointcut("publicCheckoutMethod() && (timingMarker() || execution(* approve(java.lang.String)))") // Right: both branches stay in checkout.
    public void scopedAlternative() {
    }

    @Pointcut("execution(* preview(java.lang.String))") // Does not match preview(CharSequence).
    public void declaredStringPreview() {
    }

    @Pointcut("execution(* preview(..)) && args(java.lang.String)") // Tests the argument on this call.
    public void invokedWithStringPreview() {
    }

    @Pointcut("bean(checkoutService)")
    public void namedCheckoutBean() {
    }

    @Pointcut("target(com.example.checkout.app.CheckoutService)")
    public void checkoutTargetType() {
    }

    @Pointcut("this(com.example.checkout.app.CheckoutService)")
    public void checkoutProxyType() {
    }
}
```

`&&` binds more tightly than `||`. The loose alternative reads as “public checkout method and marked, **or** any `approve(String)`.” The scoped alternative reads as “public checkout method, **and** either marked or the fallback signature.” Once the rollout finishes, remove the fallback rather than keeping two ways to opt in indefinitely.

Choose a selector based on what you actually need to distinguish. `execution(* preview(java.lang.String))` checks the declared method signature, so it doesn't match `preview(CharSequence)`. `args(java.lang.String)` checks the supplied argument: in the example, a `String` can match while a `StringBuilder` passed to that same method doesn't. Use the runtime test only if those calls really need different treatment.

`bean(checkoutService)` matches a Spring bean name, here the name assigned by the `@Bean` method. It can separate two beans of the same type, but it couples the rule to a name that someone may change. `target` tests the real object; `this` in a Spring pointcut tests the proxy. With the subclass proxy shown here, both type selectors can match. If you expose the same target through an interface-based JDK proxy, the proxy isn't a `CheckoutService`, even though its target is. Prefer selectors that don't depend on the proxy type unless that distinction is the policy.

Under load, the expensive part of an overbroad rule is often what it causes the advice to do. If every preview emits one timing record, the sink sees one more unit of work per preview. A sink that blocks on I/O makes callers wait; a sink that queues indefinitely can turn bursts into memory pressure. For optional timing, keep the sink non-blocking or bounded where appropriate, account for dropped records, and don't use order IDs as metric labels. A label is a dimension used to group measurements; one value per order creates groups you rarely need and have to store.

Keep the sink thread-safe and define its failure behavior. In this example a sink exception from `finally` could replace the checkout exception or make a successful approval look like a failure. Don't let optional telemetry do that in production. Isolate expected sink failures at the telemetry boundary. Also decide what elapsed time means: the timer includes time spent in advice placed inside it, so putting it outside a retry measures the whole operation, while putting it inside can measure individual attempts.

**Key points**
- Put shared restrictions outside parenthesized alternatives, and test a near miss from outside the boundary.
- Use `execution` for declared parameters and `args` only when the argument on the call matters.
- Treat pointcut scope as a capacity decision: each extra match can add synchronous work and output.
- Decide what a sink failure means before deploying around advice on a write operation.

## What a Pointcut Expression Is NOT

```mermaid
flowchart LR
    C["Caller"] -->|Bean reference| P["Checkout proxy"]
    C -->|Direct reference| T["Checkout target"]
    P -->|Match| A["Timing advice"]
    P -->|No match| T
    A -->|Proceed| T
    T --> B["Business rules"]
```

1. **Caller** with the managed bean reference enters **Checkout proxy**. **Caller** with a direct reference reaches **Checkout target** without going through the matching path.
2. **Checkout proxy** sends a matching call through **Timing advice**. For a nonmatching call it reaches **Checkout target** without this timing advice.
3. **Timing advice** uses **Proceed** to reach **Checkout target**. The advice surrounds the operation; it doesn't replace it.
4. **Checkout target** runs **Business rules** on either path. Rules required for correctness can't depend on optional timing having run.

### Not a Selector for Every Call Site

A *call site* is the line of code that makes a call. Spring AOP doesn't use the pointcut to rewrite those lines. For this example, `new CheckoutService().approve("A-17")` runs `approve` without timing, despite the marker. An internal call such as `this.approve(...)` on the target also doesn't re-enter the proxy. That's a different problem from an expression that fails to match.

Similarly, a subclass proxy can't override a `final` method, so a matched `final` method won't be advised through it. If Spring needs to subclass a `final` class to apply an advisor, it can't create the proxy and startup fails for that bean. Don't try to fix either case by widening the expression.

### Not an Argument-Value Predicate

`args(java.lang.String)` doesn't mean “the order ID starts with `A-`.” It selects on type, not field contents or business meaning. If you need an order ID to satisfy a rule, say so in validation or business code. The `Objects.requireNonNull` call in `approve` is deliberately independent of the value selected for timing. It checks the ID even when someone calls the target directly.

### Not a Permission Check

The timing marker says where to measure. It doesn't say who is allowed to approve an order. An expression can stop matching after a package move or a method override; neither should grant a caller more access. Use an explicit authorization mechanism for access decisions and verify denied calls in tests. Don't make a timing event evidence that permission was checked.

**Key points**
- For missing advice, check the reference and whether the method is interceptable before editing the expression.
- Keep value checks and required business rules in code that runs regardless of timing.
- Keep measurement policy separate from authorization policy.

## Putting It All Together

Prove the boundary with calls that are close enough to fool a loose expression. A sandbox method should have the same name, parameter type, visibility, and marker as the real approval. The package should be the only reason the sandbox call isn't timed. Test a direct call too: it distinguishes a correctly applied proxy rule from timing accidentally added to the method body.

```mermaid
flowchart TD
    F["Fresh Spring context"] --> R["Recording sink"]
    F --> B["Managed checkout and sandbox"]
    B --> N["Preview and sandbox stay quiet"]
    B --> Y["Checkout approval records once"]
    B --> X["Checkout failure records once"]
    R --> E["Assert recorded operations"]
    N --> E
    Y --> E
    X --> E
```

1. **Fresh Spring context** registers **Recording sink** before refresh, so the aspect records into a list the test can inspect.
2. **Fresh Spring context** also exposes **Managed checkout and sandbox**. Both are Spring beans, so missing sandbox timing can't be explained away by a direct construction.
3. **Preview and sandbox stay quiet** checks the two halves of the boundary: the unmarked preview is inside the package, and the marked sandbox method is outside it.
4. **Checkout approval records once** checks that a matching call returns normally and adds exactly one operation to the sink.
5. **Checkout failure records once** checks that a matching call still emits a duration when it throws, without replacing the exception.
6. **Recording sink** supplies the actual values to **Assert recorded operations**. Each assertion runs at the relevant boundary, so a failure tells you which call matched unexpectedly.

```java
package com.example.checkout.sandbox;

import com.example.checkout.aop.TimedCheckout;

public class SandboxService {

    @TimedCheckout // Same marker and signature, intentionally outside checkout app.
    public String approve(String orderId) {
        return "sandbox:" + orderId;
    }
}
```

Use `org.junit.jupiter:junit-jupiter` 6.1 for the test. It starts the same configuration as the example, supplies the sink with a constructor dependency, and calls the managed references. There is no need to assert an elapsed-time threshold: the pointcut contract is about which calls record, not how fast the test machine runs.

```java
package com.example.checkout.config;

import com.example.checkout.aop.TimingSink;
import com.example.checkout.app.CheckoutService;
import com.example.checkout.sandbox.SandboxService;

import org.junit.jupiter.api.Test;
import org.springframework.aop.support.AopUtils;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class CheckoutTimingTest {

    @Test
    void timesOnlyMarkedCheckoutCallsThroughTheProxy() {
        List<String> operations = new ArrayList<>();
        TimingSink sink = (operation, elapsedNanos) -> operations.add(operation);

        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(CheckoutConfiguration.class, SandboxService.class);
            context.registerBean(TimingSink.class, () -> sink);
            context.refresh();

            CheckoutService checkout = context.getBean(CheckoutService.class);
            SandboxService sandbox = context.getBean(SandboxService.class);
            assertTrue(AopUtils.isAopProxy(checkout));

            assertEquals("preview:A-17", checkout.preview("A-17"));
            assertEquals("sandbox:A-17", sandbox.approve("A-17"));
            assertEquals(List.of(), operations);

            var directCheckout = new CheckoutService();
            assertEquals("approved:A-17", directCheckout.approve("A-17")); // Direct call: no timing.
            assertEquals(List.of(), operations);

            assertEquals("approved:A-17", checkout.approve("A-17")); // Bean call: one timing.
            assertEquals(List.of("approve"), operations);

            assertThrows(NullPointerException.class, () -> checkout.approve(null));
            assertEquals(List.of("approve", "approve"), operations);
        }
    }
}
```

An assertion that the bean is proxied is useful for diagnosis, but it isn't the main proof: an unrelated advisor could also cause a proxy to exist. The proof is the positive and negative record counts. When you add a method, move a package, or annotate an override, decide which test case the change resembles and verify the behavior at the same boundary your application uses.

**Key points**
- Test one positive match and negative cases that each miss for a different reason.
- Exercise the managed proxy, and use a direct call only to prove what the proxy contributes.
- Assert the selected behavior and the original result or exception, not a timing threshold.
