# The SpringApplication Startup Sequence

You deploy a small pricing API. The Java process appears immediately, but for several seconds a request to `localhost:8080` gets a connection refusal. Then the port opens. A moment later, the application reports that it is ready. Which of those moments should your deployment wait for?

Locally, the difference barely mattered. The service started quickly, and you sent your first request after the logs settled. In production, a new startup task loads a currency list. You need to know whether that task runs before the port opens, after it opens, or on the thread handling the first request.

The answer starts with the line in `main` that calls `SpringApplication.run`. That call reads settings, builds the objects that make up your application, starts the HTTP server, and runs startup tasks in a specific order. A failure in each phase looks different from the outside.

Once you know that order, you can put work at the right boundary. You can reject invalid configuration before accepting traffic, keep an optional cache warm-up from holding up a rollout, and tell the difference between a port that is open and an instance that should receive requests.

**The Spring Boot startup sequence is the ordered work that `SpringApplication.run` performs to prepare configuration, build the application, start it, and signal that it is ready.**

## Which Startup Milestone Matters?

The operating system starts a Java process. The Java Virtual Machine, or JVM, loads the application and calls `main`. At that point, your code can execute, but Spring has not yet created your controller or opened an HTTP port. Those are later milestones, not consequences of having a process ID.

Spring calls an object it creates and manages a *bean*. An *application context* is the Spring container that holds bean definitions, creates and connects beans, and manages their lifecycle. To *refresh* a new context is to take it from prepared configuration and definitions to a running container. In a servlet web application, which handles HTTP through the Jakarta Servlet API, that refresh also starts the embedded web server. *Embedded* means the server runs inside the same Java process rather than in a separately managed installation.

*Readiness* answers a different question: should this instance receive application traffic? Boot represents its answer with an application availability state. Your deployment still needs something that observes that state and acts on it. An open port proves that the server can accept a connection; it does not prove that the deployment should send a customer request.

```mermaid
flowchart TD
    Process["Java process"] --> Config["Settings prepared"]
    Config --> Context["Context refresh begins"]
    Context --> Port["HTTP port listening"]
    Port -->|Refresh returns, then runners execute| Tasks["Startup tasks complete"]
    Tasks --> Ready["Boot signals readiness"]
```

1. **Java process** runs `main`, which calls `SpringApplication.run`. A live process at this point is not evidence that HTTP is available.
2. **Settings prepared** means Boot has assembled the configuration it will use to build the application, including values from `application.yml` and command-line arguments.
3. **Context refresh begins** marks the start of building and starting the container. The port opens near the end of refresh, before it returns.
4. **HTTP port listening** means the embedded server has started accepting connections. When refresh returns, Boot can move on to application startup tasks.
5. **Startup tasks complete** means Boot has called the registered startup tasks and they have returned successfully. Nothing in this phase closes the port to ordinary requests.
6. **Boot signals readiness** means Boot publishes that the application is ready and changes its availability state to accept traffic. Routing changes only if your deployment observes readiness.

The distinction is practical even if the gaps are only milliseconds. A probe that checks whether a socket opens answers the fourth question in the diagram. A readiness check needs to answer the sixth. A process supervisor that only sees whether Java is running answers the first.

**Key points**
- A running process, a listening port, and a ready instance are different milestones.
- Context refresh creates and starts the Spring container.
- Boot starts the web server before it calls application startup tasks.

## Build a Startup You Can Observe

Use a Java 25 Spring Boot project with `org.springframework.boot:spring-boot-starter-webmvc` and Boot `4.2.0`. A *starter* is a dependency that brings in a coordinated set of libraries. This one provides Spring MVC, the servlet-based web framework, and uses embedded Tomcat by default. Put each public type below in its own source file under `src/main/java/com/example/startup`.

The main class is the application's *primary source*: the starting point Boot registers with the context. `@SpringBootApplication` makes it a configuration class, scans its package and subpackages for components, and enables auto-configuration. A *component* is a class marked for Spring to discover; *auto-configuration* supplies bean definitions when the relevant libraries and settings are present.

```java
package com.example.startup;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class PricingApplication {

    public static void main(String[] args) {
        SpringApplication.run(PricingApplication.class, args);
    }
}
```

A *bean definition* is a recipe, not the object itself. Here, scanning records definitions for the controller, the currency catalog, and the startup task. Spring later builds the controller and the task with the same catalog. That is *constructor injection*: the objects declare what they need as constructor arguments, and Spring supplies those arguments.

```mermaid
flowchart LR
    App["PricingApplication"] --> Scan["Component scan"]
    Scan --> Api["CurrencyController"]
    Scan --> Check["CurrencyStartupCheck"]
    Scan --> Catalog["CurrencyCatalog"]
    Api --> Catalog
    Check --> Catalog
```

1. **PricingApplication** is the primary source. Its annotation tells Spring to scan for components starting in `com.example.startup`.
2. **Component scan** registers definitions for **CurrencyController**, **CurrencyStartupCheck**, and **CurrencyCatalog**. Registering these definitions does not call their constructors.
3. **CurrencyController** declares **CurrencyCatalog** as a dependency so an HTTP response can use the configured currency.
4. **CurrencyStartupCheck** also declares **CurrencyCatalog** as a dependency so its startup message reads the same value. Both arrows point to the same object because these beans have the default singleton scope: one shared instance of each bean per container.

The catalog reads a setting with `@Value`. The placeholder `${pricing.currency}` tells Spring to resolve the named setting before calling the constructor. The constructor checks that the code belongs to the set supported by the JDK's `Currency` class. It does not open a connection or wait for another service.

```java
package com.example.startup;

import java.util.Currency;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class CurrencyCatalog {

    private final Currency defaultCurrency;

    public CurrencyCatalog(@Value("${pricing.currency}") String currencyCode) {
        this.defaultCurrency = Currency.getInstance(currencyCode); // Reject an invalid code here.
    }

    public String defaultCode() {
        return this.defaultCurrency.getCurrencyCode();
    }
}
```

Store the setting in `src/main/resources/application.yml`. Boot reads this file while preparing the *environment*, the object through which Spring looks up settings and active profiles. A *profile* is a name that selects environment-specific configuration or beans. You do not need one for this example.

```yaml
spring:
  application:
    name: pricing-api
pricing:
  currency: USD
```

The controller maps an HTTP `GET` request to a method. It is deliberately independent of the startup task: it can answer as soon as the server accepts a request.

```java
package com.example.startup;

import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CurrencyController {

    private final CurrencyCatalog catalog;

    public CurrencyController(CurrencyCatalog catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/currency")
    public Map<String, String> currency() {
        return Map.of("currency", this.catalog.defaultCode());
    }
}
```

An `ApplicationRunner` is a Boot startup callback that receives `ApplicationArguments`, Boot's parsed view of the command line. Spring creates this runner as a bean during refresh. Boot calls its `run` method later, after refresh returns. Constructing the runner and running it are two separate operations.

```java
package com.example.startup;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

@Component
public class CurrencyStartupCheck implements ApplicationRunner {

    private static final Logger logger = LoggerFactory.getLogger(CurrencyStartupCheck.class);

    private final CurrencyCatalog catalog;

    public CurrencyStartupCheck(CurrencyCatalog catalog) {
        this.catalog = catalog;
    }

    @Override
    public void run(ApplicationArguments args) {
        logger.info("Startup task sees currency {}", this.catalog.defaultCode());
    }
}
```

With the service running on the default HTTP port, `curl --fail --silent --show-error http://localhost:8080/currency` returns `{"currency":"USD"}`. Stop the service and restart it with `--pricing.currency=EUR` as a program argument. With Boot's default configuration behavior, the command-line value takes precedence over the value in the file. Both the startup message and the endpoint now report `EUR`, because the same resolved value went into the same shared bean.

**Key points**
- The primary source tells Boot where to start configuring the context.
- Bean definitions describe objects; constructor injection supplies their dependencies.
- An `ApplicationRunner` is created as a bean before Boot calls its `run` method.

## Under the Hood

Follow the startup call on the thread that entered `main`. In this application, Boot invokes the startup phases shown here on that thread. Tomcat starts its own threads for accepting and handling requests. Once the server is listening, a request can run on a Tomcat thread while the main thread is still finishing startup.

```mermaid
sequenceDiagram
    participant Main as Main
    participant Boot as Boot
    participant Ctx as Context
    participant Processors as Bean factory post-processors
    participant Beans as BeanFactory
    participant Web as Tomcat
    Main->>Boot: run with primary source
    Boot->>Boot: Prepare environment
    Boot->>Ctx: Create and prepare context
    Boot->>Ctx: Refresh context
    Ctx->>Processors: Invoke bean factory post-processors
    Processors->>Beans: Register definitions via scanning and configuration processing
    Ctx->>Web: Create server with port closed
    Ctx->>Beans: Build eager singletons
    Ctx->>Web: Start server and open port
    Ctx-->>Boot: Refresh returns
    Boot->>Boot: Publish started and run tasks
    Boot->>Boot: Publish ready
    Boot-->>Main: Return context
```

1. **Main** passes `PricingApplication.class` and the program arguments to **Boot**. Boot chooses the application type and begins a run.
2. **Boot** prepares the environment so configuration is available before the container makes decisions based on it.
3. **Boot** creates **Context**, applies registered initializers, and registers the primary source as a bean definition.
4. **Boot** asks **Context** to refresh. This is the call that turns registered configuration into a running application.
5. **Context** runs the processors that read configuration and add definitions to **BeanFactory**. This is where the scan finds the pricing components.
6. **Context** creates **Tomcat** during its web-specific refresh hook, but does not yet leave its HTTP connector listening.
7. **Context** asks **BeanFactory** to instantiate the remaining non-lazy singleton beans. The currency catalog is validated and injected during this work.
8. **Context** starts **Tomcat** through a lifecycle bean during the last part of refresh. The HTTP port can now accept connections.
9. **Context** returns control to **Boot** once refresh finishes. The web server is already running.
10. **Boot** publishes `ApplicationStartedEvent` and calls the startup tasks, including `CurrencyStartupCheck`.
11. **Boot** publishes `ApplicationReadyEvent`, then publishes the availability change to `ReadinessState.ACCEPTING_TRAFFIC`.
12. **Boot** returns the running context to **Main** only after those startup steps succeed.

### From `run` to a prepared context

The static `SpringApplication.run` method creates a `SpringApplication` and delegates to its instance `run` method. Boot deduces a `WebApplicationType` from the *classpath*, the libraries and application classes visible to the JVM. The MVC starter makes this example a `SERVLET` application. `NONE` is the useful contrast: it represents an application that does not require a web server.

Boot wraps the raw arguments in `DefaultApplicationArguments` and prepares the `Environment`. The environment searches an ordered collection of named *property sources*. A property source supplies key-value settings, such as a command-line value or a setting loaded from a file. Boot's `ConfigDataEnvironmentPostProcessor` loads config data such as `application.yml` early enough that settings can affect which definitions are registered. If Spring waited until constructors ran to load settings, it would be too late to use those settings to choose which constructors should run at all.

Boot creates an `AnnotationConfigServletWebServerApplicationContext` for this example. That context extends `GenericApplicationContext` through its servlet web-server parent. `GenericApplicationContext` creates its `DefaultListableBeanFactory` in its constructor. During refresh, `obtainFreshBeanFactory()` retrieves that existing factory; it does not construct a replacement. This matters when debugging: the definitions Boot registers before refresh go into the factory that refresh will use.

Boot applies `ApplicationContextInitializer` instances before loading the primary source. An initializer is a callback for adjusting the context before refresh, not a callback for using an already running application. Boot then registers `PricingApplication` as a bean definition. At this point, registration of the main class has not yet caused the controller to be constructed.

### From definitions to running objects

`AbstractApplicationContext.refresh()` orchestrates the refresh. Early on, it invokes bean factory post-processors: objects that can inspect or change bean definitions before normal application beans are created. `ConfigurationClassPostProcessor` is one of them. It processes configuration classes and their annotations, causing component scanning and auto-configuration imports to contribute definitions.

`ClassPathBeanDefinitionScanner` registers the components it finds in the bean definition registry, the interface for registering and looking up definitions. `ConfigurationClassBeanDefinitionReader` handles definitions contributed by configuration classes and their `@Bean` methods. A `@Bean` method is a method whose return value Spring manages. The distinction explains why a breakpoint in the reader can show factory methods without showing the moment when a scanned `@Component` first got registered.

The `DefaultListableBeanFactory` stores definitions by bean name and can find candidates by type. The singleton registry stores the shared instances separately. Spring also registers bean post-processors, which hook into bean creation and initialization. Some, such as `MergedBeanDefinitionPostProcessor` implementations, also inspect merged bean definitions. One of them, `CommonAnnotationBeanPostProcessor`, invokes `jakarta.annotation.PostConstruct` methods after dependency injection and before `InitializingBean.afterPropertiesSet()`, if those callbacks are present. Neither callback means the application as a whole is ready; it is an initialization step for one bean.

Next, `refresh()` calls the servlet context's `onRefresh()` hook. For this application, the context finds a `TomcatServletWebServerFactory`, a Spring-managed factory that creates the embedded server. Boot initializes Tomcat here and removes its connectors during initialization. A *connector* is the Tomcat component that receives network connections for a protocol such as HTTP. The server exists, but Boot has not yet made the HTTP port available. Web infrastructure can require some beans during this phase, so do not assume this hook runs before every bean constructor.

Refresh then calls `finishBeanFactoryInitialization()`. The factory pre-instantiates the remaining non-lazy singleton beans. *Non-lazy* means Spring normally creates the bean at startup instead of waiting for somebody to request it. When Spring needs to create a bean, the creation methods `createBean` and `doCreateBean` live in `AbstractAutowireCapableBeanFactory`. For the controller, the factory resolves the catalog dependency, creates the catalog first if needed, and supplies the resulting object to the controller constructor. It does not rely on the order in which source files appear on disk.

If `Currency.getInstance` rejects the configured code, the catalog cannot be created and the refresh fails. In this example, that happens before the HTTP port opens. Boot does not run `CurrencyStartupCheck` or signal readiness on that path. The first meaningful cause to look for in the failure is the invalid currency value, not the fact that the controller also could not be constructed.

### From a refreshed context to readiness

In `finishRefresh()`, the context calls its lifecycle processor. A *lifecycle processor* starts and stops beans that have work to do when the container starts and stops. `DefaultLifecycleProcessor` starts `WebServerStartStopLifecycle`, which calls `start` on the web server. Tomcat's connectors are put back and the HTTP port opens. This is later than constructing Tomcat in `onRefresh()` and later than building the remaining eager singletons.

After `refresh()` returns, Boot publishes `ApplicationStartedEvent` and sets its liveness state to `LivenessState.CORRECT`. *Liveness* is whether an application should be kept running, not whether it should receive traffic. A Boot application event is a notification that a specific milestone occurred. Boot then finds and invokes the `ApplicationRunner` and `CommandLineRunner` beans. The latter receives the raw argument strings instead of `ApplicationArguments`. Boot orders runners using Spring's ordering rules; if two runners need a specific order, declare it rather than relying on discovery order.

After the runners return, Boot publishes `ApplicationReadyEvent` and then the availability change to `ReadinessState.ACCEPTING_TRAFFIC`. A synchronous listener for `ApplicationReadyEvent` runs as part of publishing that event; it should not assume the subsequent readiness change has already happened. Conversely, work that a runner submits to another thread and does not wait for can still be running when Boot signals readiness. Boot waits for the runner call to return, not for work it cannot see.

### See It Yourself

Set two debugger breakpoints: one on the `logger.info` line in `CurrencyStartupCheck.run`, and one in `WebServerStartStopLifecycle.start`. Configure each to suspend only its current thread so Tomcat's threads can continue once started. Start the service in the debugger with nothing else listening on port `8080`.

At the first stop, in the lifecycle method, the call stack leads through `AbstractApplicationContext.finishRefresh()`. Resume to the runner breakpoint without stepping over its log line. Now run `curl --fail --silent --show-error http://localhost:8080/currency` from a terminal. The endpoint can return even though the startup task has not finished. Resume the main thread to let Boot finish. To see the failure path instead, restart with `--pricing.currency=INVALID`: the catalog constructor fails, and neither breakpoint is reached.

**Key points**
- Boot prepares configuration before refresh; refresh processes definitions before creating the remaining eager beans.
- Tomcat is created in `onRefresh()` and starts listening during `finishRefresh()`.
- Boot publishes the started event before runners and signals readiness after they return.
- The main startup thread and Tomcat request threads can be active at the same time.

## Put Startup Work at the Right Boundary

Start by asking what will go wrong if the work has not finished. If an invalid local setting makes every request incorrect, reject it while building the bean. If an operation is a genuine prerequisite for the instance to take traffic, let it hold readiness back and set a deadline. If the application can serve correctly without the result, do not turn optional work into a startup dependency.

```mermaid
flowchart TD
    Need["Can the instance serve correctly without this result?"] -->|Yes| Optional["Defer optional work"]
    Need -->|No| Local["Is it a local invariant"]
    Local -->|Yes| Validate["Validate during bean creation"]
    Local -->|No| Gate["Bound the task and gate routing"]
```

1. **Can the instance serve correctly without this result?** distinguishes optional work from a prerequisite for correct responses.
2. If the answer is yes, **Defer optional work** keeps it off the startup path. For example, populate a cache on the first read if the uncached path is acceptable under load.
3. If the answer is no, **Is it a local invariant** asks whether the requirement is a rule you can verify from already available data, such as a valid currency code.
4. If it is local, **Validate during bean creation** lets the context fail before the port opens, as the catalog constructor does.
5. Otherwise, **Bound the task and gate routing** puts a time limit on the external work and keeps the instance out of traffic until it can serve correctly. A runner delays Boot's readiness signal but only a routing or request-level check blocks traffic.

### Wrong: Validate a local setting in a runner

The next two classes are alternative examples, not additions to the working application. They have no component annotation, so scanning does not register them. To try either one, register that alternative as a bean in a copy of the example. When testing the late-validation version, remove the existing early validator from that copy; otherwise the catalog fails first and masks the problem.

```java
package com.example.startup;

import java.util.Currency;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;

public class LateCurrencyValidation implements ApplicationRunner {

    private final String currencyCode;

    public LateCurrencyValidation(@Value("${pricing.currency}") String currencyCode) {
        this.currencyCode = currencyCode;
    }

    @Override
    public void run(ApplicationArguments args) {
        Currency.getInstance(this.currencyCode); // Too late to prevent the port from opening.
    }
}
```

The check still rejects an invalid code, and a thrown exception still fails startup. The difference is what the world can observe: a listener on the port can come up before the exception takes the application back down. If a deployment sends traffic after a socket check, requests may reach the instance during that window.

### Right: Validate the value where the bean accepts it

```java
package com.example.startup;

import java.util.Currency;

import org.springframework.beans.factory.annotation.Value;

public class ValidatedPriceDefaults {

    private final Currency currency;

    public ValidatedPriceDefaults(@Value("${pricing.currency}") String currencyCode) {
        this.currency = Currency.getInstance(currencyCode); // Store only a validated value.
    }

    public Currency currency() {
        return this.currency;
    }
}
```

Register this as a non-lazy singleton and inject it where the value is needed. That makes it impossible for a consumer to receive an instance holding an invalid code. The original `CurrencyCatalog` already follows this pattern. Use it for cheap local work, not as a reason to put remote requests, retries, or large data loads in constructors.

### When a runner really does need to wait

Suppose pricing requests cannot be served until a required rate snapshot has been loaded. If loading that snapshot belongs to this instance, a runner can wait for it and fail startup if it cannot finish. Put an upper bound on the total wait, not just on one attempt. If several new instances all retry a slow shared service at once, unlimited startup retries can increase the load on the very dependency your rollout is waiting for.

A *readiness probe* is a check the deployment platform uses to decide whether to route traffic to an instance. Configure it to observe application readiness rather than just make a TCP connection. With Boot Actuator, the module that exposes operational endpoints, `management.endpoint.health.probes.enabled: true` enables availability probes when they are not already enabled by the environment. With the default management paths, `/actuator/health/readiness` is the readiness endpoint. In the simple case where management and application endpoints share a port, a probe exercises the listener your clients actually need. It still does not block someone who reaches the port directly.

For optional work, the cost does not disappear when you move it. An on-demand cache fill can make the first request slow; starting one fill per request can overload the source. Separate that decision from startup: first measure the uncached path, then choose whether to coordinate a fill or warm the cache outside the rollout's critical path. A readiness gate is a poor substitute for a cache policy.

**Key points**
- Reject cheap, invalid local state during bean construction.
- Give required external startup work a deadline and tie routing to readiness.
- Keep optional work from blocking startup, but account for its cost when traffic arrives.

## What the Startup Sequence Is NOT

```mermaid
flowchart LR
    Boot["Boot startup"] --> Inject["Wiring is one part"]
    Boot --> Port["Port opens before ready"]
    Boot --> Async["Unawaited work can outlive startup"]
```

1. **Boot startup** includes preparing settings, refreshing the context, starting the server, running callbacks, and signaling readiness.
2. **Wiring is one part** means building beans and supplying their dependencies is necessary but does not account for all startup phases.
3. **Port opens before ready** means a successful connection can happen while an application runner is still in progress.
4. **Unawaited work can outlive startup** means Boot cannot infer whether a task handed to another thread has completed just because its runner returned.

### Not just dependency injection

Dependency injection answers how `CurrencyController` obtains a `CurrencyCatalog`. It does not explain how `application.yml` was found, why there is a Tomcat server, or when the runner executes. Those are steps taken by Boot and the Spring context around the bean factory's work. When a failure reports that the server cannot bind a port, changing a component's constructor does not address the phase that failed.

### Not a traffic barrier

Readiness is a signal, not a firewall. `ApplicationReadyEvent` does not open the Tomcat connector; that happened during refresh. If your load balancer ignores readiness, Boot cannot stop it from routing to a listening instance. If direct access must also be blocked until a prerequisite is satisfied, enforce that at the request boundary or prevent direct access through your deployment topology.

### Not a guarantee that all background work is finished

A runner that starts an asynchronous task, meaning a task whose completion is separate from the call that starts it, and then returns has told Boot only that the runner finished. If the task is required, the runner must wait for its result within a deadline and report failure. If it is optional, let it finish later and give it its own failure handling. Do not make a readiness promise based on the task having merely been submitted.

**Key points**
- Wiring is one phase of startup, not the whole sequence.
- A readiness signal only changes routing if something honors it.
- Returning from a runner does not imply completion of work it started elsewhere.

## Putting It All Together

On your next rollout, name the milestone you are actually missing. The pricing service gives you three useful anchors: the catalog constructor represents local validation, `WebServerStartStopLifecycle.start` marks the transition to a listening server, and `CurrencyStartupCheck.run` runs in the gap between refresh and readiness. These anchors let you diagnose the boot path without treating every problem as “Spring is slow.”

```mermaid
flowchart TD
    Listen["Is the HTTP port listening"] -->|No| Logs["Inspect startup and shutdown logs"]
    Listen -->|Yes| Ready["Does the readiness check pass"]
    Ready -->|No| Gap["Inspect startup tasks and probe settings"]
    Ready -->|Yes| Request["Investigate the request path"]
```

1. **Is the HTTP port listening** checks whether the service can accept connections now, not whether it ever listened.
2. If no, **Inspect startup and shutdown logs**: an invalid currency can stop bean creation before the port opens, an address conflict can prevent the server from starting, and a failed runner can cause Boot to close a port that already opened.
3. If yes, **Does the readiness check pass** asks whether the deployment is actually seeing the signal it uses to route traffic. Check the configured endpoint, port, and path.
4. If no, **Inspect startup tasks and probe settings**: a runner can be waiting on required work, or the probe may be looking at the wrong endpoint. A listening port does not distinguish those cases.
5. If yes, **Investigate the request path**: startup is no longer the first suspect. Check how the request is routed, what the controller does, and whether any dependency needed by that specific request fails.

For a small service, keep startup boring: load settings, build and validate the objects needed for requests, start the server, and signal readiness once required work finishes. If a new startup task changes that path, decide what happens on a slow dependency and what happens on failure before deploying it. That decision, more than the number of callbacks you know, determines how the service behaves during a rollout.

**Key points**
- Use the port and readiness as separate diagnostic checkpoints.
- Diagnose failures in the phase that produced them.
- Keep mandatory startup work bounded and optional work outside the readiness gate.
