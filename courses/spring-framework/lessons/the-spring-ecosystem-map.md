# The Spring Ecosystem Map

Your warehouse stock checker is a Java class with one useful answer: there are seven units of `sku-42` available. A warehouse screen now needs that answer over HTTP. You know how to look up the number. The question is what you need to add around that lookup.

You search for Spring and find Spring Boot, Spring Framework, Spring Data, and Spring Cloud. The names make them sound like four editions of the same thing. But you need an HTTP endpoint, not a database, a login system, or a second service.

You add one dependency to the build. The application starts an HTTP server, routes a request to your code, and sends back JSON, a text format for structured data. The lookup itself still runs in the same Java class.

Later, the warehouse asks for counts that survive a restart. Now you have a storage problem. You can choose a database integration without replacing the code that handles HTTP, and you can explain why that integration wasn't needed on day one.

**The Spring ecosystem is a family of Java projects in which Spring Framework provides the application foundation, Spring Boot assembles and starts applications, and specialized projects address needs such as data access, security, and distributed systems.**

## Start With the Job, Not the Project Name

Start by separating the code that answers a business question from the code that makes the answer available. Looking up `sku-42` and deciding what “available” means belong to the warehouse application. Accepting an HTTP request, turning the answer into JSON, and sending it back are jobs that many applications share. Spring gives you reusable code for those jobs without needing to know anything about your warehouse.

Spring Framework provides the foundation. Its *application context* manages selected Java objects and gives them the other objects they need. A managed object is called a *bean*. The Framework also provides Spring MVC, its web framework for matching HTTP requests to Java methods and writing responses. Your stock endpoint uses both: the context assembles its objects, and MVC calls the right method when a request arrives.

Spring Boot supplies a way to assemble and run that application. A Boot *starter* is a dependency you declare to bring in a coordinated set of libraries for a particular job. A starter changes the set of libraries available to the running application, called its *runtime classpath*. Boot's *auto-configuration* uses that classpath, your settings, and the beans you have supplied to decide which default infrastructure to configure. The dependency gets the libraries there; auto-configuration makes decisions about using them.

```mermaid
flowchart TD
    A["Stock application"]
    B["Spring Boot"]
    F["Spring Framework"]
    D["Spring Data JPA"]
    S["Spring Security"]
    C["Spring Cloud"]
    A -->|"Starts with"| B
    B -->|"Builds on"| F
    A -->|"Uses APIs from"| F
    A -->|"Optional data access"| D
    A -->|"Optional access rules"| S
    A -->|"Optional service coordination"| C
```
1. **Stock application** starts with **Spring Boot**, which runs the process and selects suitable infrastructure.
2. **Spring Boot** builds on **Spring Framework**. Boot does not replace the Framework's object management or web request handling.
3. **Stock application** uses APIs from **Spring Framework** directly, even when Boot supplies the defaults. The annotations that map the stock URL to Java code are Framework APIs.
4. **Stock application** can add **Spring Data JPA** if it needs repository interfaces, which describe operations for loading and storing objects through Jakarta Persistence, or JPA.
5. **Stock application** can add **Spring Security** when it needs to establish who is making a request and decide whether that caller may access stock data.
6. **Stock application** can add **Spring Cloud** when it has a problem spanning independently deployed services, such as locating another service whose network address can change. These arrows show application choices, not a complete dependency graph.

The project name is not always the dependency name. Spring Framework is a project that publishes separate libraries, called *modules*. `spring-context` supplies the application context, and `spring-webmvc` supplies MVC. MVC depends on both `spring-context` and `spring-web`. By contrast, the Framework's `spring-jdbc` module helps Java code execute database operations over JDBC, Java's database access API. Neither `spring-jdbc` nor its transaction support module, `spring-tx`, requires `spring-context`. The Framework is not one indivisible web runtime.

The same rule applies to the rest of the ecosystem. Spring Batch is useful for jobs such as a nightly catalog import that must track progress and restart after failure. Spring Modulith helps define and verify boundaries between parts of one deployable application. Spring AI provides APIs for using AI models from Java. None belongs in the stock checker just because the company might need it eventually. Each answers a different question.

**Key points**
- Spring Framework owns the application context and MVC; Spring Boot assembles and starts the application.
- A starter brings libraries onto the classpath; auto-configuration decides which defaults to set up.
- Choose specialized projects to meet a requirement, not to complete a stack.

## Build One Small HTTP Service

Give the warehouse screen one operation: `GET /stock/{sku}`. A stock-keeping unit, or SKU, is the identifier for an inventory item. The `{sku}` part of the URL is a *path variable*: MVC passes that part of the requested path to the Java method. The method returns HTTP `200` with the count for a known SKU or `404` for an unknown one. Unknown stock is not the same as a known item with zero available units.

Use Maven 3.9 or later with JDK 25. In `pom.xml`, the Boot parent supplies tested dependency versions and build defaults. The MVC starter is the only application dependency you declare. For this application, it supplies Spring MVC, an embedded Tomcat server, and JSON support. *Embedded* means Tomcat runs inside the Java application process, rather than in a server installation you deploy to separately.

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
    <artifactId>stock-api</artifactId>
    <version>1.0.0-SNAPSHOT</version>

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

Place the Java types under `src/main/java/com/example/stock`, one public class per file. The stock service is plain Java. It uses a fixed map because this lesson is about serving a lookup, not maintaining inventory. `Optional` represents the presence or absence of a stock record without making up a count.

```java
package com.example.stock;

import java.util.Map;
import java.util.Optional;

public final class StockService {
    private final Map<String, Stock> bySku =
            Map.of("sku-42", new Stock("sku-42", 7));

    public Optional<Stock> find(String sku) {
        return Optional.ofNullable(bySku.get(sku));
    }

    public record Stock(String sku, int available) {
    }
}
```

The entry point starts Boot. Its `@Bean` method tells the Framework how to make the stock service: call the method and manage the returned object. Keeping the annotation here means that `StockService` needs no Spring imports.

```java
package com.example.stock;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class StockApplication {
    public static void main(String[] args) {
        SpringApplication.run(StockApplication.class, args);
    }

    @Bean
    StockService stockService() {
        return new StockService();
    }
}
```

A *controller* is an object whose methods handle web requests. The `@RestController` annotation marks this class for that job. The controller declares its dependency on `StockService` in its constructor. This is *constructor injection*: the Framework supplies the service when it constructs the controller. `ResponseEntity` represents the HTTP status, headers, and body; its `of` method produces `200` for a present value and an empty `404` for an absent one.

```java
package com.example.stock;

import com.example.stock.StockService.Stock;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/stock")
public class StockController {
    private final StockService stockService;

    public StockController(StockService stockService) {
        this.stockService = stockService;
    }

    @GetMapping("/{sku}")
    public ResponseEntity<Stock> find(@PathVariable("sku") String sku) {
        return ResponseEntity.of(stockService.find(sku));
    }
}
```

Set the local port in `src/main/resources/application.yml`:

```yaml
spring:
  application:
    name: stock-api
server:
  port: 8081
```

```mermaid
flowchart LR
    R["GET stock request"]
    C["StockController"]
    S["StockService"]
    H["200 with stock JSON"]
    M["404 with no body"]
    R --> C
    C --> S
    S -->|"Returns result to"| C
    C -->|"Stock found"| H
    C -->|"Stock absent"| M
```
1. **GET stock request** reaches **StockController** because the request method and path match its mapping.
2. **StockController** asks **StockService** for the requested SKU; it does not look in the map itself.
3. **StockService** returns the result to **StockController** as an `Optional`, without making an HTTP decision.
4. For a present value, **StockController** chooses **200 with stock JSON**; MVC writes the record as JSON.
5. For an absent value, **StockController** chooses **404 with no body**. It does not return a fabricated stock record.

Start with `mvn spring-boot:run`. From another terminal, make both requests:

```bash
curl -i http://localhost:8081/stock/sku-42
curl -i http://localhost:8081/stock/sku-99
```

For `sku-42`, expect `200` and a body with these fields:

```json
{"sku":"sku-42","available":7}
```

For `sku-99`, expect `404`. Nothing on this path queries a database, calls another service, or checks a user's identity.

**Key points**
- The MVC starter is sufficient for this HTTP application; the stock lookup remains plain Java.
- Constructor injection gives the controller a stock service without making it responsible for creating one.
- The controller owns the difference between a missing item and a successful HTTP response.

## Under the Hood

There are two different paths to understand. During *startup*, Boot and the Framework assemble the objects and prepare the server. During *request handling*, Tomcat and MVC use those objects to answer individual requests. In this example, Spring does not scan the package or construct a stock service each time someone asks for a count.

### Startup: From `run` to an Open Port

`SpringApplication.run(StockApplication.class, args)` starts on the main thread. Boot prepares configuration, including `application.yml`, and recognizes this as a servlet web application from its classpath. A *servlet* is a Java component that a server invokes to handle requests. Boot creates an `AnnotationConfigServletWebServerApplicationContext`, a context that can process annotated configuration and run an embedded servlet server.

```mermaid
sequenceDiagram
    participant B as Boot
    participant C as Context
    participant F as BeanFactory
    participant T as Tomcat
    B->>C: Create and refresh
    C->>F: Register bean definitions
    C->>T: Create server with port closed
    C->>F: Build remaining eager beans
    C->>T: Start accepting HTTP
```
1. **Boot** creates **Context** and calls `refresh()`, the Framework operation that prepares the context for use. This context extends `GenericApplicationContext`, which constructs its `DefaultListableBeanFactory` in its constructor. When refresh calls `obtainFreshBeanFactory()`, it gets that existing factory; it does not create a second one.
2. **Context** runs configuration processing, which registers bean definitions in **BeanFactory**. A *bean definition* is a named recipe for creating a managed object. At this point, registering a recipe does not mean the application object already exists.
3. **Context** creates the embedded web server in `ServletWebServerApplicationContext.onRefresh()`. Boot initializes **Tomcat** but removes its connectors at this stage. A *connector* handles the network side of HTTP, including listening on a port. The configured port is not open for requests yet.
4. **Context** calls `finishBeanFactoryInitialization()`, which asks **BeanFactory** to finish creating the remaining eager singletons. A *singleton* here means one shared object per bean definition in this context. *Eager* means the object is normally created during startup instead of waiting for the first request.
5. **Context** reaches `finishRefresh()`. The context's lifecycle processor starts `WebServerStartStopLifecycle`, which starts the web server. **Tomcat** can now open the port and accept HTTP requests.

The definition step explains why one application annotation does several jobs. `@SpringBootApplication` identifies the starting configuration, enables auto-configuration, and enables component scanning. *Component scanning* searches packages for classes marked as candidates for management. Starting from `com.example.stock`, `ClassPathBeanDefinitionScanner` finds `StockController` and registers its definition. `ConfigurationClassBeanDefinitionReader` handles configuration classes and `@Bean` methods, including the method that supplies `StockService`.

Auto-configuration uses the same configuration machinery rather than a separate object factory. `AutoConfigurationImportSelector` gathers candidate configuration class names from `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` resources on the classpath. Conditions govern which configuration and bean definitions apply. For example, a configuration can require a library class to be present or a bean of a particular type to be absent. This is how Boot can supply infrastructure for the ordinary case without taking away your ability to provide a replacement.

Inside the factory, definitions are kept by name separately from initialized singleton instances. `AbstractAutowireCapableBeanFactory` contains `createBean()` and `doCreateBean()`, the methods that drive bean creation. When the factory needs to construct `StockController`, it resolves the constructor parameter to the `StockService` bean. If that bean does not already exist, the factory invokes the `stockService()` factory method first. The controller receives the resulting object, not a definition or a class name. Its next request will use the same object.

Some infrastructure can be created before the factory finishes its eager singleton pass; the pass completes the work that remains. What matters for a missing dependency in this example is that a controller that cannot be constructed fails startup. Tomcat's creation during refresh is not evidence that clients can already reach the application.

### Request Time: From the Socket to JSON

MVC builds a registry of controller mappings during initialization. The registry connects a condition such as “`GET` with path `/stock/{sku}`” to a Java method and its controller. The mapping is reusable; the value extracted for `sku` belongs to one request. Here is the successful path after the port opens.

```mermaid
sequenceDiagram
    participant T as Tomcat
    participant M as Spring MVC
    participant C as StockController
    participant S as StockService
    participant J as Jackson
    T->>M: Dispatch GET
    M->>M: Match route and bind SKU
    M->>C: Call find with SKU
    C->>S: Look up SKU
    S-->>C: Return stock result
    C-->>M: Return response entity
    M->>J: Encode stock body
    J-->>M: Finish writing JSON
    M-->>T: Finish dispatch
```
1. **Tomcat** receives the HTTP request and dispatches it to **Spring MVC**'s `DispatcherServlet`, the servlet that coordinates MVC request handling.
2. **Spring MVC** uses `RequestMappingHandlerMapping` to find the mapped method. `RequestMappingHandlerAdapter` manages the call, and `PathVariableMethodArgumentResolver` supplies the matched value `sku-42` as its argument.
3. **Spring MVC** invokes `find` on the existing **StockController** bean. It does not construct a new controller for this request.
4. **StockController** calls **StockService** with `sku-42`, passing an ordinary Java string rather than an HTTP request object.
5. **StockService** reads the map and returns a present `Optional` to **StockController**.
6. **StockController** returns a `ResponseEntity` to **Spring MVC**. Its status is `200`, and its body is the Java record, not a string of JSON.
7. **Spring MVC** processes the entity with `HttpEntityMethodProcessor`, which applies the HTTP status and uses an `HttpMessageConverter` to write the body. For the JSON response, the converter delegates encoding to **Jackson**, the JSON library.
8. **Jackson** finishes writing JSON to the response through the converter, and control returns to **Spring MVC**.
9. **Spring MVC** finishes dispatch and returns control to **Tomcat**, which handles sending the HTTP response to the client.

For a missing SKU, the entity has status `404` and no body to send to Jackson. That is different from MVC being unable to find a handler at all. In the first case, the controller ran and reported a missing item; in the second, the controller was never invoked.

This endpoint is synchronous: an ordinary Tomcat request-processing thread runs the MVC dispatch and the service call without handing the lookup off to a background worker. Multiple requests can use the same controller and service instances concurrently. The fixed map and its values are immutable, so reads do not change shared state. Replacing the map with an ordinary mutable map would change that safety property without changing any Spring annotation.

### See It Yourself

Add these settings to the existing `application.yml` while experimenting. Boot's debug output includes a condition evaluation report showing why automatic configurations matched or did not match. The MVC trace logging lets you inspect request mappings, including the stock route.

```yaml
debug: true
logging:
  level:
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
```

With a debugger, set breakpoints in `ServletWebServerApplicationContext.onRefresh()` and `WebServerStartStopLifecycle.start()`. Compare the call stacks: server creation happens during `onRefresh()`, while server start happens during `finishRefresh()`. Continue startup, then send the stock request with a breakpoint in `DispatcherServlet.doDispatch()`. You can see the request thread and step from handler lookup into the controller. Remove the trace setting afterward; it is useful for a focused investigation, not a default logging level.

**Key points**
- Startup registers definitions, creates shared objects, and opens the HTTP port during `finishRefresh()`.
- Tomcat handles HTTP connections; MVC maps requests to methods; Jackson encodes response bodies.
- A synchronous request reuses the configured objects and occupies its request thread while processing.

## Keep the Runtime Small in Production

Two changes to a dependency list can look harmless in code review: adding an integration before anyone uses it, and overriding a library version to get a specific fix. Both can change how the application starts. Treat a runtime dependency change as an operational change, not just a build edit.

### Add a Starter When You Need Its Capability

Suppose a teammate anticipates a storage migration and adds this fragment to `pom.xml` while the lookup still uses the map:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-jpa</artifactId> <!-- Adds database infrastructure before it is needed. -->
</dependency>
```

The starter can make Boot attempt to set up a `DataSource`, the Java interface through which application code obtains database connections. With no configured database URL, no embedded database available, and no application-supplied `DataSource`, startup can fail even though `StockService` never asks for a connection. The right dependency list for the map-backed service remains the one in the sample: MVC only.

```mermaid
flowchart TD
    D["Data JPA starter"]
    S["Data-source setup"]
    F["Startup failure"]
    P["Connection pool"]
    W["Requests wait for a connection"]
    D --> S
    S -->|"No usable connection configuration"| F
    S -->|"Database configured for pooling"| P
    P -->|"All connections busy"| W
```
1. **Data JPA starter** brings in libraries that can cause Boot to attempt **Data-source setup**, even if the stock code hasn't changed.
2. **Data-source setup** can lead to **Startup failure** when Boot cannot configure a usable database connection and you have provided no alternative.
3. With settings for a reachable database and a pooling implementation, **Data-source setup** can establish a **Connection pool**, which lends and reuses a bounded set of connections.
4. When **Connection pool** has no free connection, **Requests wait for a connection** if their code needs one. A wait can end in a timeout rather than a stock result.

If durable storage becomes a requirement, choose how the application will access it. For one direct query, using SQL, the language for querying a relational database, through Framework JDBC support may be enough. If the application needs to manage mapped objects and benefit from generated repository implementations, Spring Data JPA is a candidate. JPA defines the persistence API; Hibernate ORM implements it in the usual Boot JPA setup; PostgreSQL stores and queries the data. These layers can fail for different reasons.

If you choose JPA with PostgreSQL, add the starter **and** the database driver. The driver implements the database-specific part of JDBC. These are additions to the HTTP build, not replacements for MVC:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-data-jpa</artifactId> <!-- Add when the application adopts JPA. -->
</dependency>
<dependency>
    <groupId>org.postgresql</groupId>
    <artifactId>postgresql</artifactId>
    <scope>runtime</scope>
</dependency>
```

Configure the connection in `application.yml`, with deployment values supplied through environment variables:

```yaml
spring:
  datasource:
    url: ${STOCK_DB_URL}
    username: ${STOCK_DB_USER}
    password: ${STOCK_DB_PASSWORD}
```

This prepares a connection, not a database-backed stock feature. You still need a reachable database, a schema, and code that reads it instead of the map. Under load, the new lookup can spend most of its time waiting for a connection or a query. Check connection acquisition time separately from query time before raising pool limits. More concurrent HTTP requests do not make PostgreSQL finish the same work faster.

### Keep Related Library Versions Aligned

A project version is not an ecosystem version. Boot `4.2.0` and Framework `7.1` use separate numbering. In the sample, Boot's Maven parent manages the coordinated versions. A *bill of materials*, or BOM, is dependency management you can import when using a different parent. For Boot, that BOM is `org.springframework.boot:spring-boot-dependencies`. Importing it supplies version rules; it does not add dependencies by itself.

Do not add a direct dependency like this alongside the starter:

```xml
<dependency>
    <groupId>org.springframework</groupId>
    <artifactId>spring-webmvc</artifactId>
    <version>6.2.0</version> <!-- Wrong: overrides one module in the Boot-managed stack. -->
</dependency>
```

That can leave MVC compiled against a different generation of Framework classes than the ones loaded at runtime. The build can appear healthy until the application executes a path that calls an incompatible method. For this service, remove the override and declare only the managed starter:

```xml
<dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-webmvc</artifactId> <!-- Use the versions selected by the Boot parent. -->
</dependency>
```

Use Maven's dependency tree to inspect what was actually selected, including modules that arrived through other dependencies:

```bash
mvn dependency:tree '-Dincludes=org.springframework:*,org.springframework.boot:*'
```

Projects outside Boot's managed set can publish their own compatibility guidance. Spring Cloud, for example, groups coordinated project releases into a *release train*. Check the train's supported Boot versions before importing its BOM. Separate version numbers are not evidence that two releases are incompatible, or that they work together.

**Key points**
- Adding a starter can change startup even when no application method calls its APIs.
- A working database integration needs connection settings, a running database, and application code that uses it.
- Keep Framework modules aligned with the Boot-managed set and inspect the resolved dependency graph.

## What the Spring Ecosystem Is NOT

### A Requirement to Use Boot

You can use the Framework without Boot. The following one-shot example registers the same `StockService` with a Framework application context. It is not an alternative HTTP entry point: it demonstrates what the context supplies on its own. The `try` statement closes the context after the lookup.

```java
package com.example.stock;

import java.util.Optional;

import com.example.stock.StockService.Stock;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class FrameworkOnlyStock {
    public Optional<Stock> findOnce(String sku) {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.registerBean(StockService.class);
            context.refresh();
            return context.getBean(StockService.class).find(sku);
        }
    }
}
```

```mermaid
flowchart LR
    R["FrameworkOnlyStock"]
    C["AnnotationConfigApplicationContext"]
    S["StockService"]
    R -->|"Registers and refreshes"| C
    C -->|"Creates and supplies"| S
```
1. **FrameworkOnlyStock** registers `StockService` with **AnnotationConfigApplicationContext** so the context knows which type to manage.
2. **FrameworkOnlyStock** explicitly refreshes **AnnotationConfigApplicationContext**, which creates **StockService**. It does not call `SpringApplication.run()` or enable Boot auto-configuration.
3. **AnnotationConfigApplicationContext** supplies **StockService** when **FrameworkOnlyStock** calls `getBean()`. The caller uses that object for the lookup and closes the context. No HTTP server is started by these operations.

Do not create a context per request. The method is a one-shot demonstration, not a service design. For one plain object with no dependencies, `new StockService()` is simpler still. A context earns its place when someone needs to assemble and manage a set of cooperating objects.

### An Operations Team Inside a Dependency

Embedded Tomcat can run with your process. A PostgreSQL server is a separate system, not something created by putting a JDBC driver into that process. The database still needs administration, recoverable backups, and capacity for its workload. Likewise, adding Spring Security gives you tools to enforce access rules; it does not decide which warehouse employees are allowed to read stock or which system establishes their identity.

The boundary matters during an incident. When the process is running but a database query times out, there are at least two systems to inspect. When a login rule denies access, the fix may be a policy change rather than a dependency update.

### A Prescribed Deployment Shape

One application can contain catalog, stock, and receiving code without making three network calls to assemble one screen. Separate deployable services introduce network failures, independent release schedules, and the need to trace requests across processes. Those costs can be worth paying when parts need independent ownership or scaling, but a starter does not make the trade-off for you.

If your immediate problem is that stock code reaches directly into receiving internals, start by fixing the boundary in Java. Spring Modulith can help verify boundaries in a single application. Spring Cloud addresses a different problem: coordination once you actually have a distributed system.

**Key points**
- Spring Framework works without Boot, and plain Java works without a Spring context.
- Library support does not provision external systems or supply business policy.
- Choose deployment boundaries for operational reasons, not because a Spring project exists.

## Putting It All Together

Return to the warehouse screen. If product asks to distinguish zero available units from a missing SKU, the current design has somewhere to express that difference: the stock result and its HTTP mapping. If product instead asks for edits to survive restarts and be visible from two running copies of the application, the fixed map cannot meet the requirement. That is a reason to choose shared storage, not to rewrite the request mapping.

```mermaid
flowchart TD
    R["New stock requirement"]
    Q["Need a new capability"]
    J["Change existing application code"]
    O["Choose the project that owns the capability"]
    V["Verify the affected boundary"]
    R --> Q
    Q -->|"No"| J
    Q -->|"Yes"| O
    J --> V
    O --> V
```
1. **New stock requirement** leads to **Need a new capability**: ask what the existing application cannot do, rather than what technologies the team could install.
2. If the answer is no, **Change existing application code**. A new business rule may need only a different Java result or controller response.
3. If the answer is yes, **Choose the project that owns the capability**. Persistence, access control, and coordination between services are different jobs.
4. From **Change existing application code**, **Verify the affected boundary** by checking the business result and, if it changed, its HTTP representation.
5. From **Choose the project that owns the capability**, **Verify the affected boundary** by checking the new integration as well as the existing behavior. For storage, verify that restarting the process does not lose an updated count.

Use the same map when something fails. If the client cannot connect to the configured port, inspect startup and server listening before debugging the controller. If MVC receives the request but never enters `StockController.find`, inspect route matching. If that method runs and returns `404`, inspect the service's result for that SKU. One symptom can look like another from the screen; the path through the application tells you where to look next.

The useful skill is not memorizing every Spring project. It is being able to say, “This is an HTTP mapping problem,” “This is a startup configuration problem,” or “This is a stock-data problem,” and then follow the right part of the system. The smallest stock service already gives you all three boundaries to practice on.

**Key points**
- Add a Spring project only when you can name the capability it supplies.
- Trace failures to the owning layer before changing dependencies or configuration.
- Keep the business code separate so a new integration need not replace the application around it.
