# Component Scanning and Stereotypes

Your order API needs three objects: one to handle an HTTP request, one to decide what to do with it, and one to read an order from PostgreSQL. You can register each object in a Spring configuration class. That works, but every new feature means editing both the feature and the list of objects Spring should manage.

Then a teammate adds a returns endpoint. It has the right URL and compiles, but requests get a 404. The team has moved to automatic discovery, and the new class lives outside the package Spring searches. The web annotation was correct; Spring never found the class.

You move the feature under the application’s root package. Now Spring finds it at startup, connects it to its dependencies, and makes its endpoint available. When you read the source, the annotations tell you which class handles HTTP, which owns the business operation, and which talks to the database.

The important distinction is that finding a class is not the same as creating an object from it or giving that object a job. Once you can tell those stages apart, you can diagnose a missing endpoint without guessing.

**Component scanning is Spring’s startup process for finding eligible classes under configured Java packages and registering the instructions it will use to create and manage their objects.**

## The Search Boundary

An object managed by Spring is called a *bean*. The `ApplicationContext` is the container you start to configure and use those beans. It keeps a registry of *bean definitions*: instructions that describe beans, not the objects themselves. Component scanning adds definitions to that registry without you writing a `@Bean` factory method for every class.

A *base package* is the starting point for the search. If your base package is `com.example.orders`, Spring searches classes in that package and its subpackages, such as `com.example.orders.web` and `com.example.orders.data`. It does not search the parent `com.example` or the sibling `com.example.returns` just because those classes are on the same classpath. The *classpath* is the set of directories and libraries available to the application; the base package limits which parts of it Spring searches.

In a typical Spring Boot application, `@SpringBootApplication` enables component scanning from the package of the class that bears the annotation. Put that class in `com.example.orders`, above the feature packages you want it to discover. The directory containing the source file is not what determines the boundary. The declared Java package determines where the compiled class is found.

```mermaid
flowchart TD
    A["Scan root: com.example.orders"] --> B["Same package: order service"]
    A --> C["Subpackage: com.example.orders.web"]
    A --> D["Outside boundary: com.example.returns"]
    C --> E["Nested subpackage: com.example.orders.web.admin"]
```

1. `Scan root: com.example.orders` sets the base package; Spring starts at that package’s path on the classpath.
2. `Same package: order service` is in scope. A class does not need to live in a subpackage to be considered.
3. `Subpackage: com.example.orders.web` is in scope. Spring searches below the root as part of the same scan.
4. `Outside boundary: com.example.returns` shows where the search stops. Spring does not visit that sibling package unless you configure another scan root.
5. `Nested subpackage: com.example.orders.web.admin` is also in scope. Subpackage discovery is recursive, not limited to one level.

Being in scope makes a class discoverable, not eligible. A *stereotype* is an annotation that marks a class as a Spring component and may also describe its role. `@Component` is the general-purpose choice. `@Service`, `@Repository`, and `@Controller` are themselves annotated with `@Component`. An annotation placed on another annotation is called a *meta-annotation*. That relationship lets Spring recognize all three as component markers without needing a separate scanner for each one.

Plain Spring uses the same mechanism. If you are not using Boot, supply a configuration class to your context and put `@ComponentScan` on that class. Without an explicit base package, it scans from the package of the class declaring it. In the Boot example that follows, you do not need an additional `@ComponentScan`: `@SpringBootApplication` already supplies one.

**Key points**
- The base package includes itself and its subpackages, not its parents or siblings.
- The classpath tells Spring where it can look; the scan root tells it where to look.
- A stereotype makes a class eligible for discovery; a bean definition records how Spring should manage it.

## Build an Order Lookup

Build one endpoint that answers `GET /orders/42` with the order’s ID and status. An endpoint is the application code that handles a particular HTTP method and path. For this example, use `spring-boot-starter-webmvc`, `spring-boot-starter-jdbc`, and the PostgreSQL driver, `org.postgresql:postgresql`. The JDBC starter supplies the database access support used here. No JPA setup is needed.

Place the entry point in `com.example.orders`. The `main` method starts Boot; the annotation makes that class the source of configuration and establishes the default scan root.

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

Use a Java record for the result. A record is a Java type for carrying a fixed set of values. `OrderSummary` is not a component: each database result produces its own summary, so there is no reason for Spring to hold one as a bean.

```java
package com.example.orders;

public record OrderSummary(long id, String status) {
}
```

Use `@Repository` for the object that reads stored data. Here `JdbcClient` is Spring’s interface for writing and executing JDBC statements. The repository accepts it in its constructor rather than creating a database client itself. Boot supplies the configured `JdbcClient` when the JDBC configuration is in place.

```java
package com.example.orders.data;

import com.example.orders.OrderSummary;
import java.util.Optional;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

@Repository
public class OrderRepository {
    private final JdbcClient jdbcClient;

    public OrderRepository(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    public Optional<OrderSummary> findById(long orderId) {
        return jdbcClient.sql("""
                select id, status
                from customer_order
                where id = :orderId
                """)
                .param("orderId", orderId)
                .query((row, rowNumber) ->
                        new OrderSummary(row.getLong("id"), row.getString("status")))
                .optional();
    }
}
```

Use `@Service` for the object that owns the order lookup. Right now it only delegates. The useful separation is that callers ask it to find an order without knowing the SQL or how the HTTP response is made. `@Service` names that role; it does not start a transaction or introduce retries.

```java
package com.example.orders;

import com.example.orders.data.OrderRepository;
import java.util.Optional;
import org.springframework.stereotype.Service;

@Service
public class OrderQueryService {
    private final OrderRepository orders;

    public OrderQueryService(OrderRepository orders) {
        this.orders = orders;
    }

    public Optional<OrderSummary> findOrder(long orderId) {
        return orders.findById(orderId);
    }
}
```

Use `@RestController` for an HTTP controller whose return values represent response bodies. It combines `@Controller` and `@ResponseBody`. `@Controller` identifies a Spring MVC handler type; `@ResponseBody` tells MVC to write applicable return values to the body rather than interpret them as instructions for rendering a view. A view is a component that renders a page or other representation, often from a template. This endpoint returns a `ResponseEntity` so it can specify the status as well as the body. MVC handles `ResponseEntity` as a full HTTP response even without `@ResponseBody`; the class-level annotation makes the intended behavior clear for methods that return ordinary objects as well.

```java
package com.example.orders.web;

import com.example.orders.OrderQueryService;
import com.example.orders.OrderSummary;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {
    private final OrderQueryService orders;

    public OrderController(OrderQueryService orders) {
        this.orders = orders;
    }

    @GetMapping("/orders/{id}")
    public ResponseEntity<OrderSummary> getOrder(@PathVariable("id") long orderId) {
        return ResponseEntity.of(orders.findOrder(orderId));
    }
}
```

Each component has one constructor, so no injection annotation is required on it. *Constructor injection* means Spring finds the required bean and passes it as a constructor argument. That is how the controller gets its service, and how the service gets its repository. It is a later step than scanning: the scanner does not call any of those constructors.

For a local run, set `ORDERS_DB_USER` and `ORDERS_DB_PASSWORD` for a PostgreSQL database named `orders`. Put the connection settings in `src/main/resources/application.yml`. Run the SQL against that database before calling the endpoint.

```yaml
spring:
  datasource:
    url: jdbc:postgresql://localhost:5432/orders
    username: ${ORDERS_DB_USER}
    password: ${ORDERS_DB_PASSWORD}
```

```sql
create table if not exists customer_order (
    id bigint primary key,
    status text not null
);

insert into customer_order (id, status)
values (42, 'SHIPPED')
on conflict (id) do nothing;
```

```bash
curl -i http://localhost:8080/orders/42
curl -i http://localhost:8080/orders/43
```

The first call returns `200 OK` with a JSON body containing `id: 42` and `status: "SHIPPED"` in the JSON representation. The second returns `404 Not Found` if you have not inserted order `43`. That second 404 means the endpoint handled the request and found no row. A 404 caused by a missing controller means the endpoint was never registered. The HTTP status alone does not distinguish the two.

```mermaid
flowchart LR
    A["GET /orders/42"] --> B["OrderController"]
    B --> C["OrderQueryService"]
    C --> D["OrderRepository"]
    D --> E["PostgreSQL"]
    B --> F["200 with JSON"]
    B --> G["404 with no body"]
```

1. `GET /orders/42` matches the route registered for `OrderController`; MVC passes the path value `42` to its method.
2. `OrderController` calls `OrderQueryService`. The controller deals with HTTP, not SQL.
3. `OrderQueryService` calls `OrderRepository` to look up the order. The service can add business decisions later without changing the HTTP mapping.
4. `OrderRepository` uses `JdbcClient` to query `PostgreSQL` by primary key. It returns a summary if there is a row and an empty `Optional` if there is not.
5. `OrderController` converts those two results into `200 with JSON` or `404 with no body`. A database failure is neither result and is not converted into “not found.”

**Key points**
- Use `@Component` for a generic Spring-managed object and a role-specific stereotype where it fits.
- `@Service` describes intent; it does not add transaction or retry behavior.
- `@Controller` is recognized by MVC; `@RestController` also supplies response-body semantics.
- Data returned by a bean does not need to be a bean itself.

## Under the Hood

Start with the line `@SpringBootApplication`. When `SpringApplication.run` starts the context, Boot registers `OrdersApplication` as a source of configuration. In this example Boot uses a servlet application context. Its `DefaultListableBeanFactory`, which is both a definition registry and a factory for bean objects, already exists before the refresh begins. The refresh is the sequence that processes configuration, builds the managed objects, and starts the application.

During refresh, Spring invokes registered *bean factory post-processors*: startup extensions that can inspect or change definitions before ordinary application beans are created. `ConfigurationClassPostProcessor` is the one that processes Java configuration. It uses `ConfigurationClassParser`, which finds the component scan declared through `@SpringBootApplication`. The parser delegates the scan declaration to `ComponentScanAnnotationParser`, which sets up a `ClassPathBeanDefinitionScanner` with the base packages and filters.

```mermaid
sequenceDiagram
    participant App as Context
    participant Config as Config
    participant Scan as Scanner
    participant Meta as Metadata
    participant Factory as Factory
    App->>Config: Process configuration
    Config->>Scan: Scan com.example.orders
    Scan->>Meta: Read candidate class metadata
    Meta-->>Scan: Return annotations and type info
    Scan->>Factory: Register scanned definitions
    Scan-->>Config: Return discovered candidates
    App->>Factory: Create non-lazy singletons
    Factory-->>App: Managed beans ready
```

1. `Context` asks `Config` to process configuration during refresh. `Config` represents the post-processor and its parsers, which interpret `@SpringBootApplication` and its component scan before ordinary beans are constructed.
2. `Config` asks `Scanner` to scan `com.example.orders`, because no different base package was configured.
3. `Scanner` asks `Metadata` for class information. On the ordinary classpath scan path, it resolves the package to resources and reads metadata from compiled `.class` files.
4. `Metadata` returns annotations and type information. This allows `Scanner` to decide whether a class is eligible without constructing an object or normally loading the candidate class just to inspect it.
5. `Scanner` registers accepted definitions in `Factory`, where later lookups can find the definitions by name.
6. `Scanner` returns the discovered candidates to `Config`. The configuration parser can examine those classes for further configuration, including classes that declare `@Bean` methods.
7. After configuration processing and the intervening refresh work, `Context` asks `Factory` to create non-lazy singletons. A singleton here is one shared bean instance for its definition in this container; non-lazy means Spring normally creates it during startup instead of waiting for its first use.
8. `Factory` returns control to `Context` once those objects are ready. The definitions remain in the registry, and the created singleton objects are available for reuse.

### From Package to Definition

In the ordinary resource-based scan, Spring translates `com.example.orders` into `com/example/orders` and searches for `.class` resources below it, including nested directories. `PathMatchingResourcePatternResolver` handles that resource lookup. The scanner can find matching resources in directories or libraries visible to the class loader. This is why “in the right package” is not by itself a guarantee that a class belongs to your application: a library can contribute classes under that prefix too.

The scanner uses a `MetadataReader` to inspect annotations and basic class structure. The default include filter recognizes `@Component`, including its use as a meta-annotation. A package root answers *where*, and a filter answers *which classes*. Spring also checks whether a matched type is suitable as a component. Your concrete, top-level classes are ordinary candidates. An annotated interface is not an ordinary scanned component that Spring can instantiate.

For `OrderQueryService`, `AnnotationBeanNameGenerator` produces the default name `orderQueryService`. The scanner checks whether the name can be registered and registers the definition itself. `ConfigurationClassBeanDefinitionReader` is not what registers ordinary scanned components. It handles configuration definitions such as those for `@Bean` methods once the parser has identified them.

### From Definition to Object

At the end of bean-factory initialization, `DefaultListableBeanFactory` pre-instantiates non-lazy singletons. When it needs to create `OrderController`, the bean creation work goes through `AbstractAutowireCapableBeanFactory`, where `createBean` and `doCreateBean` live. Spring resolves the constructor’s `OrderQueryService` argument by type. If the service has not been created yet, Spring resolves its dependency and creates what is needed first. It reuses singletons that already exist. The order in which files were discovered is not the dependency order.

The definition registry is keyed by bean name. The singleton registry holds the actual shared objects, also by name. Keeping those separate lets Spring analyze declarations and resolve dependencies before it calls your constructors. It also explains how a definition can exist before its object does, such as when you configure a bean for lazy creation.

In this application, the scan and default eager creation run as startup work on the thread refreshing the context. They are not tasks an HTTP request runs. Spring MVC’s `RequestMappingHandlerMapping` inspects registered handler types and records their route mappings during its initialization. Boot starts the embedded web server’s request listeners later in the refresh, after non-lazy singleton creation. Once requests arrive, server request threads use the mapped controller and its injected dependencies. They do not repeat the package scan or construct a new controller for each request.

### See It Yourself

Add these entries to the same `application.yml` for a local run. The scanner logger lets you watch candidate discovery. The MVC logger lets you inspect route registration independently. Search the startup log for `OrderController` and `/orders/{id}`. A detected class and a registered route answer different questions.

```yaml
logging:
  level:
    org.springframework.context.annotation.ClassPathBeanDefinitionScanner: TRACE
    org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping: TRACE
```

If you have a debugger, set breakpoints in `ClassPathBeanDefinitionScanner.doScan` and the `OrderController` constructor. The scan breakpoint fires first. Then call `GET /orders/42` after startup: a breakpoint in `getOrder` fires, but neither the scan nor the singleton constructor runs again for that request. Turn off the trace logs when you are done; you do not need that volume in normal operation.

**Key points**
- Metadata inspection and definition registration happen before ordinary bean creation.
- `ClassPathBeanDefinitionScanner` registers scanned components; configuration reading handles `@Bean` methods.
- Constructor dependencies determine which objects must be available first.
- MVC route registration and HTTP dispatch are separate from component discovery.

## Keep the Scan Intentional

A misplaced bean often fails in one of two ways. If the controller is discovered but the service is not, the controller’s required constructor dependency is missing and startup fails. If the controller itself is outside the scan and nothing depends on it, the application can start normally without the route. In both cases, confirm the scan boundary before adding annotations or changing the endpoint path.

```mermaid
flowchart TD
    A["Expected component is missing"] --> B["Check declared package"]
    B -->|"Outside scan root"| C["Move class or add a narrow root"]
    B -->|"Inside scan root"| D["Check stereotype and filters"]
    D -->|"Not eligible"| E["Mark or register it explicitly"]
    D -->|"Eligible"| F["Check bean creation or route mapping"]
```

1. `Expected component is missing` is the symptom. Start by checking whether Spring could have discovered the class at all.
2. `Check declared package` means compare the class’s Java package with the configured roots, including any roots supplied explicitly.
3. `Outside scan root` leads to `Move class or add a narrow root`. Move a class that belongs to the application into its package tree; add another root only when that package is intentionally part of the application.
4. `Inside scan root` leads to `Check stereotype and filters`. A class can be in the right place but lack a recognized marker or be excluded by a filter.
5. `Not eligible` leads to `Mark or register it explicitly`. Use a stereotype for an owned component or a `@Bean` method when you want to supply an object explicitly.
6. `Eligible` leads to `Check bean creation or route mapping`. A name collision, an unresolved dependency, or an absent MVC mapping is a different failure from being outside the search.

A tempting fix for a missing component is to scan a shared organization-wide package. The first alternative below is deliberately too broad for the order API. The second names the intended scan roots by their classes, so a package move is visible as a code change rather than leaving a stale string. Treat these as alternative entry points, not additional application classes to put on the same classpath as the main example.

```java
package com.example.launcher;

import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication(scanBasePackages = "com.example") // Also scans unrelated siblings.
public class BroadOrdersConfiguration {
}
```

```java
package com.example.launcher;

import com.example.orders.OrderQueryService;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication(scanBasePackageClasses = OrderQueryService.class) // Scans com.example.orders.
public class TargetedOrdersConfiguration {
}
```

The narrow option uses `OrderQueryService` because it is in the root of the order feature, not in `data` or `web`. For a larger project, an empty marker interface in the intended root avoids tying that boundary to a service’s name. For a single application, keeping the entry point in `com.example.orders` is simpler than either alternative. If you only need one external object, explicitly registering it is often better than including its entire package.

A broad scan has a startup cost: more resources to inspect, and potentially more definitions and beans to register and create. It can also find two classes with the same default bean name, for example two `OrderController` classes in different packages. Distinct package names do not make those default bean names distinct. Resolve accidental inclusion at the scan boundary rather than renaming a class you never meant to load.

The greater production risk is what the extra components do. A discovered singleton may open a client or create a connection pool during initialization. If it fails, a deployment can fail to start. If it succeeds, each replica may now hold resources it never needed. Under traffic, actual database calls or shared mutable state in a singleton are runtime concerns; package scanning itself does not run per request. Keep request-specific data in local variables, not controller or service fields.

**Key points**
- A missing required dependency usually fails startup; a missing unreferenced controller can leave only a missing route.
- Keep roots narrow and use a type-based root when you need to name another package.
- A broad scan can cause name conflicts or start infrastructure you did not intend to include.

## What Component Scanning Is NOT

### A Search for Every Class Spring Might Need

Component scanning looks for eligible *component classes*. It does not make `OrderSummary` a bean, and `new OrderSummary(...)` is a normal constructor call. Likewise, the component scan is not what discovers JPA entity mappings or generates Spring Data repository implementations. Those are separate mechanisms with their own search rules. Changing `scanBasePackages` on `@SpringBootApplication` does not change the search roots for entities or Spring Data repositories.

### An HTTP Mapping by Itself

`@Component` can make a class a bean, but it does not identify that type as a Spring MVC controller. In the wrong alternative below, the method looks like the real endpoint but MVC does not register it as a handler. The right version is `OrderController`: it uses `@RestController` to identify the handler type and `@GetMapping` to identify the method and path. If you want page rendering instead, use `@Controller` with methods that return views. A string returned from a `@RestController` is normally body content, not a view name.

```java
package com.example.orders.web;

import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.GetMapping;

@Component // Scanned as a bean, but not recognized as an MVC controller.
public class UnmappedOrderStatus {
    @GetMapping("/orders/status")
    public String status() {
        return "available";
    }
}
```

### A Catch-All for Repository Errors

`@Repository` makes a data access class eligible for Spring’s persistence exception translation. *Exception translation* means converting a persistence provider’s failure into Spring’s `DataAccessException` hierarchy so calling code can work with a common set of database error types. The annotation does not translate exceptions on its own. One mechanism uses `PersistenceExceptionTranslationPostProcessor` to add a *proxy*, an object that intercepts calls to the repository. When a suitable `PersistenceExceptionTranslator` recognizes a provider exception from an intercepted call, it can return the corresponding Spring exception. An unrelated application error is not a persistence failure just because it was thrown in a repository.

```mermaid
flowchart TD
    A["Repository call through proxy"] --> B["Runtime failure reaches advice"]
    B -->|"Translator recognizes it"| C["Spring data access exception"]
    B -->|"No translator recognizes it"| D["Original exception"]
```

1. `Repository call through proxy` assumes the translation post-processor and a suitable translator are configured. A call on an object you created with `new` does not go through that Spring proxy.
2. `Runtime failure reaches advice` means the intercepted repository method threw an exception. *Advice* is code the proxy can run around the method call. The diagram follows the case where the advice attempts translation, not a successful call.
3. `Translator recognizes it` leads to `Spring data access exception`. The translator maps a recognized provider failure to a type in Spring’s data access hierarchy.
4. `No translator recognizes it` leads to `Original exception`. Translation does not convert a programming error or business rejection into a database error.

In the order example, `JdbcClient` uses Spring JDBC, which translates JDBC `SQLException`s during statement execution. It does not need a repository proxy to turn those SQL failures into Spring data access exceptions. Keep `@Repository` because it describes the object’s job. Do not bury database failures inside the “order not found” case. The next class is a wrong replacement for `OrderQueryService`, not a component to add alongside it. In the right version, the empty result comes from a successful query with no row, and a database exception remains a failure.

```java
package com.example.orders;

import com.example.orders.data.OrderRepository;
import java.util.Optional;
import org.springframework.dao.DataAccessException;

public class FailureMaskingOrderQuery {
    private final OrderRepository orders;

    public FailureMaskingOrderQuery(OrderRepository orders) {
        this.orders = orders;
    }

    public Optional<OrderSummary> findOrder(long orderId) {
        try {
            return orders.findById(orderId);
        } catch (DataAccessException exception) {
            return Optional.empty(); // Wrong: an outage now looks like a missing order.
        }
    }
}
```

**Key points**
- Component scanning is separate from JPA entity discovery and Spring Data repository registration.
- A component bean is not necessarily an MVC handler.
- Repository exception translation targets recognized persistence failures, not arbitrary exceptions.
- A successful query with no row and a failed query must remain different outcomes.

## Putting It All Together

For the order API, leave the entry point at `com.example.orders` and put the managed feature classes beneath it. Use `@RestController` at the HTTP boundary, `@Service` for the lookup operation, and `@Repository` for SQL access. Leave `OrderSummary` unannotated. Add a general-purpose `@Component` when you have a managed collaborator that does not play one of those more specific roles.

When a feature seems to disappear, follow the path Spring takes instead of trying a broader scan first. Check the package and stereotype, then whether Spring created the bean, then whether MVC registered the route. Only after the request reaches the endpoint should you diagnose what the SQL returned.

```mermaid
flowchart LR
    A["Package and stereotype"] --> B["Bean definition"]
    B --> C["Bean with dependencies"]
    C --> D["MVC route"]
    D --> E["Order lookup result"]
```

1. `Package and stereotype` determine whether Spring can discover the class and recognize it as a candidate.
2. `Bean definition` is what the scanner registers. If it is missing, inspect the search root and filters before investigating constructors.
3. `Bean with dependencies` exists once Spring has resolved the constructor arguments and created the object. If that fails, read the missing-dependency or creation error rather than changing the route.
4. `MVC route` connects an HTTP method and path to the controller method. If no route exists for a created bean, check the controller stereotype and method mapping.
5. `Order lookup result` is decided when a request invokes the endpoint. A row, no row, and a failed query have different meanings and should be observable as different outcomes.

Use explicit registration where it makes the design clearer: an object from a third-party library, for example, is often best supplied by a `@Bean` method. Use scanning for the application classes you own when their package and role already tell Spring enough. The two techniques can coexist in the same context.

**Key points**
- Keep the application class above the feature packages you mean to discover.
- Choose a stereotype for the class’s actual role, not to fix an unrelated configuration problem.
- Diagnose in order: discovery, construction, mapping, then request execution.
