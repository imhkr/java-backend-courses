# Proxies: JDK vs CGLIB

Your checkout service has returned the same receipt for months. You add timing around checkout calls, leaving the service method alone. A configuration-only test still passes, but another test fails during startup: it asks Spring for a `CheckoutService`, and the object Spring exposes implements `Checkout` without extending `CheckoutService`.

You switch to a class-based wrapper. Now the concrete-type dependency works, but a `final` receipt-number method never produces a timing entry. The method still runs. The wrapper simply has no way to catch that call.

Both outcomes follow from two different Java rules. An object can implement the same interface as another object without being an instance of its class. An object can also extend that class, but it cannot override a method marked `final`.

Once you know which object Spring hands to callers and which methods that object can catch, you can predict both failures before starting the application.

**A Spring AOP proxy is an object that Spring exposes in place of a target so that calls through the proxy can run additional behavior before, after, or around calls to the target.**

## Choose the Type Callers Depend On

The *target* is the object that holds the application behavior, such as an instance of `CheckoutService`. *Advice* is behavior applied around selected calls, such as recording elapsed time. A *pointcut* selects the classes and methods eligible for that advice. An *advisor* puts the pointcut and advice together. Spring AOP, short for aspect-oriented programming, uses that combination to decide which calls to intercept without putting the timing code in `CheckoutService`.

A JDK dynamic proxy is a generated object that implements interfaces. If `CheckoutService` implements `Checkout`, the generated proxy can also implement `Checkout`, satisfying a constructor parameter of that type. It is not a `CheckoutService`. A public method declared only on `CheckoutService` is not part of the proxy’s `Checkout` API.

A CGLIB proxy is a generated subclass of the target class. CGLIB is the bytecode generation library Spring uses for this kind of proxy. A CGLIB proxy for `CheckoutService` is assignable to both `CheckoutService` and `Checkout`. It catches calls by overriding methods, so the class has to permit subclassing and the method has to permit overriding.

```mermaid
flowchart LR
    Caller["Checkout caller"] --> Contract["Checkout interface"]
    Contract --> Jdk["JDK proxy implements Checkout"]
    Contract --> Class["CGLIB proxy extends CheckoutService"]
    Jdk --> Target["CheckoutService target"]
    Class --> Target
```

1. The Checkout caller depends on the Checkout interface, which declares the operation it needs.
2. The JDK proxy implements Checkout, so it can satisfy that dependency without inheriting from CheckoutService.
3. The CGLIB proxy extends CheckoutService and inherits its implementation of the Checkout interface, so it can satisfy the same dependency.
4. Either proxy can forward an intercepted call to the CheckoutService target. The two branches show alternative setups, not two proxies in one call.

In the Spring Framework configuration used in this lesson, an eligible bean with a suitable application interface gets a JDK proxy unless you request class proxying. If it has no suitable interface, Spring can choose a CGLIB proxy even when `proxyTargetClass` is `false`. Read `false` as “do not require class proxying,” not “require JDK proxying.” Spring Boot, when it provides AOP auto-configuration, defaults to class-based proxies. A plain Framework test and a Boot application can therefore expose different types for the same target class.

Start with the caller’s contract. If callers only need `Checkout`, inject that interface. If they need methods that are intentionally part of a concrete class’s API, class proxying can preserve that API as long as the class and those methods can be overridden. Do not add a one-implementation interface to every bean merely to obtain a JDK proxy; use an interface when it defines a meaningful boundary for callers.

**Key points**
- A JDK proxy implements interfaces but is not an instance of the target class.
- A CGLIB proxy is a subclass and can intercept only methods it can override.
- Injecting a meaningful interface keeps clients independent of the proxy strategy.

## Run the Same Checkout Both Ways

Use Java 25 with Spring Framework 7.1. Put each Java listing in its own file under `com.example.checkout`. The example needs `org.springframework:spring-context` and `org.springframework:spring-aop`. It registers an advisor directly, so it does not need AspectJ annotations or Spring Boot. The Spring classes shown here are the same ones that make the proxy decision when Spring discovers the advisor through other configuration.

Start with a contract containing two operations. The second operation lets you test how each proxy handles a method whose implementation is `final`.

```java
package com.example.checkout;

public interface Checkout {
    String placeOrder(String orderId);

    String receiptNumber(String orderId);
}
```

```java
package com.example.checkout;

public class CheckoutService implements Checkout {

    @Override
    public String placeOrder(String orderId) {
        return "accepted:" + orderId;
    }

    @Override
    public final String receiptNumber(String orderId) { // A subclass cannot override this.
        return "receipt:" + orderId;
    }
}
```

`CheckoutInfrastructure` supplies the target, the advisor, and the caller. A `MethodInterceptor` is around advice: it receives a `MethodInvocation` and calls `proceed()` to continue the invocation. This advisor matches only classes assignable to `CheckoutService`, then selects the two named methods. The `finally` block prints a line even if the target throws, without changing the return value or swallowing the exception.

```java
package com.example.checkout;

import java.lang.reflect.Method;
import org.aopalliance.intercept.MethodInterceptor;
import org.springframework.aop.Advisor;
import org.springframework.aop.support.DefaultPointcutAdvisor;
import org.springframework.aop.support.StaticMethodMatcherPointcut;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class CheckoutInfrastructure {

    @Bean
    Checkout checkoutService() {
        return new CheckoutService();
    }

    @Bean
    CheckoutClient checkoutClient(Checkout checkout) {
        return new CheckoutClient(checkout); // Depend on the exposed contract.
    }

    @Bean
    Advisor checkoutTiming() {
        var pointcut = new StaticMethodMatcherPointcut() {
            @Override
            public boolean matches(Method method, Class<?> targetClass) {
                return method.getName().equals("placeOrder")
                        || method.getName().equals("receiptNumber");
            }
        };
        pointcut.setClassFilter(CheckoutService.class::isAssignableFrom);

        MethodInterceptor timing = invocation -> {
            long startedAt = System.nanoTime();
            try {
                return invocation.proceed(); // Run the rest of the call.
            } finally {
                long elapsedNanos = System.nanoTime() - startedAt;
                System.out.printf("%s timed in %d ns%n",
                        invocation.getMethod().getName(), elapsedNanos);
            }
        };
        return new DefaultPointcutAdvisor(pointcut, timing);
    }
}
```

```java
package com.example.checkout;

public class CheckoutClient {

    private final Checkout checkout;

    public CheckoutClient(Checkout checkout) {
        this.checkout = checkout;
    }

    public String submit(String orderId) {
        return checkout.placeOrder(orderId);
    }
}
```

`@EnableAspectJAutoProxy` registers Spring’s automatic proxy creator. It uses the `@AspectJ` style of advisor discovery as well as advisors registered directly, like `checkoutTiming`. This example uses two separate contexts so that each has exactly one proxy configuration. Do not register both configurations in a single context and expect each one to control a different bean.

```java
package com.example.checkout;

import org.springframework.aop.support.AopUtils;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.EnableAspectJAutoProxy;
import org.springframework.context.annotation.Import;

public class CheckoutProxyDemo {

    @Configuration(proxyBeanMethods = false)
    @EnableAspectJAutoProxy(proxyTargetClass = false)
    @Import(CheckoutInfrastructure.class)
    public static class JdkMode {
    }

    @Configuration(proxyBeanMethods = false)
    @EnableAspectJAutoProxy(proxyTargetClass = true)
    @Import(CheckoutInfrastructure.class)
    public static class ClassMode {
    }

    public static void main(String[] args) {
        run(JdkMode.class);
        run(ClassMode.class);
    }

    private static void run(Class<?> configuration) {
        try (var context = new AnnotationConfigApplicationContext(configuration)) {
            Checkout checkout = context.getBean(Checkout.class);
            CheckoutClient client = context.getBean(CheckoutClient.class);

            System.out.printf("JDK=%b, CGLIB=%b, concrete=%b%n",
                    AopUtils.isJdkDynamicProxy(checkout),
                    AopUtils.isCglibProxy(checkout),
                    checkout instanceof CheckoutService);
            System.out.println(client.submit("order-42"));
            System.out.println(checkout.receiptNumber("order-42"));
        }
    }
}
```

```mermaid
flowchart TD
    Start["CheckoutProxyDemo"] --> Jdk["JdkMode"]
    Start --> Class["ClassMode"]
    Jdk --> Both["Both calls timed"]
    Class --> One["Only placeOrder timed"]
    Both --> Values["Same checkout values"]
    One --> Values
```

1. CheckoutProxyDemo opens and closes a context for JdkMode, then does the same for ClassMode.
2. JdkMode exposes the two operations through the Checkout interface; the JDK proxy can apply the advisor to both calls.
3. ClassMode exposes a subclass; its proxy can override `placeOrder` but inherits `receiptNumber` without an override, so only `placeOrder` is timed.
4. Both runs print `accepted:order-42` and `receipt:order-42`. Equal business results do not prove that the same advice ran.

The JDK run reports `JDK=true, CGLIB=false, concrete=false`. The class-based run reports `JDK=false, CGLIB=true, concrete=true`. The elapsed times vary; one call with console output is a demonstration, not a proxy performance measurement.

One dependency detail matters when running this particular example: `@EnableAspectJAutoProxy` requires AspectJ’s weaver library on the classpath, even though the example does not declare any `@Aspect` classes or use an AspectJ weaving agent. Add `org.aspectj:aspectjweaver` to run the demo. Here it supplies library classes, not a separate mechanism for rewriting `CheckoutService`.

**Key points**
- The same advisor can run with either proxy strategy.
- A `final` implementation method remains interceptable through a JDK proxy’s interface.
- The caller can receive the correct value even when advice never ran.

## Under the Hood

There are two different timelines: producing the object that other beans receive, and invoking a method on that object. For the ordinary singleton in this example, Spring chooses and creates the proxy during context startup. It does not generate a new wrapper for every request.

### Startup: Expose the Proxy, Keep the Target

`@EnableAspectJAutoProxy` imports `AspectJAutoProxyRegistrar`. The registrar uses `AopConfigUtils` to register `AnnotationAwareAspectJAutoProxyCreator` as infrastructure. An *auto-proxy creator* is a bean post-processor: Spring calls it while building other beans and gives it a chance to substitute an object for the one it was handed.

Spring constructs `CheckoutService` via the `@Bean` method and initializes it. For this bean, `AbstractAutoProxyCreator.postProcessAfterInitialization` checks whether it should wrap the result. `AbstractAdvisorAutoProxyCreator` finds candidate advisors and filters them for the target type. The pointcut’s class filter admits `CheckoutService`, and the method matcher identifies the checkout operations. `CheckoutClient` does not pass that class filter, so it needs no timing proxy.

When the auto-proxy creator wraps `CheckoutService`, it uses `ProxyFactory` to assemble the target, proxy options, interfaces, and advisors. A `SingletonTargetSource` holds the reference to the one target instance. A *target source* is the object the proxy asks for a target when it handles a call; the singleton version always returns the same one. `DefaultAopProxyFactory` selects `JdkDynamicAopProxy` for `JdkMode` and `ObjenesisCglibAopProxy` for `ClassMode`. Spring exposes the resulting proxy as the singleton, so the `Checkout` reference captured by `CheckoutClient` is the proxy, never the raw service in this example.

The JDK path uses `java.lang.reflect.Proxy` to create an object implementing the configured interfaces. The generated methods dispatch to an `InvocationHandler`; Spring’s `JdkDynamicAopProxy` is that handler. The class path uses Spring’s repackaged `org.springframework.cglib.proxy.Enhancer` to generate a subclass with callback hooks. `ObjenesisCglibAopProxy` normally allocates the proxy without rerunning the target constructor. The already-constructed target remains separate from the subclass instance. That separation matters whenever a call fails to enter a callback.

### Runtime: Enter, Intercept, Continue

The sequence below shows `placeOrder`. On the JDK path the invocation arrives at `JdkDynamicAopProxy.invoke`. On the ordinary class-based path used here it arrives at `CglibAopProxy.DynamicAdvisedInterceptor.intercept`. These are different entry points into the same advice model.

```mermaid
sequenceDiagram
    participant Client as Client
    participant Proxy as Proxy
    participant Chain as Call chain
    participant Timer as Timer
    participant Target as Target
    Client->>Proxy: placeOrder
    Proxy->>Chain: Start matched chain
    Chain->>Timer: Run timing interceptor
    Timer->>Chain: proceed
    Chain->>Target: Invoke placeOrder
    Target-->>Chain: Return accepted result
    Chain-->>Timer: Return accepted result
    Timer-->>Chain: Log and return result
    Chain-->>Proxy: Return accepted result
    Proxy-->>Client: Return accepted result
```

1. Client calls `placeOrder` on its Checkout reference. Proxy receives the call because Client holds the wrapper exposed by Spring.
2. Proxy gets the service from its target source and starts Call chain with the interceptors selected for `placeOrder`.
3. Call chain invokes Timer, which captures the start time.
4. Timer calls `proceed` on Call chain. That gives the rest of the invocation a chance to run.
5. Call chain has no more interceptors in this example, so it invokes `placeOrder` on Target.
6. Target returns `accepted:order-42` to Call chain. Call chain returns it to the waiting Timer.
7. Timer logs elapsed time in `finally` and returns the same result to Call chain.
8. Call chain returns the result to Proxy, which returns it to Client.

For this advised call, `AdvisedSupport` supplies the list of applicable interceptors. `DefaultAdvisorChainFactory` builds that list by testing advisors against the method and target class and adapting eligible advice into interceptors. This example uses a static pointcut: the decision depends on the method, not on the arguments of each call. Spring can cache the resulting method chain instead of matching all advisors on each invocation. A pointcut that depends on argument values can still require a runtime check even after Spring has assembled its chain.

The call’s progress is not shared with other calls. In the JDK path, a `ReflectiveMethodInvocation` carries this call’s target, method, arguments, interceptor list, and current position in the list. Each `proceed()` advances that position. When no interceptor remains, the invocation dispatches to the target. The class path uses the same interceptor-chain model. In both paths the proxy, advice, and target execute on the calling thread unless some separate feature explicitly changes execution. The timer therefore measures elapsed time spent waiting within that call, including any delay in target work; it does not measure CPU time.

On a call to the JDK proxy’s `receiptNumber`, the generated interface method enters the handler before dispatching to the target’s `final` implementation. On the CGLIB proxy, there is no overriding method to enter. The inherited body runs directly with the proxy as its receiver, and Spring never starts an interceptor chain for that call. The demo deliberately makes that body depend only on the argument. A real inherited `final` method that reads instance fields can see different state from the initialized target, because the proxy and target are separate objects.

### See It Yourself

Run `CheckoutProxyDemo` in a debugger. First break at `AbstractAutoProxyCreator.wrapIfNecessary` and stop on the invocation whose `beanName` is `checkoutService`. Follow it to `DefaultAopProxyFactory.createAopProxy` in each context. Inspect the target class, configured interfaces, and `proxyTargetClass` flag. That shows the decision while the singleton is being created.

Then break at `JdkDynamicAopProxy.invoke`, `CglibAopProxy.DynamicAdvisedInterceptor.intercept`, and `ReflectiveMethodInvocation.proceed`. Filter the first two breakpoints to `placeOrder` or `receiptNumber` so that incidental calls from the debugger do not distract you. In JDK mode both checkout methods reach the handler. In class mode, `receiptNumber` reaches the target class’s method body without stopping at the class interceptor. Look at the receiver in that method to see which object is executing the inherited body.

**Key points**
- The bean post-processor wraps the initialized target during startup in this example.
- The proxy selects a method chain at invocation time, with reusable matches cached where appropriate.
- `proceed()` moves through per-call state; it is not a thread handoff.
- No proxy entry point means no interceptor chain, even if the pointcut matches.

## Diagnose Production Failures

A change in proxy strategy can reveal a dependency that the caller never should have had. It can also solve one failure and expose another: class proxying makes concrete injection possible, but an important `final` method still bypasses advice. Inspect both the exposed type and the method that needs the policy.

```mermaid
flowchart TD
    Check["Inspect the Spring bean"] --> Cast["JDK proxy and concrete dependency"]
    Check --> Final["Class proxy and final method"]
    Check --> Busy["Advice runs but latency rises"]
    Cast --> Interface["Inject Checkout"]
    Final --> Override["Make the method overridable"]
    Busy --> Measure["Measure target and advice separately"]
```

1. Inspect the Spring bean that the real caller uses, rather than a service instance constructed in a test.
2. If it is a JDK proxy and the caller requires `CheckoutService`, the caller’s dependency is too narrow for that exposed object. Inject Checkout if that supplies the needed operation.
3. If it is a class proxy and the required method is `final`, no subclass override can catch the call. Make the method overridable if you intend to keep class proxying, or put the policy on a suitable interface boundary and use a JDK proxy.
4. If advice runs but latency rises, measure the target and advice separately. A timer that includes both cannot tell you on its own where callers are waiting.

### Wrong Type, Right Operation

The following file puts two lookups side by side. With `JdkMode`, the first throws `ClassCastException`; assigning the bean to a concrete constructor parameter is the same type mistake at wiring time. The second uses the contract the proxy actually provides.

```java
package com.example.checkout;

import org.springframework.context.ApplicationContext;

public final class CheckoutLookups {

    private CheckoutLookups() {
    }

    public static CheckoutService concreteCast(ApplicationContext context) {
        return (CheckoutService) context.getBean("checkoutService"); // Wrong for a JDK proxy.
    }

    public static Checkout contractLookup(ApplicationContext context) {
        return context.getBean(Checkout.class); // Works with either strategy.
    }
}
```

Use the lookup to diagnose the example, not as a replacement for constructor injection. In a real caller, keep the constructor parameter typed as `Checkout`, as `CheckoutClient` does. If production requires a class-only operation, either decide that operation belongs on the interface or preserve class proxying deliberately and verify the method itself can be intercepted.

### Right Type, Wrong Method

The original `CheckoutService.receiptNumber` is the wrong declaration if you require class-based advice on that operation. This replacement leaves both operations overridable. To verify it with the existing demo, return `new ProxyableCheckoutService()` from the `checkoutService` factory and change the advisor’s class filter to `ProxyableCheckoutService.class::isAssignableFrom`. Then change the concrete `instanceof` check to the replacement type. Without the class-filter change, this advisor would not apply to the replacement at all.

```java
package com.example.checkout;

public class ProxyableCheckoutService implements Checkout {

    @Override
    public String placeOrder(String orderId) {
        return "accepted:" + orderId;
    }

    @Override
    public String receiptNumber(String orderId) { // A class proxy can override this.
        return "receipt:" + orderId;
    }
}
```

A `final` class is a different failure: if an advisor applies and Spring must create a class proxy, subclass generation fails during startup. A `final` method is not a startup error; it is not advised by the class proxy, though Spring can emit a diagnostic log. Private methods are not an alternative: callers cannot reach them through `Checkout`, and a subclass cannot override them.

For a Boot application using AOP auto-configuration, this `application.yml` requests interface-based proxying where possible. It does not control the plain Framework contexts in this lesson, and it does not guarantee that every bean has a suitable interface. Treat it as an application-wide choice, not a quick fix for a single final method. Explicit configuration elsewhere can still require class-based proxying.

```yaml
spring:
  aop:
    proxy-target-class: false
```

### When the Advice Itself Costs Too Much

The timer writes a line for every advised call. That makes the difference easy to see locally. Under load, synchronous formatting and writing from application threads can serialize callers on a shared output stream or make them wait on a slow output destination. The elapsed value is captured *before* printing, so it can look stable while end-to-end latency gets worse. Prefer aggregated measurements for busy endpoints and limit per-call logging. Do not replace one proxy strategy with the other to fix an output bottleneck.

Treat singleton advice as shared code. The demo stores `startedAt` in a local variable, giving each invocation its own start time. Putting the value in a field on a singleton interceptor would allow overlapping calls to overwrite one another’s measurements. If the advice needs shared counters or buffers, choose thread-safe implementations and bound the per-call work.

**Key points**
- Diagnose the injected object and the called method, not just the target class.
- A required class proxy fails on a `final` class; a `final` method can run without advice.
- Test that the policy ran, not merely that the business result was correct.
- Measure advice overhead under representative concurrency before blaming proxy dispatch.

## What Spring AOP Proxies Are NOT

```mermaid
flowchart LR
    Caller["Caller"] --> Proxy["Proxy boundary"]
    Proxy --> Target["Target method"]
    Caller --> Raw["Direct target reference"]
    Raw --> Target
    Target --> Helper["Target helper via this"]
```

1. Caller can reach the target through Proxy boundary, which gives Spring an opportunity to run advice.
2. Proxy boundary forwards the invocation to Target method after entering the configured advice chain.
3. Caller can also hold a Direct target reference, such as an instance it created itself. That route skips Proxy boundary.
4. Direct target reference reaches the same target code without Spring intercepting the call.
5. When Target method calls Target helper via `this`, the receiver is the target, so the helper call does not re-enter Proxy boundary.

### Not a Rewrite of the Target Class

The JDK generates an interface implementation. CGLIB generates a subclass. Neither replaces the method body in the original `CheckoutService` class. In the demo, `new CheckoutService().placeOrder("order-42")` produces `accepted:order-42` without a timing line. No managed proxy participates in that expression. Weaving, which can modify where advice is inserted into compiled code, is a different mechanism from Spring’s proxy-based AOP.

### Not a Fix for Calls on `this`

If `placeOrder` calls `this.receiptNumber(orderId)`, the target makes the second call itself. Changing the wrapper from JDK to CGLIB does not make that second call cross the wrapper. Keep internal helpers internal when no independent policy is needed. When a second operation must be advised independently, give it a separate bean boundary and call that bean through its injected reference. Reserve that split for an operation that benefits from its own contract, not every helper.

### Not a Guaranteed Thread Boundary

The timing advice runs inline. If it waits for a log write, the caller waits too. An application can configure an interceptor that deliberately hands work to an executor, but changing from JDK to CGLIB does not change which thread runs checkout. Likewise, concurrent calls can enter the same target and advice objects; choosing a proxy does not make either object thread-safe.

**Key points**
- Generated proxy code does not rewrite the target’s method bodies.
- Calls that do not pass through the proxy do not enter its advice.
- Proxy strategy says nothing about scheduling or thread safety.

## Putting It All Together

Start with the operation that must be advised. In this example, `CheckoutClient` needs `placeOrder`, so a `Checkout` constructor parameter expresses the whole dependency. Either strategy works for that method. If receipt generation also needs timing and the implementation must remain `final`, choose a JDK proxy and invoke it through `Checkout`. If concrete callers are a real requirement, keep the method overridable and verify interception with a class proxy.

```mermaid
flowchart TD
    Operation["Name the advised operation"] --> Contract["Can callers use an interface?"]
    Contract -->|Yes| Inject["Inject the interface"]
    Contract -->|No| Concrete["Check class and method can be overridden"]
    Inject --> Verify["Call the exposed bean"]
    Concrete --> Verify
    Verify --> Assert["Assert result and advice effect"]
```

1. Name the advised operation so the design starts with a policy you can verify, not just a preference for a proxy type.
2. Ask whether callers can use an interface that actually declares that operation.
3. If yes, inject the interface. Select JDK proxying when you need to intercept a `final` implementation through that interface.
4. If no, check that the target class permits subclassing and that the operation permits overriding before relying on a class proxy.
5. In either case, call the exposed bean from the Spring context, through the same contract the production caller holds.
6. Assert both the result and the advice effect, such as a recording interceptor receiving `receiptNumber`. A correct receipt alone cannot distinguish an advised call from a bypass.

When testing a policy, prefer an observable, deterministic effect to an elapsed-time threshold. For timing advice, a test can record the intercepted method name instead of printing a duration. Use `AopUtils` when the proxy strategy itself is part of what you need to check. Otherwise, test the behavior without making a generated class name or a particular proxy implementation part of the test contract.

**Key points**
- Work outward from the operation and its caller, not inward from a proxy setting.
- Prefer interface injection when it expresses the caller’s complete dependency.
- Verify the policy by invoking the bean Spring actually exposes.
