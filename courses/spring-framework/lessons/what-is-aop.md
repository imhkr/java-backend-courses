# What is AOP?

The checkout team adds a rule: every attempt to place an order must produce a timing log. The first developer puts a clock and a `finally` block inside `placeOrder`. The next copies them into `cancelOrder`. Two weeks later, the cancellation log still measures milliseconds but labels them as nanoseconds.

Then security asks who may cancel an order, and support asks who actually did. Those are different questions. An authorization check decides whether to proceed. An audit record preserves evidence of what happened. Neither belongs in a calculation that decides how much stock to release.

These are *cross-cutting concerns*: responsibilities that apply across several parts of the application. In the revised checkout service, the order methods keep the business rules. Spring supplies a wrapper around the service, and callers use that wrapper to reach the order methods.

Timing is the first behavior the team moves into the wrapper. It now measures both successful and failed calls the same way. The team also learns to ask a question that matters more than where the annotation sits: did this call actually go through the wrapper?

**Aspect-oriented programming (AOP) is a way to keep cross-cutting behavior in one place and apply it at selected points in a program’s execution.**

## The Boundary You Want to Protect

Start with the policy, not the annotation. “Time externally invoked checkout operations” identifies a useful boundary: the call from a checkout client into the service. “Time everything under `com.example`” includes small helpers, configuration code, and operations no one intends to monitor. It also creates a much larger set of calls to review every time the package grows.

Spring AOP applies behavior at *join points*: places where the behavior can run. In Spring AOP, those places are method executions reached through a *proxy*, an object that stands between the caller and the object doing the work. That working object is the *target*. A *pointcut* selects which methods qualify. *Advice* is the behavior that runs at a selected method. An *aspect* groups the selection and the behavior.

```mermaid
flowchart LR
    C["Checkout client"] --> P["Checkout proxy"]
    P --> M["Does the method match?"]
    M -->|Yes| A["Timing advice"]
    A --> T["Checkout target"]
    M -->|No| T
```
1. The Checkout client calls the Checkout proxy using the service’s normal method signature.
2. The Checkout proxy uses the answer to Does the method match? to determine whether Timing advice belongs in this call. It can reuse matching work for later calls to the same method.
3. On Yes, Timing advice starts the clock and continues the call into the Checkout target. It measures elapsed time when the target returns or throws.
4. On No, this timing behavior is skipped and the call reaches the Checkout target without it. The diagram shows one policy; a real proxy can apply other policies independently.

The same shape supports several policies, but each owns a different decision. Logging emits operational details, such as elapsed time or exception type. Method security can deny an invocation before the business method runs. A transaction groups database work so it can commit or roll back as a unit. Auditing preserves evidence of an action, usually including an actor, an operation, and an outcome. A timing log is not an audit record, and a method returning normally is not necessarily proof that a database commit succeeded.

Use the boundary that matches the evidence you need. If you want to know whether an HTTP request reached the application, a service aspect cannot see requests rejected before checkout is called. If you want to know whether the order service executed regardless of whether its caller was HTTP or a batch job, the service boundary is a better fit.

**Key points**
- A pointcut selects methods; advice defines what happens at those methods.
- A Spring AOP policy applies to calls through the proxy, not to every execution of the target’s code.
- Logging, authorization, transactions, and auditing may share a boundary without sharing responsibilities.

## Write One Timing Policy

Use a plain Spring application context so that the proxy boundary is visible. The example needs `spring-context` and `spring-aop` from Spring Framework 7.1, plus `org.aspectj:aspectjweaver` for Spring’s support for AspectJ-style annotations and pointcut expressions. Use the course’s dependency management to keep the versions aligned. The example uses the JDK’s `System.Logger`, so it does not require a separate logging library. Each public type goes in its own file.

```mermaid
flowchart LR
    F["Checkout configuration"] --> S["Checkout service bean"]
    F --> A["Timing aspect bean"]
    F --> E["Proxy support"]
    A -->|Selects marked methods| E
    S -->|Eligible target| E
    E --> P["Wrapped service bean"]
    D["Demo caller"] -->|Gets service| P
```
1. Checkout configuration declares the Checkout service bean, the Timing aspect bean, and enables Proxy support.
2. The Timing aspect bean tells Proxy support which methods to select and what to run around them.
3. Proxy support checks the Checkout service bean for eligible methods. It creates the Wrapped service bean because the checkout operation matches.
4. The Demo caller gets the Wrapped service bean from the context. Its method calls can now reach the timing policy without the caller managing clocks or logs.

First, give the boundary a name. `@TimedOperation` is a marker annotation: it labels a method but has no implementation of its own. `RUNTIME` keeps the marker available to Spring when it examines the method.

```java
package com.example.checkout;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
public @interface TimedOperation {
}
```

The service accepts orders with a positive quantity. Keep the exception: it lets you see whether the timing policy handles failure without replacing it with a successful response. This is a plain Java object; no database is involved in the example.

```java
package com.example.checkout;

public class CheckoutService {

    @TimedOperation
    public String placeOrder(String orderId, int quantity) {
        if (quantity < 1) {
            throw new IllegalArgumentException("Quantity must be positive");
        }
        return "accepted:" + orderId;
    }

    public String status() {
        return "ready";
    }
}
```

The aspect uses *around advice*: advice that can execute both before and after the rest of the call. The `@annotation` pointcut means “match a method bearing this annotation.” `ProceedingJoinPoint` gives the advice access to the current invocation. `proceed()` continues it; if other advice follows, that advice runs before the target is called.

```java
package com.example.checkout;

import java.lang.System.Logger;
import java.lang.System.Logger.Level;
import java.util.concurrent.TimeUnit;

import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;

@Aspect
public class TimingAspect {

    private static final Logger LOGGER =
            System.getLogger(TimingAspect.class.getName());

    @Around("@annotation(com.example.checkout.TimedOperation)")
    public Object measure(ProceedingJoinPoint invocation) throws Throwable {
        if (!LOGGER.isLoggable(Level.INFO)) {
            return invocation.proceed();
        }

        long startedAt = System.nanoTime();
        try {
            return invocation.proceed(); // Continue once and preserve the result.
        } finally {
            long elapsedMicros =
                    TimeUnit.NANOSECONDS.toMicros(System.nanoTime() - startedAt);
            LOGGER.log(Level.INFO, "operation={0} elapsedMicros={1}",
                    invocation.getSignature().toShortString(), elapsedMicros);
        }
    }
}
```

`System.nanoTime()` measures elapsed time, not a calendar timestamp. The conversion makes the elapsed unit explicit. The `finally` block is reached whether the order is accepted or rejected. There is no catch block to swallow the original exception. The log identifies the operation without copying its arguments, and the disabled-level path skips the clock and message construction.

`@Aspect` describes the policy but does not, on its own, register an object in this context. The `@Bean` method does that. `@EnableAspectJAutoProxy` turns on Spring’s proxy support for these aspects. The configuration requests a class-based proxy so the demonstration can look up the bean by its concrete service type.

```java
package com.example.checkout;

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
    TimingAspect timingAspect() {
        return new TimingAspect();
    }
}
```

```java
package com.example.checkout;

import org.springframework.aop.support.AopUtils;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class CheckoutDemo {

    public static void main(String[] args) {
        try (var context =
                     new AnnotationConfigApplicationContext(CheckoutConfiguration.class)) {
            CheckoutService checkout = context.getBean(CheckoutService.class);

            System.out.println("Spring AOP proxy: " + AopUtils.isAopProxy(checkout));
            System.out.println(checkout.status());
            System.out.println(checkout.placeOrder("order-42", 2));

            try {
                checkout.placeOrder("order-43", 0);
            } catch (IllegalArgumentException exception) {
                System.out.println(exception.getMessage());
            }
        }
    }
}
```

The ordinary output is `Spring AOP proxy: true`, `ready`, `accepted:order-42`, and `Quantity must be positive`. With `INFO` enabled for the aspect, both calls to `placeOrder` produce timing logs; `status` does not. The logger controls its own output stream and formatting, so do not infer a fixed interleaving with `System.out`.

**Key points**
- A marker selects an explicit boundary; it does not execute code by itself.
- An `@Aspect` and proxy support must both be present in the context.
- Timing advice calls `proceed()` once and measures the exceptional path as well as the normal path.

## Under the Hood

The line `checkout.placeOrder("order-42", 2)` looks like a call to the original class. The reference, however, points to a generated subclass. Spring prepared that subclass at bean creation time. When the call arrives, the subclass routes it through a chain of *interceptors*: objects that can continue, wrap, or stop a method invocation.

```mermaid
sequenceDiagram
    participant C as Context
    participant A as Auto-proxy creator
    participant P as Checkout proxy
    participant I as Timing advice
    participant T as Checkout target
    C->>A: Enable proxy processing
    A->>A: Find matching advisor
    A->>P: Create proxy for target
    A-->>C: Expose proxy as bean
    C->>P: Demo calls placeOrder
    P->>I: Invoke matching advice
    I->>T: Continue via proceed
    T-->>I: Return result or throw
    I->>I: Record elapsed time
    I-->>P: Return result or rethrow
    P-->>C: Result to demo caller
```
1. Context enables proxy processing when it handles `@EnableAspectJAutoProxy`. Auto-proxy creator is the Spring component that decides which beans to wrap.
2. Auto-proxy creator finds a matching advisor for the service. An advisor pairs a selection rule with advice.
3. Auto-proxy creator creates Checkout proxy, which holds the configuration needed to dispatch to Checkout target.
4. Auto-proxy creator returns Checkout proxy to Context as the exposed service bean, so callers retrieving the service get Checkout proxy.
5. The demo, represented by Context for this arrow, obtains Checkout proxy and calls `placeOrder` on it.
6. Checkout proxy dispatches into the matching call chain and invokes Timing advice.
7. Timing advice calls `proceed()` to continue the chain. There is no second policy in this example, so the call reaches Checkout target.
8. Checkout target returns the accepted order or throws the validation exception.
9. Timing advice records elapsed time in `finally` for either outcome.
10. Timing advice returns the result or lets the exception propagate to Checkout proxy.
11. Checkout proxy delivers the same outcome to the demo caller, represented by Context. The context itself is not on the runtime call path.

### Startup: Build the Wrapper

`@EnableAspectJAutoProxy` imports `AspectJAutoProxyRegistrar`. The registrar requests an `AnnotationAwareAspectJAutoProxyCreator`, a `BeanPostProcessor`: a component that can inspect or replace a bean as it is initialized. Registering the processor early lets it see ordinary application beans as the context creates them.

The auto-proxy creator finds eligible advisors, including those built from `@Aspect` methods. For this example, the advisor contains a method selection rule derived from the annotation expression and a piece of advice for `TimingAspect.measure`. This gives Spring a way to check a candidate class without running any checkout code.

For an ordinary singleton with no circular dependency, the original `CheckoutService` is instantiated and initialized first. The normal wrapping path then runs through `AbstractAutoProxyCreator.postProcessAfterInitialization`. It checks whether any advisor applies to the type. The marker on `placeOrder` makes the service eligible even though `status` is not a match. This is a bean-level wrapper with method-level selection.

Spring uses `ProxyFactory` to create the wrapper. With class-based proxying selected here, Spring uses CGLIB support to generate a subclass of `CheckoutService`. The proxy and target are separate objects in this example. Internally, the proxy’s configuration contains the advisors and a `TargetSource`, which supplies the original service instance. The context exposes the proxy as the shared singleton bean instead of handing out the unwrapped service reference.

### Runtime: Build or Reuse the Call Chain

On `placeOrder`, the generated subclass hands control to the interceptor code in `CglibAopProxy`, on the calling thread. The proxy obtains the target and consults `AdvisedSupport` for the interceptors for this method. Spring can cache method-specific chains, so it does not rescan all aspect methods on every request. The marker-based selection here does not need to examine the order ID or quantity. Some other pointcuts can require a runtime argument check.

For an advised call, Spring uses a `MethodInvocation` to carry the current method, arguments, target, and progress through the chain. `ReflectiveMethodInvocation.proceed()` is the central chain-walking implementation. It advances through the interceptors, then invokes the target when there is nothing left to run. The chain describes what can run; the invocation carries state for this particular call. Two requests can use the same cached chain without sharing where they are in it.

Spring represents the aspect’s method using `AspectJAroundAdvice`. It presents the invocation to `TimingAspect.measure` as a `ProceedingJoinPoint`. That is why `invocation.proceed()` means “continue from here,” not “call the target directly.” If transaction advice were next in the chain, `proceed()` would enter its work before reaching `CheckoutService`.

The target return or exception then travels back through the chain in reverse order. There is no executor or new thread in this example. If the caller runs on a request thread, so does the advice. Both the chain walk and the synchronous part of logging therefore count toward how long the caller waits.

### See It Yourself

Put breakpoints on `AbstractAutoProxyCreator.postProcessAfterInitialization`, `TimingAspect.measure`, and `CheckoutService.placeOrder`. Run `CheckoutDemo`. At the first breakpoint, inspect the bean named `checkoutService`; it arrives as the original bean. Finish that call to see the replacement returned by the processor. At the advice breakpoint, step through `proceed()` and watch the service breakpoint fire. On the invalid order, the service throws before the advice reaches `finally`. Then compare `status`: the reference is still a proxy, but it never enters `TimingAspect.measure`.

**Key points**
- Startup discovers advisors and wraps eligible beans; it does not execute the advised operation.
- Runtime dispatch uses a method-specific chain and keeps each call’s progress separate.
- Around advice resumes the rest of the chain, not necessarily the target itself.
- Spring AOP does not create a new thread for this invocation.

## Make the Policy Survive Production

The easiest way to lose a policy is to lose the proxy at the call site. The method still works. A test that checks only its return value can pass while production misses timing, authorization, or transaction behavior.

```mermaid
flowchart TD
    C["Caller has a service reference"] --> Q["Is it the Spring proxy?"]
    Q -->|Yes| P["Proxy checks the method"]
    Q -->|No| T["Target runs directly"]
    P -->|Matches| A["Advice wraps the call"]
    P -->|Does not match| U["Target runs without this advice"]
    A --> R["Target returns or throws"]
```
1. Caller has a service reference starts with the object the code will use, not the type name written on the variable.
2. Is it the Spring proxy? distinguishes the wrapper from a raw target reference. On No, Target runs directly, so Spring advice has no chance to run.
3. On Yes, Proxy checks the method selects the applicable advice. On Does not match, Target runs without this advice; other policies may still apply.
4. On Matches, Advice wraps the call. In this timing example, advice continues to the target rather than stopping the call.
5. Target returns or throws, and timing still runs on the way back. Authorization advice can instead deny the invocation without ever reaching this box.

### Test the Call You Will Make

The following class places the wrong and right entry points next to each other. Both return `accepted:order-42`; only one goes through the timing policy. A direct construction test is useful for the quantity rule, but it cannot prove interception.

```java
package com.example.checkout;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public class CheckoutCallPaths {

    public static String rawCall() {
        return new CheckoutService().placeOrder("order-42", 2); // Bypasses advice.
    }

    public static String advisedCall() {
        try (var context =
                     new AnnotationConfigApplicationContext(CheckoutConfiguration.class)) {
            var checkout = context.getBean(CheckoutService.class);
            return checkout.placeOrder("order-42", 2); // Crosses the proxy.
        }
    }
}
```

Creating the context inside `advisedCall` makes the comparison runnable; do not create a context per order in an application. A Spring-managed caller normally receives the managed service by constructor injection. Use a plain unit test for checkout rules and a context-backed test for the policy, checking the intended effect rather than merely asserting that the bean is a proxy. A proxy can exist for one method while another method does not match. A call from a target method directly to another method on `this` likewise does not cross the proxy. There is a lesson dedicated to that trap; for now, keep the rule that the reference and call route matter.

### Keep Advised Methods Interceptable

The timing example uses a class-based proxy. It can override an ordinary public method, but Java does not allow it to override a `final` method. Here are the two method declarations in distinct, complete classes:

```java
package com.example.checkout;

public class FinalMethodCheckoutService {

    @TimedOperation
    public final String placeOrder(String orderId) { // Cannot be overridden.
        return "accepted:" + orderId;
    }
}
```

```java
package com.example.checkout;

public class OverridableCheckoutService {

    @TimedOperation
    public String placeOrder(String orderId) { // Can be intercepted by a subclass.
        return "accepted:" + orderId;
    }
}
```

If registered as eligible Spring beans under the example’s class-based configuration, the first method is not advised; the second can be. Do not count on a startup failure to catch the first case. An eligible `final` class is different: Spring cannot create the requested subclass proxy at all, so creation of that bean fails. The next lesson examines how interface-based proxies change the constraints.

### Budget for the Advice, Not Just the Call

Around advice runs on every matching invocation. On a busy path, the cost of formatting, queueing, or writing a log can matter more than the proxy dispatch. A blocked sink can increase request latency; an asynchronous logger can instead build a backlog, block, or drop messages depending on its configuration. Use per-call logs when the event is worth keeping. If you only need rates and timing distributions, consider aggregated metrics rather than one `INFO` line per order. Do not put order IDs, customer IDs, or other unbounded values into metric labels.

Order matters when policies share a method. If timing wraps a transaction, it includes the work the transaction interceptor does before and after the method, including commit if that interceptor owns the transaction. If timing runs inside it, the timing can finish before commit. If authorization rejects the call outside timing, the timing advice will not see the rejection. Draw the nesting you want and exercise both denial and failure paths. Normal return from an inner method is not proof that an outer transaction committed.

An audit write also needs a failure policy. If the record is evidence of a committed change, writing it to the same database transaction can keep the audit row and change together. If it must record a rejected attempt, a write participating in a transaction that rolls back will not preserve it. A general timing aspect cannot decide which of those contracts your organization needs. Keep audit fields explicit and decide which failures must prevent the operation from proceeding.

**Key points**
- Test the observable policy effect through the managed bean, not just the business result.
- A class-based proxy cannot advise a `final` method or subclass a `final` class.
- Advice adds work to the caller’s path; measure the policy at the traffic level it will see.
- Policy order determines what timing and auditing can honestly claim happened.

## What AOP Is NOT

```mermaid
flowchart TD
    Q["Where must the rule hold?"]
    Q -->|At service entry| S["Spring AOP candidate"]
    Q -->|Inside one workflow| B["Explicit business logic"]
    Q -->|For every database writer| D["Database constraint"]
```
1. Where must the rule hold? starts with the scope of the guarantee, before choosing an implementation.
2. At service entry leads to Spring AOP candidate when callers normally enter through the managed service and the rule is reusable at that boundary.
3. Inside one workflow leads to Explicit business logic when the rule depends on business decisions or must be visible in the order of operations.
4. For every database writer leads to Database constraint when the rule must also hold for jobs, scripts, or other applications that never invoke the checkout proxy.

### Not a Replacement for Business Logic

“An order quantity must be positive” belongs in a place that owns the order rule. Moving it into `TimingAspect` would make the business rule disappear when timing changes or the service is constructed directly. Keep the rule explicit, as in `CheckoutService`, and add a database constraint too if all writers must obey it. A useful aspect lets you change how you observe an operation without changing what the operation means.

### Not a Rewrite of Every Call Site

Spring uses AspectJ-style annotations in this example, but annotation syntax does not determine how interception happens. This is proxy-based AOP: the wrapper catches calls made through it. *Weaving* is a different implementation technique that alters bytecode, the instructions the JVM loads, so behavior can execute at locations that need not be proxy boundaries. `@EnableAspectJAutoProxy` does not turn on weaving. It does not make constructors, field accesses, or calls on objects created with `new` eligible for interception by this aspect.

### Not Proof of Security or Durability

A timing log tells you that timing advice ran and measured how long the rest of that invocation took. It does not tell you that a particular user was authorized, that a transaction committed, or that an audit record survived. Use Spring Security’s method authorization for service-entry authorization when that is the policy you need. Use transaction management for commit and rollback, and define auditing around the outcome you actually intend to retain. Do not treat a custom `finally` log as all three.

**Key points**
- AOP is useful for shared policies, not for hiding domain rules.
- AspectJ annotation syntax does not imply bytecode weaving.
- A proxy boundary is only one enforcement boundary; guarantees must cover every intended entry path.

## Putting It All Together

Return to the team’s original problem. They no longer copy clocks into `placeOrder` and `cancelOrder`. They select the operations that need the same timing behavior and let one aspect measure them. Adding another operation is a deliberate decision to mark that boundary and test it through the managed service, not an accidental consequence of putting a class in a package.

```mermaid
flowchart LR
    B["Choose a service boundary"] --> M["Mark the selected method"]
    M --> W["Let Spring wrap the bean"]
    W --> C["Call the managed service"]
    C --> V["Verify result and policy effect"]
    V --> R["Review cost and ordering"]
```
1. Choose a service boundary defines the operation from the caller’s perspective: placing an order is more useful to time than a helper that checks one integer.
2. Mark the selected method applies `@TimedOperation` to the entry method. The marker keeps the selection visible when the service changes.
3. Let Spring wrap the bean registers the aspect and enables proxy support. Spring can now combine the method selection with the timing behavior.
4. Call the managed service keeps callers on the exposed reference, so they actually enter the proxy.
5. Verify result and policy effect checks that a valid order returns, an invalid order still throws, both are timed, and `status` remains outside the policy.
6. Review cost and ordering checks the policy under representative traffic and decides where it belongs relative to security, transactions, and audit behavior.

Before adding a second aspect, write down its claim in one sentence. “Measure calls that reached checkout” differs from “record every denied attempt” and from “retain evidence of every committed cancellation.” Each claim tells you where the policy must run and which failure cases to test. When a policy cannot make its claim at a service boundary, widen or move the boundary rather than making the pointcut broader and hoping it will see more.

**Key points**
- Start with the policy claim, then choose the interception boundary.
- Verify a matching call, a nonmatching call, and the failure path through the managed service.
- Keep business rules in the target and use advice for behavior that genuinely repeats across operations.
