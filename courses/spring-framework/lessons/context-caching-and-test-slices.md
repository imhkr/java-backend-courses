# Context Caching and Test Slices

The orders team adds a test for `GET /orders/A-104`. It checks that a known order returns `200 OK` and an unknown order returns `404 Not Found`. The test starts the whole Spring Boot application, including the database connection, even though it supplies a fake answer for the order lookup.

A second test checks whether the database accepts two orders with the same reference. It also starts the whole application. This time the database matters, but the HTTP layer does not. Both tests pay to build parts of the application they never exercise.

Then the team splits the HTTP checks across several classes. One class changes the name of the field holding its mock. Another adds a test property. The assertions still pass, but some classes stop sharing the application setup. The team has two different costs to investigate: how much each setup builds and how often the suite rebuilds it.

The team gives both HTTP classes the same web-only setup and gives the database test a separate setup backed by PostgreSQL. It keeps a full-application test for the case neither smaller test proves: that an HTTP request reaches the real repository through the application’s own wiring. Now the team can explain what each setup buys and why it starts when it does.

**Context caching reuses a Spring `ApplicationContext`, the container that assembles and holds application components, for tests with the same configuration in one JVM process; a test slice limits that configuration to the part of the application you want to exercise.**

## Choose the Smallest Useful Test Boundary

A component managed by Spring is called a *bean*. Before you choose which beans to load, ask what failure you want the test to catch. The answer might be a Java calculation, an HTTP contract, a database constraint, or a mistake in how the application connects those parts. These are different tests even when they all mention `A-104`.

```mermaid
flowchart TD
    Q["What could break?"]
    Q --> J["Java logic: no Spring context"]
    Q --> W["HTTP contract: MVC slice"]
    Q --> D["Database behavior: JPA slice"]
    Q --> F["Application wiring: full context"]
```
1. **What could break?** Name the behavior and the smallest boundary at which a failure would be visible.
2. **Java logic: no Spring context.** Construct the object yourself when its behavior does not depend on how Spring configures or calls it.
3. **HTTP contract: MVC slice.** Load Spring MVC, the servlet web framework, when the result depends on request routing, input binding, or response serialization.
4. **Database behavior: JPA slice.** Load the persistence layer when the result depends on how Jakarta Persistence (JPA) maps Java objects to database rows or on what the database accepts.
5. **Application wiring: full context.** Load the application’s normal configuration when the assertion depends on how multiple layers are connected.

A *test slice* combines a restricted selection of application components with selected *auto-configuration*, Boot’s conditional setup of infrastructure beans. For example, an MVC slice can include controllers and JSON conversion without discovering a business service simply because that service has a `@Service` annotation. A slice is not a miniature copy of every production bean. Its omissions are part of what the test means.

The example application uses a repository, a Spring Data interface that supplies operations on stored orders. Its controller injects that repository directly to keep the example small. In the MVC slice, a *mock* takes the repository’s place and supplies programmed answers. In the JPA slice, the real repository runs against PostgreSQL. A full-context test can connect the same real controller and repository.

Use `spring-boot-starter-webmvc` and `spring-boot-starter-data-jpa` for the application. Add `spring-boot-starter-webmvc-test` and `spring-boot-starter-data-jpa-test` in test scope. The PostgreSQL tests also need the `org.postgresql:postgresql` driver and the `org.testcontainers:testcontainers-postgresql` module. Testcontainers starts a disposable database in a Docker container for the test. The example assumes Docker is reachable from the test process.

**Key points**
- Choose a test boundary based on the failure you want to catch.
- Use a slice to exercise real infrastructure without loading unrelated layers.
- Count how many distinct contexts your suite builds, not just how small each one is.

## Build the Slices Around One Order

First, give the test classes a common application configuration to discover. Put `OrdersApplication` in `com.example.orders`, with the application and test types in the same package for this example. Boot can then find the application configuration by searching from the test package.

```mermaid
flowchart LR
    M["MVC test"] --> C["OrderController"]
    C --> R["Mock OrderRepository"]
    J["JPA test"] --> P["Real OrderRepository"]
    P --> B["PostgreSQL"]
```
1. **MVC test** sends a simulated servlet request through Spring MVC to **OrderController**, so the test exercises actual routing.
2. **OrderController** calls **Mock OrderRepository**, which supplies a known answer without touching a database. Spring MVC still produces the HTTP status and JSON.
3. **JPA test** calls **Real OrderRepository** to exercise repository methods and JPA mapping rather than HTTP handling.
4. **Real OrderRepository** sends SQL through the persistence infrastructure to **PostgreSQL**, where the database applies its constraints.

```java
package com.example.orders;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrdersApplication {

    public static void main(String[] arguments) {
        SpringApplication.run(OrdersApplication.class, arguments);
    }
}
```

The order has a generated database identifier and a separate reference exposed in the API. The database test will check a uniqueness constraint on that reference. In this example, Hibernate generates the test schema from the mapping; a production system that uses versioned schema changes should also test its actual migration files.

```java
package com.example.orders;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "purchase_orders")
public class PurchaseOrder {

    @Id
    @GeneratedValue
    private Long id;

    @Column(name = "order_reference", nullable = false, unique = true)
    private String reference;

    protected PurchaseOrder() {
    }

    public PurchaseOrder(String reference) {
        this.reference = reference;
    }

    public String reference() {
        return this.reference;
    }
}
```

```java
package com.example.orders;

import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;

public interface OrderRepository extends JpaRepository<PurchaseOrder, Long> {

    Optional<PurchaseOrder> findByReference(String reference);
}
```

Spring Data interprets `findByReference` as a query on the entity’s `reference` property. The controller maps the result to a response record instead of returning the persistence entity. That keeps the JSON contract independent of the database identifier.

```java
package com.example.orders;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {

    private final OrderRepository repository;

    public OrderController(OrderRepository repository) {
        this.repository = repository;
    }

    @GetMapping("/orders/{reference}")
    public ResponseEntity<OrderResponse> getOrder(
            @PathVariable("reference") String reference) {
        return this.repository.findByReference(reference)
                .map(order -> ResponseEntity.ok(new OrderResponse(order.reference())))
                .orElseGet(() -> ResponseEntity.notFound().build());
    }

    public record OrderResponse(String reference) {
    }
}
```

For the HTTP tests, put the shared setup in `OrderMvcSlice`, a composed annotation: an annotation that carries other annotations. `@MockitoBean` tells the TestContext Framework, Spring’s integration-test infrastructure, to supply a Mockito mock as a Spring bean. Here, the repository is not discovered by the MVC slice, so the override creates a bean rather than replacing a real repository. `MockMvcTester` drives the servlet stack with simulated requests and provides assertions on the result. It does not open a TCP port. These examples assume Spring Security is not on the example application’s classpath.

```java
package com.example.orders;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@WebMvcTest(OrderController.class)
@MockitoBean(types = OrderRepository.class)
public @interface OrderMvcSlice {
}
```

Declare the override once, then inject the resulting mock where a test needs it. The constructors here are annotated with `@Autowired` so Spring supplies their arguments to JUnit. Each test programs only the behavior it needs.

```java
package com.example.orders;

import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.BDDMockito.given;

@OrderMvcSlice
class OrderFoundMvcTest {

    private final MockMvcTester mvc;
    private final OrderRepository repository;

    @Autowired
    OrderFoundMvcTest(MockMvcTester mvc, OrderRepository repository) {
        this.mvc = mvc;
        this.repository = repository;
    }

    @Test
    void returnsThePublicReference() {
        given(this.repository.findByReference("A-104"))
                .willReturn(Optional.of(new PurchaseOrder("A-104")));

        var response = this.mvc.get().uri("/orders/A-104").exchange();

        assertThat(response).hasStatusOk();
        assertThat(response).bodyJson().isStrictlyEqualTo("""
                {"reference":"A-104"}
                """);
    }
}
```

```java
package com.example.orders;

import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.BDDMockito.given;

@OrderMvcSlice
class OrderMissingMvcTest {

    private final MockMvcTester mvc;
    private final OrderRepository repository;

    @Autowired
    OrderMissingMvcTest(MockMvcTester mvc, OrderRepository repository) {
        this.mvc = mvc;
        this.repository = repository;
    }

    @Test
    void returnsNotFoundForAnUnknownReference() {
        given(this.repository.findByReference("A-999")).willReturn(Optional.empty());

        var response = this.mvc.get().uri("/orders/A-999").exchange();

        assertThat(response).hasStatus(404);
    }
}
```

For the database test, `@DataJpaTest` loads persistence infrastructure and starts a test-managed transaction for each test method, with rollback by default. Import a test configuration that declares a PostgreSQL container as a Spring bean. Add `org.springframework.boot:spring-boot-testcontainers` in test scope for `@ServiceConnection`, which lets Boot derive connection details from the container. Keeping the container under Spring’s ownership ties it to the lifetime of the context, rather than to the lifetime of one test class.

```java
package com.example.orders;

import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.springframework.context.annotation.Bean;
import org.testcontainers.postgresql.PostgreSQLContainer;

@TestConfiguration(proxyBeanMethods = false)
class OrderDatabaseConfiguration {

    @Bean
    @ServiceConnection
    PostgreSQLContainer ordersPostgres() {
        return new PostgreSQLContainer("postgres:19");
    }
}
```

Set `replace = NONE` so the test explicitly keeps the PostgreSQL data source. This example chooses `create-drop` so Hibernate creates and drops the schema for this disposable database. The setting is scoped to the test. `saveAndFlush` forces pending changes to reach the database before the assertion ends; plain `save` does not promise when that will happen.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase;
import org.springframework.context.annotation.Import;
import org.springframework.dao.DataIntegrityViolationException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

@DataJpaTest(properties = "spring.jpa.hibernate.ddl-auto=create-drop")
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
@Import(OrderDatabaseConfiguration.class)
class OrderRepositoryJpaTest {

    private final OrderRepository repository;

    @Autowired
    OrderRepositoryJpaTest(OrderRepository repository) {
        this.repository = repository;
    }

    @Test
    void findsAnOrderByItsReference() {
        this.repository.saveAndFlush(new PurchaseOrder("A-104"));

        assertThat(this.repository.findByReference("A-104"))
                .map(PurchaseOrder::reference)
                .contains("A-104");
    }

    @Test
    void rejectsDuplicateReferences() {
        this.repository.saveAndFlush(new PurchaseOrder("A-104"));

        assertThatThrownBy(() ->
                this.repository.saveAndFlush(new PurchaseOrder("A-104")))
                .isInstanceOf(DataIntegrityViolationException.class);
    }
}
```

Stop the duplicate test at the failure. PostgreSQL marks a transaction failed after a statement error; further SQL in that transaction cannot proceed normally until rollback. The test framework handles rollback. The two methods can use `A-104` independently when run sequentially because they do not commit those rows.

**Key points**
- Share an MVC annotation when classes truly need the same controller and overrides.
- Test database constraints on the database engine that enforces them in production.
- Flush inside the assertion when success depends on the database receiving the write.

## Under the Hood

Start with `@OrderMvcSlice`. Spring resolves its annotations to `@WebMvcTest(OrderController.class)` and the repository override. Before the first test method runs, the framework determines which configuration describes this test. It does not first build the application and then decide whether it could have reused one.

```mermaid
sequenceDiagram
    participant J as JUnit
    participant S as SpringExt
    participant T as TestContext
    participant D as Delegate
    participant C as Cache
    participant B as BootLoader
    J->>S: Resolve constructor argument
    S->>T: Get application context
    T->>D: Load context for merged configuration
    D->>C: Look up context key
    alt Cache hit
        C-->>D: Return cached context
    else Cache miss and load permitted
        C-->>D: No cached context
        D->>C: Put key with load callback
        C->>D: Invoke load callback
        D->>B: Load and refresh context
        B-->>D: Return refreshed context
        D-->>C: Return refreshed context from callback
        C->>C: Store key and context
        C-->>D: Return newly cached context
    end
    D-->>T: Return application context
    T-->>S: Return application context
    S-->>J: Supply constructor argument
```
1. **JUnit** asks **SpringExt**, the `SpringExtension`, to resolve an argument of the annotated test constructor.
2. **SpringExt** asks **TestContext** for the application context. **TestContext** passes the already merged configuration to **Delegate**, the `DefaultCacheAwareContextLoaderDelegate`.
3. **Delegate** uses that configuration as a key and asks **Cache**, Spring’s `ContextCache`, for a matching entry.
4. On a hit, **Cache** returns the existing context to **Delegate** without rebuilding or refreshing it.
5. On a miss, **Delegate** checks the context failure threshold. If the threshold has been reached for this key, it fails fast instead of attempting another load. Otherwise it calls the cache’s `put` operation with the key and a load callback.
6. **Cache** invokes the callback, which calls **BootLoader**, the `SpringBootContextLoader`, to load and refresh the context. When the callback succeeds, **Cache** stores and returns the new context.
7. **Delegate** returns the context through **TestContext** to **SpringExt**, which resolves the constructor argument and supplies it to **JUnit**.

### Before the Lookup: Build the Key

`SpringExtension` connects JUnit Jupiter to Spring’s `TestContextManager`. Spring selects a *bootstrapper*, which interprets test annotations and builds the test configuration. The MVC slice selects `WebMvcTestContextBootstrapper`. Boot can then identify `OrdersApplication` as the application configuration, apply the slice restrictions, and describe changes the test makes to that configuration.

The result is a `MergedContextConfiguration`, or its web-specific subclass when appropriate. *Merged* means configuration declarations from sources such as the test class, composed annotations, and applicable parent declarations have been resolved together. It describes the load; it does not contain the instantiated beans.

The key includes configuration classes and locations, initializer classes, active profiles, test property source descriptors and inline properties, context customizers, the context loader type, and any parent context configuration. A *context customizer* is an object that applies a test-specific change to a context before refresh. Bean overrides and dynamic property registrations contribute through customizers. Web-specific configuration can also contribute a web resource base path.

The identity of the test class itself is not what distinguishes the entries. `OrderFoundMvcTest` and `OrderMissingMvcTest` have different names, constructors, assertions, and stubs, but those differences do not require a different context. The MVC setup and override declaration are the same. By contrast, changing the selected controller or adding an inline test property can produce a distinct key even if the two tests appear to behave alike.

### On a Miss: Build the Context

`DefaultCacheAwareContextLoaderDelegate` looks up the key before calling the loader. The standard `DefaultContextCache` uses a synchronized map with least-recently-used eviction: when capacity is reached, the least recently accessed context is removed and closed. The default maximum is 32 entries. The default delegate synchronizes on the cache across lookup and loading; parallel test classes do not make cold loads through that shared cache independent.

On a miss, `SpringBootContextLoader` uses `SpringApplication` to build the context. For the MVC slice, Boot disables the application’s general auto-configuration and imports the subset selected for MVC testing. The slice’s type-exclusion filter restricts what component scanning discovers. The exclusion is not a rule against explicit `@Import`: when you import a configuration yourself, its beans and transitive dependencies can widen the slice.

During context refresh, a *bean factory post-processor* gets a chance to change the container’s bean definitions before ordinary singleton beans are instantiated. Spring’s bean-override support uses `BeanOverrideBeanFactoryPostProcessor` to apply the registered overrides. For the repository declaration here, it installs the mock under the appropriate bean name. When Spring builds `OrderController`, its constructor receives that mock. A *singleton* here means one bean instance per container, not one instance across the entire JVM.

The JPA miss follows the same cache lookup but uses a different configuration. Its refresh prepares the container-backed connection, builds the JPA `EntityManagerFactory`, and creates the Spring Data repository. The factory creates entity managers, which implement JPA’s unit of work for reading, tracking, and writing entities. The repository is a Spring-generated implementation of the interface; the test does not instantiate it. Docker and PostgreSQL carry out work outside the test JVM even though the refresh was initiated on the test thread.

### On a Hit: Use the Same Beans

The cache holds the actual `ApplicationContext`, not a template or a snapshot. A hit returns the existing controller, mock, and MVC infrastructure to a new test instance. For another test sharing the JPA context, a hit likewise reuses the repository, database infrastructure, and container; it does not reuse a finished test method’s transaction.

For these synchronous controller methods, `MockMvcTester` runs the servlet dispatch on the calling test thread. Spring MVC’s `DispatcherServlet` selects the handler through its handler mappings, invokes it through a handler adapter, and processes the returned `ResponseEntity`. When there is a response body, an HTTP message converter writes the JSON. A cache hit skips configuration and refresh, not routing or serialization. The test still exercises those steps on every request.

For the JPA slice, `TransactionalTestExecutionListener` starts a test-managed transaction before each transactional test method and rolls it back afterward by default. The transaction is associated with the test thread. That distinction matters in a full test with a real HTTP server: a servlet request handled on a server thread does not join the transaction on the JUnit thread just because the caller is a test.

Mockito bean overrides normally reset after each test method. That resets stubbing and interactions, not the context and not the application’s other beans. Reuse is safe only when the state that crosses method boundaries is either intentionally shared or cleaned up.

### See It Yourself

Set the logger `org.springframework.test.context.cache` to `DEBUG` to see cache statistics. In a Maven build using Surefire, you can give the test JVM Boot’s logging setting as a system property and select both MVC classes:

```bash
mvn -Dtest=OrderFoundMvcTest,OrderMissingMvcTest \
    -Dlogging.level.org.springframework.test.context.cache=DEBUG test
```

Run the classes in the same test JVM. Put a breakpoint in `DefaultCacheAwareContextLoaderDelegate.loadContext` to watch the lookups, and one in `SpringBootContextLoader.loadContext` to distinguish a load from reuse. Expect several lookups: argument resolution and test listeners can access the context more than once. The hit counter is not a count of test classes.

**Key points**
- A cache key describes how the context is configured, not what the test asserts.
- A hit returns live bean instances; it avoids refresh but still runs the code under test.
- Cache statistics measure context accesses, so use loader breakpoints to confirm rebuilds.

## Keep the Suite Fast and Isolated

The test suite pays for context construction when it attempts to load a context for a cold key. If earlier failures for that key have reached the context failure threshold, Spring fails fast instead of retrying. A cold key has no live entry in the current process, whether because it is new, evicted, or explicitly removed. Under continuous integration (CI), a few expensive keys can dominate the run even when every individual assertion takes little time.

```mermaid
flowchart TD
    S["Suite got slower"]
    S --> K["Many distinct keys"]
    S --> E["Useful keys get evicted"]
    S --> P["Tests run in separate JVMs"]
    K --> A["Align equivalent setup"]
    E --> B["Measure size and memory"]
    P --> C["Review test fork settings"]
```
1. **Suite got slower** is the symptom. Check how often contexts are loaded before optimizing an individual assertion.
2. **Many distinct keys** can result from small differences in properties, overrides, or imported configuration. **Align equivalent setup** so tests that need the same infrastructure describe it the same way.
3. **Useful keys get evicted** means a later test pays to rebuild a context the process already loaded once. **Measure size and memory** before raising capacity; retaining more contexts also retains their resources.
4. **Tests run in separate JVMs** means separate processes cannot share the in-memory cache. **Review test fork settings** to find out whether process isolation is worth the repeated startup cost.

A common source of fragmentation is an override declared on a field. For `@MockitoBean`, the field name can act as a fallback qualifier, a name used to disambiguate candidates. Two test classes may intend to override the same type but contribute different override metadata because one calls its field `repository` and another calls it `orderRepository`. Do not rename production beans to fix this. Put the common type-level override in `@OrderMvcSlice` and use constructor injection as in the two MVC tests.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

import static org.mockito.Mockito.mockingDetails;
import static org.assertj.core.api.Assertions.assertThat;

@WebMvcTest(OrderController.class)
class InconsistentOrderOverrideTest {

    @MockitoBean
    OrderRepository orderRepository; // The field name can contribute to override identity.

    @Test
    void receivesAMockRepository() {
        assertThat(mockingDetails(this.orderRepository).isMock()).isTrue();
    }
}
```

This class illustrates a working declaration with a reuse cost, not a useful business assertion. The type-level override in `OrderMvcSlice` is the alternative when the team intends to share one setup. Keep a distinct override when it expresses a real difference, such as targeting a different bean by name.

Do not use `@DirtiesContext` as a general cleanup annotation. It marks a context as no longer reusable, removes it from the cache, and closes it at the configured point. It is appropriate if a test deliberately changes container-wide state that it cannot restore. It is not needed after exercising a mock that resets automatically.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.assertj.MockMvcTester;

import static org.assertj.core.api.Assertions.assertThat;

@OrderMvcSlice
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_EACH_TEST_METHOD)
class RebuildingOrderMvcTest { // Wrong: a read-only request does not require a fresh context.

    private final MockMvcTester mvc;

    @Autowired
    RebuildingOrderMvcTest(MockMvcTester mvc) {
        this.mvc = mvc;
    }

    @Test
    void returnsNotFoundWhenTheRepositoryHasNoAnswer() {
        assertThat(this.mvc.get().uri("/orders/A-999").exchange()).hasStatus(404);
    }
}
```

Use `OrderMissingMvcTest` instead: it supplies a stub for one method and leaves the shared context intact. For mutable application data, clean up the state you changed. Use transaction rollback for writes that participate in the test transaction. If the application commits on another thread or through a separate transaction, isolate the data by test or delete the committed records explicitly.

Watch for the same problem with external resource lifetimes. A container stopped when one test class ends can leave a cached `DataSource` pointing to a dead address when another class uses the context. And `@DynamicPropertySource`, which registers test properties through a static method, does not make the cache a detector for changes in the values supplied at runtime. If a database address changes, do not expect Spring to infer that an existing connection pool must be replaced. The container bean in the example keeps the address stable for as long as the context needs it.

Parallel execution introduces a different cost: tests using one context can use the same singleton mock at the same time. One method can reset it while another is making assertions. PostgreSQL can likewise block one transaction on another if both try to insert the same unique reference at once, even when both will eventually roll back. Keep tests with shared mutable fixtures sequential, or remove the shared mutation and give each concurrent test distinct data.

If eviction really is the bottleneck, experiment with the cache capacity in the test JVM:

```bash
mvn -Dspring.test.context.cache.maxSize=48 test
```

`48` is an experiment, not a recommendation. Compare the same suite before and after and inspect process memory as well as cache misses. A larger cache can keep more connection pools, background threads, and containers alive. On a constrained CI worker, that can cost more than the refreshes it saves.

**Key points**
- Normalize configuration that is supposed to be identical; keep genuine differences explicit.
- Clean up state at its source instead of routinely discarding a context.
- Treat parallelism, cache capacity, and JVM forks as resource decisions, not automatic speedups.

## What Context Caching and Test Slices Are NOT

```mermaid
flowchart TD
    C["Cached slice gives evidence"]
    C --> U["Not a plain unit test"]
    C --> F["Not full application coverage"]
    C --> I["Not automatic state isolation"]
```
1. **Cached slice gives evidence** about the framework behavior and components that the slice actually loads.
2. **Not a plain unit test** means the test depends on a configured Spring container, even if that container is already warm.
3. **Not full application coverage** means the slice does not prove runtime links it replaces or configuration it omits.
4. **Not automatic state isolation** means reusing the container may share mutable state; isolation comes from the test’s cleanup and resource design.

### Not a Unit Test with Extra Annotations

If the question is whether a reference passes a Java validation rule, construct the validator and call it directly. An MVC slice is useful when the question is whether the route binds the reference and emits the right HTTP response. A fast cache hit does not justify adding Spring to a test that needs no Spring behavior.

### Not Proof That the Whole Application Works

The MVC slice proves how `OrderController` behaves with the answer supplied by its repository mock. It cannot catch a mismatch between the real repository and the production schema. The JPA slice proves the mapping against its test schema but does not prove routing. If an authorization policy or deployment configuration is outside the slice, the slice cannot prove it either. Make a separate test for the connection that matters instead of importing unrelated layers into every test.

### Not a Fresh Copy for Every Test

JUnit can create a fresh test object while Spring hands it the same singleton beans. A Mockito reset does not clear an application cache, stop a scheduled job, or remove a committed row. Rolling back the test transaction does not undo writes that ran outside it, such as writes committed independently by a real HTTP server. These are separate lifetimes, and a stable suite pays attention to all of them.

**Key points**
- Use plain Java tests for behavior that does not need infrastructure.
- State explicitly which dependencies are real and which ones a slice replaces.
- A fresh test instance does not imply fresh beans or fresh external data.

## Putting It All Together

Keep one full-context test for the critical order path. Here, *full context* means Boot loads the application configuration rather than a slice. Pair it with `@AutoConfigureMockMvc` to exercise the real MVC-to-database path without testing TCP or deployment networking. Reuse the PostgreSQL test configuration but do not confuse resource configuration reuse with context reuse: the full test and the JPA slice have different keys.

```mermaid
flowchart LR
    T["Order path test"] --> M["Real MVC dispatch"]
    M --> C["Real controller"]
    C --> R["Real repository"]
    R --> P["PostgreSQL row"]
```
1. **Order path test** saves an order as a fixture, then requests its public reference to check the connection between layers.
2. **Real MVC dispatch** matches the request to the registered route and passes the reference to **Real controller**.
3. **Real controller** calls **Real repository** without a test override, exercising the application’s actual injection.
4. **Real repository** queries the **PostgreSQL row**. The result returns through the controller to MVC, which turns it into the JSON response the test checks.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.test.web.servlet.assertj.MockMvcTester;
import org.springframework.transaction.annotation.Transactional;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(properties = "spring.jpa.hibernate.ddl-auto=create-drop")
@AutoConfigureMockMvc
@Import(OrderDatabaseConfiguration.class)
@Transactional
class OrderPathTest {

    private final MockMvcTester mvc;
    private final OrderRepository repository;

    @Autowired
    OrderPathTest(MockMvcTester mvc, OrderRepository repository) {
        this.mvc = mvc;
        this.repository = repository;
    }

    @Test
    void readsAStoredOrderThroughTheRoute() {
        this.repository.saveAndFlush(new PurchaseOrder("A-205"));

        var response = this.mvc.get().uri("/orders/A-205").exchange();

        assertThat(response).hasStatusOk();
        assertThat(response).bodyJson().isStrictlyEqualTo("""
                {"reference":"A-205"}
                """);
    }
}
```

For this synchronous request, MVC dispatch and the repository query run on the test thread. The query can see the test’s uncommitted fixture, and the test transaction rolls it back. If you switch to a server listening on a random port, commit the fixture before making the HTTP call and arrange cleanup for committed data. A test of network behavior needs that server boundary; a test of bean wiring does not.

The resulting suite has three intentionally different configurations: MVC, JPA, and full application. Both MVC classes can share one context. The JPA class tests the database constraint directly. The full application test proves the link between the HTTP route and the stored row. When another test arrives, first decide what it needs to prove, then check whether one of those configurations already gives it the right boundary.

**Key points**
- Put detailed assertions at the narrow boundary that can catch the failure.
- Keep full-context tests for important connections between layers.
- Verify reuse in the test JVM before tuning cache capacity or adding parallelism.
