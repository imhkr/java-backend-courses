# Spring vs Spring Boot

Your order service needs one endpoint: `GET /orders/42` should return the order’s ID and status as JSON, a text format an HTTP client can read. The business code takes a few lines. Getting a request from a network port to those lines takes more.

In a Spring Framework application, you can assemble that path yourself. You register the objects that handle requests, configure Spring’s web framework, and tell an HTTP server where to send incoming requests. That gives you direct control. It also means you own every connection between those pieces.

With Spring Boot, you keep the code that looks up the order and the code that handles the URL. You replace much of the assembly with a web dependency and an application entry point. The response is the same; what changes is who supplies the infrastructure and starts the server.

That difference matters when the service fails. A missing order still belongs to your application. A server that cannot bind to port `8080` belongs to startup. Knowing where Boot stops and Spring Framework takes over tells you where to look for each problem.

**Spring Framework provides the container that wires application objects and the web framework that handles requests; Spring Boot uses that foundation to supply common infrastructure and launch the application.**

## The Same Application, Two Ways to Assemble It

A *bean* is an object managed by Spring. The *application context* is the container your application uses to register, create, connect, and retrieve beans. When a controller declares an `OrderService` constructor parameter, the container supplies a matching bean. This is *constructor injection*: the class states what it needs without deciding how to build it.

Spring MVC is the Spring Framework module that maps HTTP requests to Java methods and turns their return values into HTTP responses. Its central servlet, `DispatcherServlet`, receives requests from a servlet container such as Tomcat. A *servlet* is a Java component that a servlet container can call to handle an HTTP request.

Spring Framework provides both the application context and Spring MVC. It does not require that you start Tomcat a particular way. You can deploy into a separately managed servlet container, start a server from a Java `main` method, or use Spring without any web server at all.

Boot makes the common choices fit together. A *starter* is a dependency that brings in a set of libraries for a feature. The Boot MVC starter supplies the libraries for a servlet application, including Spring MVC and embedded Tomcat by default. An *embedded* server is started by the application in its own JVM, rather than installed and launched as a separate service. *Auto-configuration* is Boot’s process of registering infrastructure based on the libraries, settings, and bean definitions it finds.

```mermaid
flowchart LR
    Manual["Manual launcher"] --> Context["Spring context"]
    Boot["Boot launcher"] --> Context
    Context --> MVC["Spring MVC"]
    MVC --> Orders["Order controller"]
    Orders --> Service["Order service"]
```
1. **Manual launcher** creates the **Spring context** and explicitly supplies its configuration. It also connects that context’s servlet to the server.
2. **Boot launcher** creates a **Spring context** too. It supplies common infrastructure through auto-configuration and starts the server as part of the application lifecycle.
3. The **Spring context** creates the **Spring MVC** components needed to find and invoke request handlers in either application.
4. **Spring MVC** routes the incoming URL to the **Order controller**. The route declaration does not change between launchers.
5. The **Order controller** calls the **Order service**, which decides which orders exist. Neither launcher makes that business decision.

The handoff is the important part. If you change `OrderService` to look up an order in a database, you are changing application behavior. If you swap how the server starts, you are changing runtime assembly. Boot helps with the second without taking ownership of the first.

**Key points**
- Spring Framework owns bean management and Spring MVC.
- Boot supplies common infrastructure and a launch path for a Spring application.
- The controller and service do not need to know how the server started.

## Build the Same Endpoint Both Ways

The examples share one service and one controller. They use two entry points so you can see exactly what Boot replaces. Each public type lives in its own `.java` file, under the directory that matches its package. The order lookup uses an in-memory map so a database cannot hide what the web setup is doing.

```java
package com.example.orders;

import java.util.Map;
import java.util.Optional;

import org.springframework.stereotype.Service;

@Service
public class OrderService {

    private final Map<Long, Order> orders = Map.of(
            42L, new Order(42L, "PAID"));

    public Optional<Order> find(long id) {
        return Optional.ofNullable(orders.get(id));
    }

    public record Order(long id, String status) {
    }
}
```

`@Service` marks the class as a candidate for *component scanning*, the process that looks through selected packages for classes Spring should register as beans. The service returns an empty `Optional` when the ID is absent. It does not choose an HTTP status because it has no reason to know that the caller is a web controller.

```java
package com.example.orders;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderService orders;

    public OrderController(OrderService orders) {
        this.orders = orders;
    }

    @GetMapping("/orders/{id}")
    public ResponseEntity<OrderService.Order> find(@PathVariable("id") long id) {
        return ResponseEntity.of(orders.find(id));
    }
}
```

`@RestController` marks the class as a web controller whose return values are written to the response. `@GetMapping` matches HTTP `GET` requests to the given path, and `@PathVariable` binds the `{id}` segment to the method parameter. `ResponseEntity` represents an HTTP response: `of` returns `200 OK` with the record when the order exists and `404 Not Found` when it does not.

**With Spring Framework and explicit assembly.** In a standalone build, declare `org.springframework:spring-webmvc` at Spring Framework 7.1 and select a compatible Jakarta Servlet container and Jackson 3 JSON library. The launcher below uses `org.apache.tomcat.embed:tomcat-embed-core` from the Tomcat 11 line and `tools.jackson.core:jackson-databind` from the Jackson 3 line. Tomcat supplies the Jakarta Servlet types; no separate server installation is needed for this example. The build still needs a consistent set of versions.

```java
package com.example.manual;

import java.nio.file.Files;

import com.example.orders.OrderController;
import com.example.orders.OrderService;
import org.apache.catalina.Context;
import org.apache.catalina.startup.Tomcat;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.DispatcherServlet;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

public class ManualOrdersApplication {

    public static void main(String[] args) throws Exception {
        Tomcat tomcat = new Tomcat();
        tomcat.setBaseDir(Files.createTempDirectory("manual-orders-").toString());
        tomcat.setPort(8080);
        tomcat.getConnector();

        Context root = tomcat.addContext(
                "", Files.createTempDirectory("manual-orders-web-").toString());

        var mvcContext = new AnnotationConfigWebApplicationContext();
        mvcContext.register(MvcConfiguration.class);

        var dispatcher = new DispatcherServlet(mvcContext);
        var registration = Tomcat.addServlet(root, "ordersDispatcher", dispatcher);
        registration.setLoadOnStartup(1);
        root.addServletMappingDecoded("/", "ordersDispatcher");

        tomcat.start();
        tomcat.getServer().await();
    }

    @Configuration
    @EnableWebMvc
    @Import({OrderController.class, OrderService.class})
    static class MvcConfiguration {
    }
}
```

`@Import` explicitly registers the two application types instead of scanning for them. `@EnableWebMvc` imports Spring MVC’s configuration. Tomcat initializes the registered servlet during startup; the servlet initializes its Spring web context. The final `await()` keeps the launcher waiting for the server to stop. This example shows the wiring, not a complete deployment lifecycle: it has no explicit shutdown hook or temporary-directory cleanup.

**With Spring Boot.** Put this entry point in `com.example.orders` alongside the controller and service. `@SpringBootApplication` marks the class as a configuration source, enables auto-configuration, and starts component scanning from its package by default.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrdersApplication.class, args);
    }
}
```

This Maven build uses Boot’s parent to select compatible dependency versions and the Boot Maven plugin to produce an executable JAR. Set `mainClass` explicitly if you keep both entry points in the same example project. The starter also supplies the libraries used by the manual launcher, so you can compare the two entry points without maintaining two dependency sets. Running `ManualOrdersApplication.main` does not activate Boot just because Boot libraries are present.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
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
                <configuration>
                    <mainClass>com.example.orders.OrdersApplication</mainClass>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

Put the following in `src/main/resources/application.yml`. It makes the Boot port choice explicit. The manual entry point does not read this file; its port comes from `tomcat.setPort(8080)`.

```yaml
server:
  port: 8080
```

```mermaid
flowchart TD
    Build["Maven build"] --> Jar["Executable JAR"]
    Jar --> App["OrdersApplication"]
    App --> Server["Embedded Tomcat"]
    Server --> Route["GET /orders/42"]
```
1. **Maven build** compiles the source. The Boot plugin packages application classes and dependencies into an **Executable JAR**.
2. The **Executable JAR** starts **OrdersApplication** when you run it with `java -jar`. The plugin’s `mainClass` setting selects this entry point.
3. **OrdersApplication** calls `SpringApplication.run`, which assembles the servlet application and starts **Embedded Tomcat**.
4. **Embedded Tomcat** accepts **GET /orders/42** on its listening port and passes the request to Spring MVC, which invokes the shared controller.

Run only one launcher at a time because both use port `8080`. With JDK 25 and Maven 3.9 or later, build and start the Boot application in one terminal:

```bash
mvn clean package
java -jar target/orders-0.0.1-SNAPSHOT.jar
```

In another terminal, make one request for an existing order and one for a missing order. The first returns `200 OK` and a JSON object with ID `42` and status `PAID`; the second returns `404 Not Found`. Stop the Boot process before running the manual entry point from your IDE with the same Maven classpath. Repeat the requests to compare the results.

```bash
curl -i http://localhost:8080/orders/42
curl -i http://localhost:8080/orders/99
```

**Key points**
- The service and controller are identical in both versions.
- The manual launcher chooses and wires the servlet infrastructure explicitly.
- Boot needs both the application entry point and the dependencies that support its auto-configuration.

## Under the Hood

Start at `SpringApplication.run(OrdersApplication.class, args)`. This call does two different jobs in order: it prepares and refreshes an application context on the thread that called `run`, then leaves a running server to process requests on its own threads. *Refresh* is the context’s startup procedure for registering configuration, creating beans, and starting lifecycle components.

```mermaid
sequenceDiagram
    participant Main as Main
    participant Boot as Boot
    participant Ctx as Context
    participant Factory as Factory
    participant Server as Tomcat
    Main->>Boot: Run application
    Boot->>Ctx: Create context
    Ctx->>Factory: Create bean factory
    Boot->>Ctx: Refresh context
    Ctx->>Factory: Process definitions
    Ctx->>Server: Create server
    Ctx->>Factory: Build singletons
    Ctx->>Server: Start connectors
    Boot-->>Main: Return running context
```
1. **Main** calls **Boot** through `SpringApplication.run`, giving it the application class as a configuration source and the command-line arguments as input.
2. **Boot** chooses and creates the servlet **Context** for this classpath. It uses that context to combine the application’s configuration with the web infrastructure.
3. The **Context** constructs the **Factory** as part of creating the context. The factory holds bean definitions and, later, shared bean instances.
4. **Boot** prepares and loads the application source, then asks the **Context** to refresh. Refresh turns the configuration into a running application.
5. The **Context** runs configuration processing against the **Factory**. Application and auto-configuration bean definitions are added before ordinary singleton creation.
6. The **Context** creates the embedded **Tomcat** server during its refresh hook. This constructs the server without opening the application port to traffic yet.
7. The **Context** asks the **Factory** to build the remaining non-lazy singletons. Their constructor dependencies are resolved before the application starts accepting connections.
8. The **Context** starts the web-server lifecycle component, which starts **Tomcat**’s connectors. A connector is the server component that listens for incoming HTTP connections.
9. **Boot** returns the running context to **Main** after refresh and the remaining startup callbacks complete. Returning from `run` is not what opens the port; the preceding lifecycle step does.

### From an annotation to a bean

In the Boot example, the **Context** is an `AnnotationConfigServletWebServerApplicationContext`. It extends `GenericApplicationContext`, which constructs its `DefaultListableBeanFactory` in the context constructor. During refresh, `obtainFreshBeanFactory` returns that existing factory. It does not create a replacement. That distinction explains how `OrdersApplication` can already be registered as a source before refresh starts.

A *bean definition* is a recipe: it describes what should be created and how Spring should create it. At this stage the definition for `OrderController` is not an instance of `OrderController`. The factory keeps definitions by name; it also keeps a separate registry for shared instances after creation. Spring calls its default scope *singleton*: one shared bean instance for a definition in that container, not one instance for the entire JVM.

During refresh, `ConfigurationClassPostProcessor` processes the configuration source. The component scan from `@SpringBootApplication` reaches `com.example.orders`, and `ClassPathBeanDefinitionScanner` registers the definitions for the controller and service. `ConfigurationClassBeanDefinitionReader` handles configuration classes and `@Bean` methods. A `@Bean` method is an explicit factory method whose return value becomes a managed object.

Auto-configuration also contributes configuration at this stage. Boot considers the libraries on the runtime classpath and checks conditions before registering infrastructure. For example, the MVC starter makes servlet web infrastructure and Tomcat available. It does not itself instantiate a servlet or start a server. Configuration processing makes the relevant factory and servlet registrations available to the context.

When the factory creates the controller, `AbstractAutowireCapableBeanFactory` provides the `createBean` and `doCreateBean` machinery. Spring resolves the controller’s constructor parameter by locating the `OrderService` bean and creating it if necessary. The controller receives that reference when it is constructed. It does not look up a service by name on every HTTP request.

### From refresh to a listening port

The servlet context’s `onRefresh()` hook creates the embedded server before the remaining non-lazy singleton beans are built. It obtains a servlet web-server factory, normally `TomcatServletWebServerFactory` for this starter, and uses it to create the server. For Tomcat, Boot removes the service connectors during this creation phase, so server creation is not the same event as opening the application port.

Later in refresh, Spring finishes building the remaining non-lazy singletons. During `finishRefresh()`, the context starts lifecycle components. `WebServerStartStopLifecycle.start()` starts the web server, and the Tomcat connectors are restored and started. This ordering lets the application report startup failures instead of exposing a listening port while required singleton beans are still being constructed. It does not prove that every remote dependency is healthy or that an application startup callback has finished.

The manual launcher arranges these tasks differently. It gives Tomcat a `DispatcherServlet` with an `AnnotationConfigWebApplicationContext`. Tomcat’s load-on-startup registration causes the servlet to initialize, and the servlet refreshes its web context with the explicitly imported configuration. There is no `SpringApplication` coordinating that launch and no Boot `WebServerStartStopLifecycle` managing that server.

### From a socket to the order

Tomcat handles incoming connections and dispatches a servlet request on a server worker thread for this synchronous example. The startup thread has already done the bulk of context assembly. The controller and service are shared beans, so multiple worker threads can call the same objects at once.

```mermaid
sequenceDiagram
    participant Tom as Tomcat
    participant MVC as DispatcherServlet
    participant Map as Handler mapping
    participant Call as Handler adapter
    participant Ctrl as Controller
    Tom->>MVC: Dispatch servlet request
    MVC->>Map: Find handler
    Map-->>MVC: Return handler chain
    MVC->>Call: Invoke handler
    Call->>Ctrl: Call find with ID
    Ctrl-->>Call: Return response entity
    Note over Call: Return-value handling writes to HttpServletResponse
    Call-->>MVC: Return null (response handled)
    MVC-->>Tom: Finish servlet dispatch
```
1. **Tomcat** matches the servlet registration and passes the request and response objects to **DispatcherServlet**.
2. **DispatcherServlet** asks a **Handler mapping** for the handler that matches the request’s HTTP method and path.
3. The **Handler mapping** returns a handler chain containing the matching method and any applicable interceptors, which are callbacks around handler execution.
4. **DispatcherServlet** delegates invocation to the **Handler adapter**. The adapter knows how to call an annotated Java method rather than a servlet method.
5. The **Handler adapter** converts the path segment `42` to a `long` and calls the **Controller**. The controller asks its service for that order.
6. The **Controller** returns a response entity to the **Handler adapter**. The entity carries the status and, for an existing order, the record to write.
7. The **Handler adapter** handles the return value and writes to the servlet response for **DispatcherServlet**. For a JSON response, a message converter uses Jackson to serialize the record.
8. **DispatcherServlet** finishes the dispatch and returns control to **Tomcat**, which handles sending the HTTP response to the client.

The handler mapping for annotated controller methods is `RequestMappingHandlerMapping`. It discovers controller methods and registers their request mappings during initialization. A request is matched against those registered mappings; Spring does not scan your Java packages again to find `/orders/42`. `RequestMappingHandlerAdapter` coordinates argument resolution and return-value handling. The launcher is no longer part of that request path: the same MVC classes perform these jobs in both versions.

### See It Yourself

Set breakpoints in `ConfigurationClassPostProcessor.postProcessBeanDefinitionRegistry`, `AbstractAutowireCapableBeanFactory.doCreateBean`, `ServletWebServerApplicationContext.onRefresh`, and `WebServerStartStopLifecycle.start`. Launch the Boot version in a debugger. The bean creation breakpoint is noisy, so inspect the bean name and watch for `orderController` and `orderService`. Some infrastructure beans are created earlier; the ordering to verify is that the remaining non-lazy application singletons are built before the web-server lifecycle starts the connectors.

Then set a breakpoint in `OrderController.find` and send the `curl` request. Compare its thread and stack with the startup breakpoints. The startup stack leads back to `SpringApplication.run`; the request stack leads back through Spring MVC to Tomcat.

**Key points**
- Bean definitions describe objects; the factory creates and keeps the shared instances.
- Boot creates Tomcat during `onRefresh()` and starts its connectors during `finishRefresh()`.
- Spring MVC registers request mappings at initialization and uses them on server threads at request time.

## Production Concerns and Pitfalls

Boot shortens setup, but fewer lines of setup do not mean fewer decisions. Keep the runtime classpath intentional, make configuration changes at the appropriate level, and recognize when a failure belongs to the HTTP server rather than the Spring container.

```mermaid
flowchart TD
    Symptom["Order endpoint fails"] --> Listen["Application port open?"]
    Listen -->|No| Startup["Check startup failure"]
    Listen -->|Yes| Mapping["Request reaches controller?"]
    Mapping -->|No| Route["Check URL and registration"]
    Mapping -->|Yes| Work["Check service and response"]
```
1. Start with **Order endpoint fails** and check **Application port open?** against the application port you intended to use.
2. If **Application port open?** is **No**, **Check startup failure**. A dependency error can stop refresh, and a port conflict can stop the server from binding.
3. If **Application port open?** is **Yes**, ask **Request reaches controller?**. An open socket alone cannot tell you whether Spring MVC selected your method.
4. If **Request reaches controller?** is **No**, **Check URL and registration**. Test the HTTP method and path, then verify that Spring registered the controller.
5. If **Request reaches controller?** is **Yes**, **Check service and response**. A missing order can correctly produce `404`, while an exception from the service or a failure writing the response indicates a different problem.

### Put the scan root where the application lives

The wrong launcher below compiles. It can also start Tomcat successfully. Its default scan begins at `com.example.launcher`, though, so it does not discover the controller in `com.example.orders`. In an otherwise isolated run, `/orders/42` returns `404` without entering `OrderController.find`. Run this alternative on its own, not as another source for the working launcher.

```java
package com.example.launcher;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication // Scans com.example.launcher, not the sibling orders package.
public class MisplacedOrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(MisplacedOrdersApplication.class, args);
    }
}
```

The simplest fix is the earlier `OrdersApplication`, which already sits in `com.example.orders`. If the launcher must live elsewhere, explicitly identify the package to scan with a class reference. This makes an intentional package boundary visible in code and avoids a package name written as a string.

```java
package com.example.launcher;

import com.example.orders.OrderController;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication(scanBasePackageClasses = OrderController.class) // Scan the orders package.
public class ExplicitScanOrdersApplication {

    public static void main(String[] args) {
        SpringApplication.run(ExplicitScanOrdersApplication.class, args);
    }
}
```

These launcher classes are alternatives. Use one as the entry point for a run. The explicit scan is for finding Spring components; it is not a general instruction for every library that discovers classes.

### Change a setting before replacing infrastructure

Do not copy `@EnableWebMvc` from the manual example into the Boot launcher just to change the port. It selects explicit MVC configuration and causes Boot’s MVC auto-configuration to back off. That changes who owns MVC setup, which is unrelated to where Tomcat listens. Use `server.port` for the port. Take over MVC configuration only when you intend to own it and have tests for the behavior you rely on.

A hard-coded port can also make tests or local processes collide. When that happens, read the startup failure before changing dependencies. You can override the Boot port for one run and verify the endpoint there without editing the JAR:

```bash
java -jar target/orders-0.0.1-SNAPSHOT.jar --server.port=8081
curl -i http://localhost:8081/orders/42
```

### Keep request work and runtime dependencies bounded

The in-memory map is immutable and the controller keeps no mutable request state. That makes this service safe to share between request threads. If you replace the lookup with a blocking call to another service, each slow call occupies a Tomcat worker for longer. With enough concurrent calls, available workers run out and other requests wait or time out. Boot starting the server for you does not change the concurrency cost of synchronous I/O. Set timeouts on outbound calls and measure before increasing worker capacity.

Also review what you add to the runtime classpath. A dependency can enable infrastructure you did not plan to run. For example, adding the JPA starter to this small app can cause startup to attempt database configuration that the in-memory version did not need. Inspect the dependency tree and remove an unnecessary starter before excluding parts of auto-configuration. An exclusion may hide the immediate symptom while leaving a misleading dependency in the build.

```bash
mvn dependency:tree
```

**Key points**
- A listening port does not prove that a controller was registered.
- Use a configuration property for a setting; replace infrastructure only on purpose.
- A synchronous dependency can exhaust request workers regardless of how the server was launched.
- Adding a starter can change what the application attempts to configure at startup.

## What Spring Boot Is NOT

```mermaid
flowchart LR
    Boot["Boot"] --> Spring["Spring Framework"]
    Boot --> Choices["Conditional defaults"]
    Boot --> Launch["Application launch"]
```
1. **Boot** builds on **Spring Framework**; it does not implement a second bean container or MVC request dispatcher.
2. **Boot** supplies **Conditional defaults** when their conditions match; it does not infer application requirements from the name of your starter.
3. **Boot** handles **Application launch** and coordinates server startup; it does not make the running application production-ready by itself.

### Not a replacement for Spring Framework

If Spring cannot supply the `OrderService` constructor argument, the failure is about bean registration and dependency resolution. Boot can report the startup problem, but it cannot decide what your service should be. Learn how the Spring container selects and creates beans; those rules still apply in Boot.

### Not a requirement for using Spring

A library, a small program with a few managed objects, or a deployment with externally managed server infrastructure may not need Boot’s launch model. Use Spring Framework directly when explicit assembly is the smaller choice or when the host already owns startup. For a standalone HTTP service, Boot usually removes repeated work your team would otherwise need to maintain.

### Not an operations policy

An executable JAR gives you a delivery unit. It does not set your availability target, tell an upstream system when to route traffic, or make a downstream call safe under load. Those decisions depend on the service’s real dependencies and workload. Keep the defaults that match your needs and change the ones you can explain and verify.

**Key points**
- Spring concepts remain relevant in every Boot application.
- Spring Framework can be used without Boot.
- Boot starts the service; you still own how it behaves in production.

## Putting It All Together

Choose the smallest assembly model that fits your deployment. For the standalone orders endpoint, use the Boot MVC starter and `OrdersApplication`. Put the launcher at the root of the package you want to scan. Keep `OrderService` focused on finding orders, and keep `OrderController` responsible for the HTTP result.

```mermaid
flowchart TD
    Choose["Choose launcher"] --> Run["Start orders service"]
    Run --> Known["Request order 42"]
    Run --> Missing["Request order 99"]
    Known --> Ok["200 with order JSON"]
    Missing --> NotFound["404 without order"]
```
1. **Choose launcher**: use Boot for managed assembly or the manual launcher for explicit servlet wiring. Run only one on a given port.
2. **Start orders service** with the chosen launcher. It must complete enough startup to bind the port and expose the MVC route.
3. From **Start orders service**, **Request order 42** to verify the successful path from Tomcat through Spring MVC to the service.
4. Also **Request order 99** to verify the application’s behavior for an absent order.
5. **Request order 42** yields **200 with order JSON** because the service finds the record and MVC serializes it.
6. **Request order 99** yields **404 without order** because the controller converts an empty result into a not-found response.

If both launchers produce those results, you have verified the useful boundary: the request contract belongs to the application, Spring Framework supplies the machinery that executes it, and Boot can assemble and start that machinery for you. When that contract stops working, use the boundary to narrow the problem before you change the code.

**Key points**
- Own the endpoint contract regardless of the launcher.
- Let Boot assemble a standalone service unless you have a reason to own the assembly.
- Verify startup, route registration, and application behavior as separate concerns.
