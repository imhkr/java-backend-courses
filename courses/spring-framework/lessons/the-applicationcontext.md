# The ApplicationContext

At 8:45 a.m., a fulfillment team runs a Java command to find out which orders are ready to ship. The command used to build its own clock, cutoff rule, and report generator. Then a second command copied that setup. One used 16:00 UTC as the cutoff and the other used 17:00 UTC. Neither command looked broken until they disagreed on a real order.

The fix is not to make one command call the other. It is to put the assembly in one place. The cutoff rule should still explain whether an order is on time, and the report generator should still explain what to print. Neither should decide which clock or cutoff to use.

Spring calls an object it manages a *bean*. You describe the beans and their dependencies, meaning the other objects they need to do their work. Spring builds the objects from those descriptions. The report generator receives a ready-to-use cutoff rule rather than constructing one or looking it up each time.

Now both entry points can use the same assembly. If someone removes the clock from that assembly, the command fails at startup rather than halfway through a shift. When the command finishes, it closes the object that owns the assembly so Spring can run cleanup callbacks for the objects it manages.

**An `ApplicationContext` is Spring’s application container: it reads bean definitions, assembles and manages the objects they describe, and provides shared services for configuration values, resources, and events.**

## What the Context Owns

Start with the question you ask when opening a Spring project: “Who builds this object?” If you see `new` in a business method, that method builds it. If you see `new` in a factory method annotated with `@Bean`, the factory method still constructs the object, but Spring decides when to call the method, supplies its arguments, and manages the result. If a class is discovered through component scanning, which means finding classes marked for registration, Spring can call its constructor directly.

A *bean definition* is the description Spring registers before it builds the object. It can say “create this class” or “call this factory method.” It also holds settings such as *scope*, the rule governing how instances are shared. The default scope is *singleton*: one instance per bean definition in its owning container. It does not mean one instance of the Java class for the entire process.

```mermaid
flowchart LR
    Config["Shipping configuration"] --> Definitions["Bean definitions"]
    Definitions --> Factory["Bean factory"]
    Factory --> Objects["Managed objects"]
    Objects --> Entry["Command entry point"]
```

1. `Shipping configuration` tells Spring which objects to build and what each factory method needs.
2. `Bean definitions` record those instructions under names, without requiring the application objects to exist yet.
3. `Bean factory` uses the instructions to resolve dependencies, create objects, and retain the shared instances.
4. `Managed objects` are the resulting clock, cutoff rule, and report generator, connected through ordinary Java references.
5. `Command entry point` obtains the report generator once and calls it. The generator does not return to the container to find its rule.

The *bean factory* is the part that performs the object-creation work. The `BeanFactory` interface exposes basic access to beans. `ApplicationContext` extends that contract rather than replacing it. It also exposes an `Environment` for property values and active configuration profiles, a way to obtain a `Resource` handle for something like a classpath file, and a way to publish application events, which are notifications to interested listeners. Those services are available whether the application has an HTTP server or not.

You normally need to see the context at the *composition root*: the startup code where the application selects and connects its pieces. Inside a bean, prefer constructor parameters for required collaborators. That gives you two ways to answer “What does this class need?”: read its constructor or ask the compiler to check a call to it. Neither requires starting Spring.

Not everything should be a bean. A cutoff rule can be shared because it applies the same policy to every request. A report string or an order being processed belongs to a particular invocation. Putting request data in a shared bean confuses two lifetimes and can let one caller see another caller’s data.

**Key points**
- A bean definition tells Spring how to obtain a bean; it is not a bean instance.
- `ApplicationContext` is the application-facing container; its bean factory handles object creation and lookup.
- A default singleton is shared per bean definition in its owning container, not per Java class or process.

## Build a Context Without a Server

Use `AnnotationConfigApplicationContext` when you want a standalone context configured with Java annotations. It lives in `org.springframework:spring-context` and needs neither Spring Boot nor a servlet container. This example supplies a fixed `Clock` to make the output repeatable. In a live report, replace that clock with `Clock.systemUTC()` at the composition root. Neither the rule nor the report generator needs to change.

The first class owns the shipping decision. It derives a UTC time from the clock’s instant, so the cutoff still means UTC even if the caller supplies a clock whose zone is different. The rule uses a strict comparison: at exactly 16:00 UTC, shipping is closed.

`CutoffPolicy.java`:

```java
package com.example.shipping;

import java.time.Clock;
import java.time.LocalTime;
import java.time.ZoneOffset;

public final class CutoffPolicy {
    private final Clock clock;
    private final LocalTime cutoffUtc;

    public CutoffPolicy(Clock clock, LocalTime cutoffUtc) {
        this.clock = clock;
        this.cutoffUtc = cutoffUtc;
    }

    public boolean acceptsNow() {
        return clock.instant()
                .atOffset(ZoneOffset.UTC)
                .toLocalTime()
                .isBefore(cutoffUtc);
    }
}
```

The report generator translates that decision into a message. Its constructor makes the dependency explicit; neither business class imports a Spring type.

`ShippingReport.java`:

```java
package com.example.shipping;

public final class ShippingReport {
    private final CutoffPolicy cutoffPolicy;

    public ShippingReport(CutoffPolicy cutoffPolicy) {
        this.cutoffPolicy = cutoffPolicy;
    }

    public String message() {
        return cutoffPolicy.acceptsNow()
                ? "Shipping window is open"
                : "Shipping window is closed";
    }
}
```

The assembly lives in a `@Configuration` class, which supplies instructions for the container. `@Bean` marks a method whose return value Spring manages. Its parameters are dependencies Spring resolves, not arguments the command line supplies. Here `proxyBeanMethods = false` tells Spring it does not need to intercept calls between these factory methods. The methods do not call each other: dependency relationships are expressed through parameters.

`ShippingConfiguration.java`:

```java
package com.example.shipping;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalTime;
import java.time.ZoneOffset;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class ShippingConfiguration {
    @Bean
    Clock shippingClock() {
        return Clock.fixed(
                Instant.parse("2026-12-01T15:55:00Z"),
                ZoneOffset.UTC);
    }

    @Bean
    CutoffPolicy cutoffPolicy(Clock shippingClock) {
        return new CutoffPolicy(shippingClock, LocalTime.of(16, 0));
    }

    @Bean
    ShippingReport shippingReport(CutoffPolicy cutoffPolicy) {
        return new ShippingReport(cutoffPolicy);
    }
}
```

The command owns the context. The constructor used here both registers the supplied configuration class and *refreshes* the context: it prepares the container, processes the definitions, and initializes the beans that are meant to be ready at startup. `AnnotationConfigApplicationContext` implements the close contract through `ConfigurableApplicationContext`, so try-with-resources closes it on both normal and exceptional exit from the block.

`ShippingApplication.java`:

```java
package com.example.shipping;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class ShippingApplication {
    public static void main(String[] args) {
        try (var context =
                new AnnotationConfigApplicationContext(ShippingConfiguration.class)) {
            ShippingReport report = context.getBean(ShippingReport.class);
            System.out.println(report.message());
        }
    }
}
```

```mermaid
flowchart TD
    Main["ShippingApplication"] --> Context["AnnotationConfigApplicationContext"]
    Context --> Config["ShippingConfiguration"]
    Config --> Clock["Clock"]
    Clock --> Policy["CutoffPolicy"]
    Policy --> Report["ShippingReport"]
    Report --> Output["Shipping window is open"]
```

1. `ShippingApplication` opens an `AnnotationConfigApplicationContext` so the command has one owner for startup and cleanup.
2. `AnnotationConfigApplicationContext` registers and processes `ShippingConfiguration`, turning its factory methods into bean definitions.
3. `ShippingConfiguration` supplies `Clock`, a fixed clock at 15:55 UTC.
4. `Clock` goes into `CutoffPolicy`, which compares the current UTC time with the 16:00 cutoff.
5. `CutoffPolicy` goes into `ShippingReport`, which can now make that decision without knowing how the rule was configured.
6. `ShippingReport` returns `Shipping window is open`. `ShippingApplication` prints the message and closes the context.

For a minimal Maven project, put the four sources under `src/main/java/com/example/shipping/` and use this `pom.xml`. The runtime and compiler release should both be Java 25.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>shipping-context</artifactId>
    <version>1.0.0</version>
    <properties>
        <maven.compiler.release>25</maven.compiler.release>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework</groupId>
            <artifactId>spring-context</artifactId>
            <version>7.1.0</version>
        </dependency>
    </dependencies>
</project>
```

```bash
mvn compile dependency:copy-dependencies
java -cp 'target/classes:target/dependency/*' com.example.shipping.ShippingApplication
```

This example has no external configuration to load. Moving the cutoff into `application.yml` would be a separate choice. Spring Boot loads that file as part of its configuration setup; creating an `AnnotationConfigApplicationContext` directly does not give you Boot’s file-loading behavior.

**Key points**
- `AnnotationConfigApplicationContext` starts an annotation-driven Spring application without an HTTP server.
- `@Bean` parameters tell Spring which dependencies to supply to factory methods.
- Get the top-level bean at the entry point, then call ordinary Java methods.
- Close a standalone context when its owning command finishes.

## Under the Hood

There are two different operations in `new AnnotationConfigApplicationContext(ShippingConfiguration.class)`: registering descriptions and refreshing the container. The constructor happens to perform both. The no-argument constructor lets you call `register(...)` and `refresh()` separately, which is useful for observing the boundary.

A *post-processor* is a Spring extension that runs at a defined point while the container is being prepared or while a bean is being created. Factory post-processors can work on bean definitions before ordinary application beans are built. Bean post-processors work on individual instances as the factory initializes them. The distinction matters here because Spring must discover the factory methods before it can use them.

```mermaid
sequenceDiagram
    participant App as App
    participant Ctx as Context
    participant Proc as Config processor
    participant Fac as Bean factory
    participant Cfg as Shipping config
    App->>Ctx: Construct with config class
    Ctx->>Fac: Register config definition
    Ctx->>Fac: Obtain existing factory
    Ctx->>Proc: Process registered config
    Proc->>Fac: Register bean definitions
    Ctx->>Fac: Initialize singletons
    Fac->>Cfg: Call shippingClock
    Cfg-->>Fac: Return clock
    Fac->>Cfg: Call cutoffPolicy with clock
    Cfg-->>Fac: Return policy
    Fac->>Cfg: Call shippingReport with policy
    Cfg-->>Fac: Return report
    Ctx-->>App: Return ready context
    App->>Ctx: Get ShippingReport
    Ctx->>Fac: Resolve bean by type
    Fac-->>Ctx: Return cached singleton
    Ctx-->>App: Return report
```

1. `App` constructs `Context` with the configuration class. Constructing the context also constructs its `Bean factory`, before any shipping beans are created.
2. `Context` registers a definition in `Bean factory` for `Shipping config`. At this point the individual factory methods have not produced their objects.
3. `Context` obtains the existing `Bean factory` during refresh. It does not create a second factory.
4. `Context` invokes `Config processor`, which finds the configuration class and reads its `@Bean` methods.
5. `Config processor`, through its definition reader, registers the clock, policy, and report definitions in `Bean factory`.
6. `Context` directs `Bean factory` to initialize the ordinary non-lazy singletons. A *lazy* bean, by contrast, can defer creation until needed.
7. `Bean factory` calls `shippingClock` on `Shipping config`, which returns the fixed clock. Spring retains the completed bean.
8. `Bean factory` calls `cutoffPolicy` on `Shipping config` with the clock. `Shipping config` returns the policy, and Spring retains it too.
9. `Bean factory` calls `shippingReport` on `Shipping config` with the policy. `Shipping config` returns the report for Spring to retain. The clock-to-policy-to-report chain expresses dependency order, not a rule to rely on source order.
10. `Context` finishes refresh and returns to `App`. Spring has already completed the creation work for the report.
11. `App` asks `Context` for `ShippingReport`. `Context` delegates type resolution to `Bean factory`, which finds the matching bean name and returns the retained singleton. `Context` returns that report to `App`.

Here is where those steps live in the framework, and why each boundary exists.

**1. A factory exists before refresh.** `AnnotationConfigApplicationContext` extends `GenericApplicationContext`. The latter creates a `DefaultListableBeanFactory` in its constructor. The annotation-driven context uses an `AnnotatedBeanDefinitionReader` to register the supplied configuration class. `DefaultListableBeanFactory` holds bean definitions by name. Those entries are instructions: the shipping configuration entry is not yet an instance of `ShippingConfiguration`.

**2. Refresh expands the definitions.** `AbstractApplicationContext.refresh()` calls `obtainFreshBeanFactory()`. The name is easy to misread: for `GenericApplicationContext`, this step returns the factory already created in the constructor. Refresh then invokes the registered factory post-processors. `ConfigurationClassPostProcessor` processes configuration classes, and `ConfigurationClassBeanDefinitionReader` registers definitions for their `@Bean` methods. If the configuration also requests component scanning, `ClassPathBeanDefinitionScanner` registers the discovered components itself; the configuration-class reader is not the component scanner.

**3. The factory creates and initializes objects.** Spring registers bean post-processors before the ordinary singleton initialization step. `finishBeanFactoryInitialization(...)` calls `preInstantiateSingletons()` on the factory. When a bean needs to be created, `AbstractAutowireCapableBeanFactory.createBean(...)` and `doCreateBean(...)` drive that work. For the report definition, the factory resolves the `CutoffPolicy` argument before invoking the factory method. If the rule has not been created yet, the factory creates it first. Once an object exists, Spring handles any additional dependency injection and initialization that apply. For example, `CommonAnnotationBeanPostProcessor` invokes `@PostConstruct` after injection and before `InitializingBean.afterPropertiesSet()`. Spring then retains the completed singleton by bean name, separately from its definition.

**4. Startup work becomes a runtime reference.** In this example the thread entering `main` also runs refresh and constructs the three application beans; the code requests no background initialization. `getBean(ShippingReport.class)` is a factory lookup, but `report.message()` is not. The `ShippingReport` holds a Java reference to `CutoffPolicy`, which holds a Java reference to `Clock`. With this plain configuration there is no lookup or interception on each method call. If an application later calls the same singleton from several request threads, Spring does not serialize those calls. Safe concurrent use is the bean author’s job.

The same distinction explains a detail you may encounter in a Boot servlet application. Boot creates embedded Tomcat during `onRefresh()` but removes its connectors there. A connector is the part that accepts a network connection. Creating Tomcat is not the same as opening the HTTP port. The port opens when `WebServerStartStopLifecycle` starts during `finishRefresh()`, after ordinary eager singletons have been built. Code that defers initialization or starts work asynchronously can still leave work unfinished after the port opens.

### See It Yourself

Run `ShippingApplication` in a debugger. Break first in `ConfigurationClassBeanDefinitionReader.loadBeanDefinitionsForBeanMethod`, then in `ShippingConfiguration.shippingReport`, and finally on `report.message()` in `ShippingApplication.main`. At the first breakpoint the framework is registering a factory method; at the second it is invoking the method with a real policy object; at the third the constructor call in `main` has already returned.

To see the lifetime directly, break in `ShippingConfiguration.shippingReport` and evaluate `context.getBean(ShippingReport.class) == context.getBean(ShippingReport.class)` once the program has passed context construction. The expression is `true`, and neither lookup should call the factory method again. Restart the command and the method runs for the new context.

**Key points**
- In this context, the factory exists before `refresh()`; refresh prepares and uses it.
- Configuration processing registers bean definitions before ordinary eager singletons are created.
- Dependency resolution happens while assembling beans; direct Java calls do not resolve those dependencies again.
- An embedded server object can exist before the HTTP port starts accepting connections.

## Startup and Production Failures

A context buys you a common place to assemble an application and catch mistakes. It costs startup time and memory. The cost is small for three shipping beans, but an eager bean can make startup wait on a database connection, a remote credential provider, or a network call. During a rollout, a fleet of instances doing the same expensive initialization can load a dependency precisely when the fleet has less capacity to serve traffic.

```mermaid
flowchart TD
    Start["Refresh context"] --> Graph{"Can Spring build the beans?"}
    Graph -->|No| Failed["Startup fails"]
    Graph -->|Yes| Ready["Context refresh completes"]
    Ready --> Call["Shipping report call"]
    Call --> External{"Does this call need an external system?"}
    External -->|No| Local["Return local result"]
    External -->|Yes| Check["Handle timeout or failure"]
```

1. `Refresh context` starts the process of assembling the beans that must exist at startup.
2. `Can Spring build the beans?` asks whether the required definitions resolve and initialization succeeds.
3. On `No`, `Startup fails`. A missing required clock is a wiring error; examine the exception’s cause chain to find which dependency Spring could not supply.
4. On `Yes`, `Context refresh completes`. The eager beans initialized successfully, which does not establish that all future work will succeed.
5. `Shipping report call` represents a caller invoking an assembled bean at runtime.
6. `Does this call need an external system?` separates local computation from I/O. This lesson’s report computes from a clock and a cutoff, so it has no external dependency at runtime.
7. On `No`, `Return local result` shows that the policy can answer directly.
8. On `Yes`, `Handle timeout or failure` means the application must bound the wait and handle a dependency that is slow or unavailable. The fact that its client bean exists does not establish that the external system is reachable.

One costly mistake is to build a context inside an operation that should only call a bean. The code compiles and the answer is correct in this example, which makes the mistake easy to miss in review. Under load, every invocation processes the configuration and allocates new singleton instances. In a larger application each new context could also build a new connection pool or start background services. Closing the context prevents some leaks; it does not make building it cheap.

`RebuildingShippingJob.java`:

```java
package com.example.shipping;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class RebuildingShippingJob {
    public String runOnce() {
        // Wrong lifetime: every call rebuilds and closes the container.
        try (var context =
                new AnnotationConfigApplicationContext(ShippingConfiguration.class)) {
            return context.getBean(ShippingReport.class).message();
        }
    }
}
```

Use the application’s existing assembly instead. Here `ShippingJob` can be constructed at the entry point with the already resolved report. If you want Spring to manage the job too, add a `@Bean` factory method that takes a `ShippingReport` parameter. In either case the job declares what it uses, not where to look for it.

`ShippingJob.java`:

```java
package com.example.shipping;

public final class ShippingJob {
    private final ShippingReport report;

    public ShippingJob(ShippingReport report) {
        this.report = report;
    }

    public String runOnce() {
        return report.message(); // Reuse the assembled report.
    }
}
```

Another mistake is to hide a startup problem by deferring every bean. For instance, if a sender client is intentionally configured as lazy and nothing eager depends on it, its construction cost and configuration errors can surface on the first shipment. That trades a startup delay for a first-request delay and moves failure detection into live traffic. Defer work when it is genuinely optional or expensive and rarely needed, not simply to improve a startup number.

Decide separately what should stop startup and what should fail an individual operation. A cutoff of `26:00` is invalid input; reject it before processing orders. An optional delivery service that takes 15 seconds to respond is a runtime dependency problem; configure a bounded timeout and surface the failure where the call is made. If startup must check an essential dependency, bound that check too. An unbounded startup wait makes a slow dependency look like a stuck deployment.

Finally, a shared bean should not store a field such as `currentOrderId` for an individual call. With two callers, the second can overwrite it while the first is still working. Use a method argument or a local variable for that data. The context’s singleton registry makes it possible to share one object; it does not make arbitrary state on that object safe to share.

**Key points**
- Create a context for an application lifetime, not for each request or job invocation.
- Fail at startup on invalid required wiring; handle slow or unavailable external systems explicitly.
- Lazy initialization moves cost and potential failure to a later caller.
- Shared bean instances need thread-safe design when several threads use them.

## What an ApplicationContext Is NOT

```mermaid
flowchart TD
    Context["ApplicationContext"] -->|Provides| Assembly["Object assembly"]
    Assembly -->|Not| Lookup["Lookup in every business method"]
    Context -->|Can run without| Server["HTTP server"]
    Context -->|Can read legacy| Xml["XML bean definitions"]
```

1. `ApplicationContext` provides `Object assembly`: it creates and connects managed objects using definitions.
2. `Object assembly` does not require `Lookup in every business method`. After assembly, business code should call the collaborators it received.
3. `ApplicationContext` can run without an `HTTP server`, as the shipping command does.
4. `ApplicationContext` can read `XML bean definitions` when you use a context implementation that supports that input. XML is a way to describe beans, not a different dependency injection model.

### Not a Lookup API for Every Class

`getBean(...)` is useful when the entry point needs to obtain an assembled application object. Passing the context into `ShippingReport` so it can look up `CutoffPolicy` is a different design. That pattern is called a *service locator*: the class asks a registry for its dependencies instead of declaring them. A constructor that takes `ApplicationContext` tells you the report can look up anything, but it does not tell you that the report needs a cutoff rule.

The constructor in `ShippingReport` is the alternative. You can construct the rule with a fixed clock and construct the report with that rule in a plain unit test. The context is worth testing when the question is whether the configuration actually assembles the intended objects, not every time you want to check the cutoff comparison.

### Not an HTTP Server or Spring Boot

Spring Boot selects and starts a suitable context, loads application configuration, and can configure infrastructure based on the dependencies and settings it finds. The application context is still a Spring Framework abstraction. An annotation-configured command, a background worker, and a Boot web application can all have a context. Only the web application in that list needs an HTTP server.

The reverse distinction matters too: an HTTP port answering a request does not mean every feature has been exercised. A context can be ready with intentionally deferred beans, and a running application can lose its connection to an external system. Treat startup success and runtime health as different claims.

### Not a Requirement to Rewrite Legacy XML

In an older codebase, you may find a classpath XML file with `<bean>` elements rather than a Java configuration class. Each element can name a class and specify the arguments Spring passes to its constructor. To read the file, `ClassPathXmlApplicationContext` locates the resource and loads its bean definitions. The underlying ideas are the same: register descriptions, resolve dependencies, and manage created objects.

For example, this `shipping-beans.xml` is an alternative assembly for the same two business classes. It uses the real system clock, so its report is time-dependent, unlike the fixed-clock Java configuration. Place the file at the root of the runtime classpath, for example at `src/main/resources/shipping-beans.xml` in the Maven project.

```xml
<beans xmlns="http://www.springframework.org/schema/beans"
       xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
       xsi:schemaLocation="
           http://www.springframework.org/schema/beans
           https://www.springframework.org/schema/beans/spring-beans.xsd">
    <bean id="shippingClock" class="java.time.Clock"
          factory-method="systemUTC"/>

    <bean id="shippingCutoff" class="java.time.LocalTime"
          factory-method="of">
        <constructor-arg index="0" type="int" value="16"/>
        <constructor-arg index="1" type="int" value="0"/>
    </bean>

    <bean id="cutoffPolicy" class="com.example.shipping.CutoffPolicy">
        <constructor-arg index="0" ref="shippingClock"/>
        <constructor-arg index="1" ref="shippingCutoff"/>
    </bean>

    <bean id="shippingReport" class="com.example.shipping.ShippingReport">
        <constructor-arg ref="cutoffPolicy"/>
    </bean>
</beans>
```

`LegacyShippingApplication.java`:

```java
package com.example.shipping;

import org.springframework.context.support.ClassPathXmlApplicationContext;

public final class LegacyShippingApplication {
    public static void main(String[] args) {
        try (var context = new ClassPathXmlApplicationContext("shipping-beans.xml")) {
            System.out.println(context.getBean(ShippingReport.class).message());
        }
    }
}
```

In the XML, `ref` names another bean; `value` supplies a literal. For the static `LocalTime.of` factory method, `constructor-arg` entries supply factory method arguments. Java configuration makes these calls visible to the Java compiler. XML class names, references, and arguments instead get resolved when Spring loads and uses the definitions. Read legacy XML with that distinction in mind. If it works and is well covered, changing configuration syntax alone may not justify the migration risk.

**Key points**
- Use the context to assemble business objects, not to hide what those objects depend on.
- Spring Framework can run a context with or without Boot and with or without an HTTP server.
- Legacy XML describes beans for the same container model as annotation-driven configuration.

## Putting It All Together

When you open a Spring application, find the code that owns startup. In the shipping command that is `ShippingApplication.main(...)`. Follow it to the configuration, identify the top-level object it asks for, then read the constructor dependencies down to the simple values and infrastructure objects. This gives you a concrete path through the application without guessing from annotations.

```mermaid
flowchart LR
    Define["Define shipping beans"] --> Refresh["Refresh once"]
    Refresh --> Lookup["Get the report"]
    Lookup --> Work["Run the command"]
    Work --> Close["Close the context"]
```

1. `Define shipping beans` means declare a clock, a policy, and a report in `ShippingConfiguration` and express the relationships through parameters.
2. `Refresh once` means let Spring process those definitions and assemble the ordinary eager beans for this application instance.
3. `Get the report` means resolve `ShippingReport` from the context at the entry point after refresh returns.
4. `Run the command` means call `message()` on the report. The working objects use references they already hold.
5. `Close the context` means end the lifetime owned by the command. Spring runs the destruction callbacks it manages for its singleton beans; a callback is a method called at a defined lifecycle point to release resources.

If you want to see the difference between registration and startup without a debugger, use the no-argument constructor. This is the same assembly as before, just with the operations separated. Put a breakpoint after `register(...)`: the configuration class is known to the factory, but its factory methods have not yet built the shipping objects.

`StagedShippingApplication.java`:

```java
package com.example.shipping;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class StagedShippingApplication {
    public static void main(String[] args) {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.register(ShippingConfiguration.class);
            context.refresh(); // Process definitions and build eager singletons.
            ShippingReport report = context.getBean(ShippingReport.class);
            System.out.println(report.message());
        }
    }
}
```

The separation also helps you diagnose failures. If refresh fails after you remove `shippingClock`, follow the missing dependency named in the exception. If refresh succeeds but a report is wrong at exactly 16:00 UTC, test `CutoffPolicy` with a clock fixed at that instant and inspect the comparison. Those are different problems: Spring is responsible for supplying the clock you configured; your policy is responsible for what that time means.

Use ordinary Java construction when a small program has no need for a managed lifecycle or shared application services. When you do use a context, let it earn its place at the application boundary. Assemble once, keep dependencies visible, and make the code that opens the context responsible for closing it.

**Key points**
- Trace a Spring application from its startup code to its bean definitions and then through constructor dependencies.
- Registration records what to build; refresh prepares the container and builds the eager beans.
- Diagnose assembly failures at the context boundary and business-rule failures in the class that makes the decision.
