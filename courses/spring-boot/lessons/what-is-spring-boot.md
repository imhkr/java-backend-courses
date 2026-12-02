# What is Spring Boot?

Your team needs a small HTTP service that tells a warehouse dashboard whether orders are paused. The rule is simple: if picking is paused, return `PAUSED`; otherwise, return `AVAILABLE`. You can write that rule before the team finishes its first meeting.

Getting the rule onto the network takes more work. You need an HTTP server that listens on a port, a way to route `GET /orders/status` to your Java method, and a way to turn the returned Java object into JSON, the text format the dashboard reads. None of that work decides whether picking is paused.

With Spring Boot, you add one web dependency, write the rule and the method that exposes it, and start the application with one command. The dashboard gets `{"status":"AVAILABLE"}`. You can change the port without recompiling the rule.

The important distinction is ownership. You still decide what `AVAILABLE` means and who should be allowed to see it. Boot supplies the initial setup for running the code. When that setup stops fitting, you can change it without rewriting the rule.

**Spring Boot is a toolkit that builds on Spring Framework to assemble, configure, and run a standalone application from your code, its libraries, and its settings.**

## The Setup You Stop Writing

Spring Framework gives you an *application context*: an object that holds application settings and manages Java objects and their dependencies. An object managed by that context is called a *bean*. If an HTTP controller, the Java object that handles a request, needs an order-status service, Spring can construct the service first and supply it to the controller's constructor. That is *constructor injection*. Boot uses this Spring mechanism; it does not replace it.

Boot reduces three different kinds of setup. A *starter* is a dependency that brings in a set of libraries for a particular job. *Dependency management* supplies a coordinated set of library versions, so you don't choose a separate version for every dependency. *Auto-configuration* registers framework components when conditions match, such as a library being present and the application not having supplied a replacement. The starter puts the tools on the classpath, the place the JVM looks for classes; auto-configuration decides which of those tools to set up.

For a web application, those choices can include an *embedded server*, an HTTP server that runs inside the application's Java process. You start the application instead of first installing and configuring a separate server. Boot can also package the app as an *executable JAR*: a Java archive containing the application and its runtime dependencies, with a launcher that lets you run it with `java -jar`.

```mermaid
flowchart LR
    A["Web starter"] --> B["Web libraries"]
    B --> D["Auto-configuration"]
    C["Application settings"] --> D
    D --> E["Spring application context"]
    F["Your Java code"] --> E
    E --> G["Running HTTP service"]
```
1. **Web starter** brings in **Web libraries** as dependencies. It does not start an HTTP server.
2. **Web libraries** make web classes available for **Auto-configuration** to check and use.
3. **Application settings** also feed into **Auto-configuration**. For example, they supply the port for the server it sets up.
4. **Auto-configuration** contributes definitions of framework beans to the **Spring application context**.
5. **Your Java code** contributes its own bean definitions to the same **Spring application context**. The context connects your controller to your service.
6. The **Spring application context** starts the web infrastructure that makes the **Running HTTP service** reachable. The infrastructure routes requests to the code you wrote.

This trade-off is useful when you need a runnable service and most of the setup is conventional. You get an initial configuration that a teammate can recognize without learning a company-specific bootstrap framework. In exchange, you have to understand how Boot made a choice when a dependency or a setting changes the result.

Not every Java program needs Boot. A library that calculates shipping rates should usually leave process startup to the application that calls it. A small command that reads a file, prints a total, and exits may need neither an application context nor an embedded server. Boot pays off when it removes setup you would otherwise have to own.

**Key points**
- Spring Framework manages and connects beans; Boot assembles a runnable application around them.
- A starter adds libraries, dependency management aligns their versions, and auto-configuration sets up components.
- An embedded server runs in the same process as your application.

## From a Rule to a Running Service

Use Java 25 and Maven 3.9 or later for this example. Maven reads `pom.xml` to resolve dependencies and build the application. The Boot parent provides the managed dependency versions, the web starter requests the servlet web stack, and the Boot Maven plugin packages the executable JAR. The *servlet web stack* is the combination of a server that implements the Jakarta Servlet API and Spring MVC, the Spring Framework module that routes requests to controller methods.

Create this `pom.xml` at the project root:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0
                             https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>order-status</artifactId>
    <version>0.0.1-SNAPSHOT</version>

    <properties>
        <java.version>25</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the application entry point in `src/main/java/com/example/orders/OrderStatusApplication.java`. An *entry point* is where the JVM begins executing your program. Here, `main` hands control to `SpringApplication.run`. The `@SpringBootApplication` annotation identifies the main configuration class, enables Boot's auto-configuration, and starts *component scanning*: looking for Spring component annotations in the application class's package and its subpackages.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderStatusApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderStatusApplication.class, args);
    }
}
```

Put the decision in `src/main/java/com/example/orders/OrderStatusService.java`. `@Service` marks the class for discovery as a Spring component. `@Value` asks Spring to resolve a setting and supply it to the constructor. The field is fixed for the lifetime of this service instance. It is enough for a demonstration, not a live switch for warehouse staff.

```java
package com.example.orders;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

@Service
public class OrderStatusService {

    private final boolean paused;

    public OrderStatusService(@Value("${orders.paused}") boolean paused) {
        this.paused = paused;
    }

    public String currentStatus() {
        return paused ? "PAUSED" : "AVAILABLE";
    }
}
```

Put the endpoint in `src/main/java/com/example/orders/OrderStatusController.java`. An *endpoint* is an HTTP method and path that clients can call. `@GetMapping` declares that pair here. `@RestController` tells Spring MVC that the returned value belongs in the response body, not that it names a page to render. The controller asks for a service in its constructor; it doesn't construct one or load configuration itself.

```java
package com.example.orders;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderStatusController {

    private final OrderStatusService service;

    public OrderStatusController(OrderStatusService service) {
        this.service = service;
    }

    @GetMapping("/orders/status")
    public StatusResponse status() {
        return new StatusResponse(service.currentStatus());
    }

    public record StatusResponse(String status) {
    }
}
```

Put this file at `src/main/resources/application.yml`. The `server.port` setting belongs to Boot. The `orders.paused` setting belongs to your application: Boot supplies the mechanism for reading it, but only your service gives it meaning.

```yaml
server:
  port: 8080

orders:
  paused: false
```

Package and start the service:

```bash
mvn package
java -jar target/order-status-0.0.1-SNAPSHOT.jar
```

From a second terminal, send the request:

```bash
curl --fail --silent --show-error http://localhost:8080/orders/status
```

The response body is `{"status":"AVAILABLE"}`. Stop the process and run the same artifact with `java -jar target/order-status-0.0.1-SNAPSHOT.jar --orders.paused=true`. The same request now returns `{"status":"PAUSED"}`. The command-line setting overrides the value from the packaged file; the Java code and JAR have not changed.

```mermaid
flowchart LR
    A["curl"] -->|GET /orders/status| B["Embedded Tomcat"]
    B --> C["Spring MVC"]
    C --> D["OrderStatusController"]
    D --> E["OrderStatusService"]
    E -->|AVAILABLE| D
    D -->|StatusResponse| C
    C -->|JSON body| B
    B -->|HTTP response| A
```
1. **curl** sends `GET /orders/status` to **Embedded Tomcat**, the HTTP server listening on port `8080`.
2. **Embedded Tomcat** hands the request to **Spring MVC** so the application can select the method that handles it.
3. **Spring MVC** finds the mapping and invokes **OrderStatusController**.
4. **OrderStatusController** asks **OrderStatusService** for the current status so the rule stays out of the HTTP adapter.
5. **OrderStatusService** returns `AVAILABLE` to **OrderStatusController** because `orders.paused` is `false`.
6. **OrderStatusController** wraps the result in `StatusResponse` and returns it to **Spring MVC**.
7. **Spring MVC** uses Jackson, the JSON library, to write the JSON body to the response supplied by **Embedded Tomcat**.
8. **Embedded Tomcat** sends the HTTP response back to **curl**.

**Key points**
- The parent supplies versions, the starter requests the web stack, and the plugin packages the executable JAR.
- `@SpringBootApplication` belongs in the same package as, or a parent package of, the components you expect Spring to find.
- `server.port` configures the server; `orders.paused` changes the rule's input.
- You can run the same JAR with different settings without rebuilding it.

## Under the Hood

The most useful question about `SpringApplication.run(...)` is this: what already exists when the first request arrives? In this application, Spring resolves configuration, builds a registry of bean definitions, constructs the main application objects, and prepares the HTTP server before it starts accepting connections. A *bean definition* is metadata about how to create an object. Registering one is not the same as calling its constructor.

```mermaid
sequenceDiagram
    participant App as App
    participant Boot as Boot
    participant Ctx as Context
    participant Beans as Bean Factory
    participant Tom as Tomcat
    App->>Boot: Run application
    Boot->>Boot: Prepare environment
    Boot->>Ctx: Create servlet context
    Ctx->>Beans: Create bean factory
    Boot->>Ctx: Register app and refresh
    Ctx->>Ctx: Invoke bean factory post-processors
    Ctx->>Beans: Register scanned and configuration-derived definitions via post-processors
    Ctx->>Tom: Create server without open port
    Ctx->>Beans: Build remaining singletons
    Ctx->>Tom: Start server and open port
    Ctx-->>Boot: Refresh complete
    Boot-->>App: Return context
```
1. **App**, the `main` method, calls **Boot**, represented by `SpringApplication`, and supplies the application class and arguments.
2. **Boot** prepares the environment, the collection of configuration sources used to resolve settings such as `orders.paused`.
3. **Boot** creates **Context**, an `AnnotationConfigServletWebServerApplicationContext` for this servlet application.
4. **Context** creates **Bean Factory**, a `DefaultListableBeanFactory`, during context construction. It needs the factory before it can store definitions or manage instances.
5. **Boot** registers the main application class with **Context** as a configuration source and asks the context to refresh. A refresh takes the context from registered inputs to an initialized application.
6. **Context** runs the processing steps that populate **Bean Factory** with definitions for scanned components and applicable auto-configurations.
7. **Context** creates **Tomcat** during its web-specific refresh step. At this stage it keeps the network port closed by removing the connectors, the server components that accept HTTP connections.
8. **Context** asks **Bean Factory** to build the remaining non-lazy singletons. A singleton here is one shared instance of a bean per bean factory, not one instance per JVM.
9. **Context** starts its lifecycle components. The web server lifecycle component starts **Tomcat** with its connectors, opening the port.
10. **Context** reports that refresh is complete to **Boot**. That is not necessarily the end of all Boot startup work: application startup callbacks, if present, can still run.
11. **Boot** returns the running context to **App**. The application can serve requests without having `main` run a request loop.

### How definitions become objects

`SpringApplication` determines that the classpath supports a servlet application. It prepares Spring's `Environment`, which resolves settings from ordered sources. In this example, Boot loads `application.yml` into that environment, and a command-line argument can provide a higher-priority value for the same key. The environment exists before Spring constructs `OrderStatusService`, so the constructor gets the selected boolean rather than having to read a file.

The servlet context extends `GenericApplicationContext` through its superclass chain. `GenericApplicationContext` constructs its `DefaultListableBeanFactory` when the context is created. The refresh step named `obtainFreshBeanFactory()` returns that existing factory in this context; it does not allocate another one. The factory keeps a registry keyed by bean name and separately tracks shared singleton instances. That separation is what lets Spring know how to create a controller before it has created the controller.

During refresh, `ConfigurationClassPostProcessor` processes the main class as configuration. The component-scanning machinery discovers the controller and service in `com.example.orders`. When `ClassPathBeanDefinitionScanner` performs a scan, it registers the discovered definitions itself. `ConfigurationClassBeanDefinitionReader` handles definitions contributed by configuration classes and `@Bean` methods, which are factory methods that declare Spring beans. Scanning and reading configuration classes are different ways of filling the same registry.

Auto-configuration enters through `@EnableAutoConfiguration`, which is part of `@SpringBootApplication`. `AutoConfigurationImportSelector` selects candidate configurations from `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` resources. A candidate is not a promise to create every bean it declares. Conditions can check the presence of a class, the kind of application, settings, or whether another bean definition is already available. This is how one Boot mechanism can support different applications without installing every subsystem in every process.

The factory creates beans as they are needed during startup. The creation methods `createBean` and `doCreateBean` are implemented in `AbstractAutowireCapableBeanFactory`, a superclass of the concrete factory. When Spring constructs `OrderStatusController`, it resolves the constructor parameter to `OrderStatusService`. If the service is not already built, Spring resolves `orders.paused`, converts it to a boolean, and constructs the service first. After that, requests reuse the same controller and service; they do not repeat component scanning or constructor injection.

### When the port opens

`AbstractApplicationContext` coordinates the refresh. Its `onRefresh()` hook runs before it finishes creating the remaining non-lazy singleton beans. In the servlet web context, that hook obtains a `ServletWebServerFactory`, normally a `TomcatServletWebServerFactory` for this starter, and creates the embedded server. Boot removes Tomcat's connectors during this phase. Seeing server initialization in a log does not mean clients can connect yet.

Near the end of refresh, `finishRefresh()` starts the context's lifecycle components. `WebServerStartStopLifecycle` calls the server's `start()` method. Boot restores the Tomcat connectors as part of server startup, and the port opens. The ordering matters: a socket should not accept requests during the earlier stage in which Spring is still building the application's remaining non-lazy singleton beans. Some beans may already have been built earlier to create the server or satisfy its dependencies. There is no rule that all constructors run in one final pass.

An open port and a ready service are also different. If the application has a startup callback that runs after refresh, the port can already be open while that callback is still doing work. When a deployment must delay traffic until initialization has finished, use a distinct *readiness signal*: an indication to the traffic router that this instance can handle its intended requests.

### What happens on each request

Boot's job here was to assemble and start the stack. Now Tomcat dispatches the request on a server request thread. Spring MVC's `DispatcherServlet`, the entry point for MVC request handling, consults its handler mappings. `RequestMappingHandlerMapping` finds the Java method that matches the path and HTTP method using mapping information registered during MVC setup. `RequestMappingHandlerAdapter` invokes the method on the managed controller. This path uses the existing mapping data and bean instances, not a new search through application classes for every request.

The controller returns `StatusResponse`. An *HTTP message converter* writes a Java value to an HTTP body. Spring MVC selects a JSON converter for this response, and Jackson serializes the record's `status` component. The server sends the bytes to the client. In this synchronous example, the request thread does the application work until the handler finishes; a slow call added to the service would occupy that thread while it waits.

### See It Yourself

Start the example with Boot's debug report enabled:

```bash
java -jar target/order-status-0.0.1-SNAPSHOT.jar --debug
```

Look at the condition evaluation report for matching and non-matching auto-configurations. Read the reason beside an entry, rather than just its name. A matching configuration and a non-matching bean method within it need not contradict each other; they can have different conditions.

To see timing rather than eligibility, start the app in a debugger with breakpoints in `AbstractApplicationContext.refresh()`, `ServletWebServerApplicationContext.onRefresh()`, and `WebServerStartStopLifecycle.start()`. Use a suspend-all breakpoint at the entry to `WebServerStartStopLifecycle.start()`; with no other process on port `8080`, the earlier `curl` command cannot connect yet. Resume startup, then repeat the request with a breakpoint in `OrderStatusController.status()`. The debugger shows the controller running on a request thread rather than on `main`.

**Key points**
- Spring registers bean definitions before it constructs the shared objects those definitions describe.
- Auto-configuration imports candidates and evaluates conditions; being on the classpath is not enough to make every candidate active.
- Boot creates Tomcat during `onRefresh()` but opens its port during `finishRefresh()`.
- Tomcat and Spring MVC handle requests using the infrastructure that startup already prepared.

## Production Defaults and Pitfalls

The sample has predictable local behavior because its main class, dependencies, and settings are small and explicit. In production, those inputs can change independently. Diagnose the input that changed before trying to override the effect.

```mermaid
flowchart TD
    A["Service behaves differently"] --> B{"What changed first?"}
    B -->|Component moved| C["Check package and scan scope"]
    B -->|Dependency changed| D["Check dependency tree and conditions"]
    B -->|Deployment setting changed| E["Check runtime settings"]
    B -->|Traffic increased| F["Check blocked request threads"]
```
1. **Service behaves differently** is the symptom. Start with **What changed first?** to choose an investigation rather than changing several defaults at once.
2. If a component moved, **Check package and scan scope**. A valid annotation cannot register a component that the scan never sees.
3. If a dependency changed, **Check dependency tree and conditions**. A new library can make previously ineligible configuration eligible.
4. If a deployment setting changed, **Check runtime settings**. Two instances built from the same artifact can behave differently if their inputs differ.
5. If traffic increased, **Check blocked request threads**. Successful startup does not tell you whether the application can keep up with concurrent requests.

### Wrong package, missing endpoint

The following entry point compiles, but it is in `com.example.launch`. This snippet is an alternative launcher to try in an IDE, not a second `main` to add before packaging the original example.

```java
package com.example.launch;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication // The default scan starts at com.example.launch.
public class NarrowScanApplication {

    public static void main(String[] args) {
        SpringApplication.run(NarrowScanApplication.class, args);
    }
}
```

The web stack can start because auto-configuration is still enabled. But `com.example.orders` is a sibling package, not a child. Spring does not discover `OrderStatusController`, so `GET /orders/status` returns `404` in this sample. A working port is not proof that your endpoint was registered.

The usual fix is the layout shown earlier: keep `OrderStatusApplication` in `com.example.orders` and put application components in that package or below it. If you intentionally keep the launcher in a sibling package, explicitly name the package to scan. This alternative uses a class reference so the package selection stays tied to a real application type:

```java
package com.example.launch;

import com.example.orders.OrderStatusController;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication(scanBasePackageClasses = OrderStatusController.class) // Scan com.example.orders.
public class ExplicitScanApplication {

    public static void main(String[] args) {
        SpringApplication.run(ExplicitScanApplication.class, args);
    }
}
```

### One artifact, different environments

Hard-coding a deployment choice makes the launcher's preferred port part of the build. This launcher sets `server.port` to `8095` as a JVM system property, overriding the packaged YAML. A higher-priority command-line argument such as `--server.port=8096` can still change the effective port without a rebuild:

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;

public class FixedPortLauncher {

    public static void main(String[] args) {
        System.setProperty("server.port", "8095"); // A deployment choice in Java code.
        SpringApplication.run(OrderStatusApplication.class, args);
    }
}
```

Use the original launcher and supply the deployment choice at runtime instead. For example, an environment variable named `SERVER_PORT` overrides the packaged `server.port` value. The build stays the same, and you can run two instances on one machine by giving them different ports.

```bash
SERVER_PORT=8095 java -jar target/order-status-0.0.1-SNAPSHOT.jar
curl --fail --silent --show-error http://localhost:8095/orders/status
```

If startup fails with an address already in use, first check which port the process tried to bind and whether another process already owns it. Changing controller code will not fix a socket binding problem. Likewise, if an unexpected library appears after a dependency change, start with `mvn dependency:tree` and the condition report instead of excluding auto-configurations until the process starts.

### Fast startup, slow requests

The sample's rule is cheap: it reads a boolean field. Suppose you replace it with a synchronous call to an inventory service. If inventory slows down, each waiting request occupies a Tomcat request thread for longer. With enough simultaneous requests, more callers wait or time out even though the Java process is alive and its port is open.

Boot's defaults give you a starting server configuration, not a capacity plan. Measure response time and waiting under representative traffic before increasing the thread count. More threads may only send more requests to the already slow inventory service. Bound the time spent waiting on dependencies and make readiness describe what the instance can actually serve. Those decisions depend on the application, not on which starter you picked.

**Key points**
- A running server with a missing endpoint can be a package-scanning problem.
- Supply deployment-specific settings at runtime rather than hard-coding them in `main`.
- Use the dependency tree and condition report to explain an unexpected configuration.
- A live process and an open port do not prove the service can handle traffic at the required rate.

## What Spring Boot Is NOT

```mermaid
flowchart LR
    A["Spring Boot"] -->|Assembles and starts| B["Spring application"]
    C["Your code"] -->|Defines| D["Business behavior"]
    E["Deployment platform"] -->|Runs and routes| F["Application process"]
```
1. **Spring Boot** assembles and starts the **Spring application**. It uses Spring Framework for the application context rather than supplying a separate object model.
2. **Your code** defines **Business behavior**. The status rule in this lesson belongs to the service, not to a starter or to an auto-configuration class.
3. The **Deployment platform** runs the **Application process** and routes traffic to it in production. An executable JAR provides something to run; it does not operate itself.

### Not a replacement for Spring Framework

`@RestController`, `@GetMapping`, and constructor injection work because Spring Framework implements them. Boot chooses and initializes enough of the stack for those features to work together in a standalone service. You could assemble the equivalent Spring MVC application yourself. That makes sense when you need to control the assembly or are extending an existing host that already provides it. It costs you the setup and maintenance Boot would otherwise handle.

### Not a generator of application policy

Boot can make an endpoint reachable. It cannot decide whether the endpoint should be reachable from outside the warehouse, or whether `AVAILABLE` reflects a real inventory check. This example adds no authentication and returns a value from startup configuration. Treat it as a runnable example, not as an authorization design or a source of operational truth. If you need a live status switch, decide who can change it, where the value is stored, and what happens when that store is unavailable.

### Not a deployment platform

`java -jar` starts one process. It does not put a failed instance back into service, route clients around a machine that's shutting down, or decide how many instances are needed on a busy shift. A deployment platform can supervise processes and route traffic using health signals, but you still have to tell it what healthy and ready mean for this application. Boot and the platform solve different parts of the problem.

**Key points**
- Boot uses Spring Framework; it doesn't replace the application context or Spring MVC.
- Application rules, access decisions, and failure behavior still belong to your team.
- Packaging a runnable artifact and operating it in production are separate jobs.

## Putting It All Together

Return to the warehouse dashboard. You wrote a condition that chooses one of two statuses, then exposed it as a GET endpoint. Maven selected the web stack and packaged it with the code. Boot loaded the settings, registered the application's components, configured MVC and Tomcat, and opened the port once the context was built. None of those steps changed what the status means.

```mermaid
flowchart LR
    A["Code and dependencies"] --> B["Executable JAR"]
    B --> C["Spring Boot startup"]
    D["Runtime settings"] --> C
    C --> E["Running Spring application"]
    E --> F["Order status response"]
```
1. **Code and dependencies** go into an **Executable JAR** when Maven packages the application.
2. The **Executable JAR** launches **Spring Boot startup** when you run it.
3. **Runtime settings** enter **Spring Boot startup** so the port and the initial paused value can differ between runs of the same artifact.
4. **Spring Boot startup** creates the context and starts the server, producing a **Running Spring application**.
5. The **Running Spring application** handles `GET /orders/status` and produces the **Order status response** using your service's decision.

Keep those boundaries in mind when something breaks. If Maven cannot resolve the web stack, inspect the build. If the process fails before the port opens, inspect configuration and context creation. If the server returns `404`, inspect component discovery and request mapping. If the endpoint returns `AVAILABLE` when the application should be paused, inspect the input to the service and the rule that consumes it. Each symptom points to a different part of the system.

The practical reason to choose Boot is not that it makes those parts disappear. It gives you a repeatable way to assemble them, so you can spend less time writing the assembly and still know where to look when a default no longer fits.

**Key points**
- Build the artifact once and pass environment-specific settings when you run it.
- Separate build failures, startup failures, routing failures, and wrong business results when debugging.
- Use Boot for repeatable application setup while keeping application decisions explicit.
