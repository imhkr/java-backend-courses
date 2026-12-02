# Lazy Initialization and Startup Order

North Street Shop has two HTTP endpoints. `/shop` returns the store name. `/prices/MUG-1` looks up a price in a supplier file. When that file is missing, the whole application fails to start. Even `/shop`, which never reads a price, is unavailable.

The file is read when Spring creates the price catalog. Spring calls a factory method, the method reads and parses the file, and the resulting catalog is kept in memory. The price endpoint asks for that catalog in its constructor, so Spring needs the file before it can finish creating the endpoint.

In a preview environment, you still want `/shop` to work before the supplier file arrives. You change the price endpoint to ask for the catalog only when it handles a price lookup. Now the application can start without the file, and a request to `/prices/MUG-1` is the first operation that needs it.

That trade is useful in preview and possibly wrong in production. If every production replica must serve prices as soon as it receives traffic, a missing file should stop a bad deployment rather than turn a customer’s first request into an error. The question is not just how to start faster. It is when you want to pay for the work and when you want to discover that it cannot succeed.

**Lazy initialization defers bean creation until the bean is needed, while startup order determines which work must complete before other work can begin.**

## The Startup Contract

A *bean* is an object Spring manages. A *bean definition* is the recipe Spring keeps for creating it: which class or factory method to use, which scope applies, and whether to create it eagerly. An ordinary *singleton* bean has one shared instance per bean name in the factory that owns it. By default, Spring tries to create ordinary singleton beans during application context startup. That is *eager initialization*.

*Refresh* is the startup operation that prepares the application context for use. During refresh, Spring builds the eager singletons. But the list of eager singletons is only the starting point. If one of those beans needs another bean in its constructor, Spring resolves that dependency before calling the constructor. It cannot pass an object it has not created yet.

```mermaid
flowchart LR
    R["Refresh"] --> S["Shop info"]
    R --> P["Price endpoint"]
    P --> C["Catalog"]
```

1. **Refresh** creates **Shop info** because it is an eager singleton. That branch has no need for the supplier file.
2. **Refresh** also creates **Price endpoint** because it is an eager singleton. The two branches do not require **Shop info** to be created before **Price endpoint**.
3. **Price endpoint** directly requires **Catalog**. Spring must supply the catalog before it can call the endpoint’s constructor, even if the catalog was marked lazy.

That last arrow is the reason `@Lazy` on a bean definition can appear to do nothing. It tells Spring not to create the bean just because it reached that definition in the eager startup pass. It does not tell Spring to ignore a lookup that happens during startup. With direct constructor injection, the lookup is part of starting the consumer.

Treat the arrows as dependencies, not as a numbered list of all the beans in the application. If a component needs a catalog and a metrics registry, the catalog and registry must be available before that component’s constructor runs. Unless one depends on the other, there is no useful promise about which of those two beans comes first. A startup order that only works because one factory method happens to be declared above another is not a contract.

Before changing the graph, decide what a successful startup should mean. For the shop preview, it means the store information is available and the optional price feature can be exercised later. For a replica whose job is to serve prices, it should mean that the configured catalog has been loaded and validated. The same file read belongs at different points in those two deployments.

**Key points**
- A bean definition is a recipe; the singleton is the shared object created from it.
- A lazy definition can still be reached by an eager consumer during refresh.
- Express the order you need through dependencies, not through source-file order.

## Choose Where to Defer Creation

Use a Java 25 project with Spring Boot `4.2.0`, `spring-boot-starter-webmvc`, and the Spring Boot Maven plugin. Put the Java files in the `com.example.pricing` package, naming each file after its public type. To compare the implementations without registering conflicting HTTP routes, the example uses *profiles*: named switches that control which bean definitions Spring registers.

The application entry point and the independent shop endpoint are the same in every mode.

```java
package com.example.pricing;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
public class PriceApplication {
    public static void main(String[] args) {
        SpringApplication.run(PriceApplication.class, args);
    }
}

@RestController
class ShopInfoEndpoint {
    @GetMapping("/shop")
    public String shop() {
        return "North Street Shop";
    }
}
```

The catalog is a snapshot: an immutable copy of the prices loaded on one occasion. Storing prices as integer cents makes `1299` unambiguous and keeps the example focused on initialization.

```java
package com.example.pricing;

import java.util.Map;
import java.util.Optional;

public class PriceCatalog {
    private final Map<String, Long> prices;

    public PriceCatalog(Map<String, Long> prices) {
        this.prices = Map.copyOf(prices);
    }

    public Optional<Long> priceInCents(String sku) {
        return Optional.ofNullable(prices.get(sku));
    }
}
```

The factory method reads a Java properties file whose keys are product codes and whose values are prices in cents. A missing file or an invalid price prevents the method from returning a catalog. Nothing is partially published for the next request to use.

```java
package com.example.pricing;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.Properties;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Lazy;

@Configuration(proxyBeanMethods = false)
public class CatalogConfiguration {
    private static final Logger LOGGER =
            LoggerFactory.getLogger(CatalogConfiguration.class);

    @Bean
    @Lazy // Skip the eager pass unless another bean needs this catalog.
    PriceCatalog priceCatalog(@Value("${pricing.catalog-path}") String catalogPath)
            throws IOException {
        LOGGER.info("Reading price catalog from {}", catalogPath);

        Properties entries = new Properties();
        try (var reader = Files.newBufferedReader(Path.of(catalogPath))) {
            entries.load(reader);
        }

        Map<String, Long> prices = new HashMap<>();
        for (String sku : entries.stringPropertyNames()) {
            long cents = Long.parseLong(entries.getProperty(sku));
            if (cents < 0) {
                throw new IllegalArgumentException("Negative price for " + sku);
            }
            prices.put(sku, cents);
        }
        return new PriceCatalog(prices);
    }
}
```

Set the input path in `src/main/resources/application.yml`. A relative path is resolved against the application process’s working directory.

```yaml
pricing:
  catalog-path: ./catalog.properties
```

### Wrong for Deferral: Inject the Catalog Directly

The following constructor is correct when prices are mandatory at startup. It is wrong if you expect the `@Lazy` on the factory method to keep the file unopened until a price request arrives. With the `direct-catalog` profile active, Spring needs the catalog to construct `DirectPriceEndpoint`.

```java
package com.example.pricing;

import org.springframework.context.annotation.Profile;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("direct-catalog")
public class DirectPriceEndpoint {
    private final PriceCatalog catalog;

    public DirectPriceEndpoint(PriceCatalog catalog) { // Requires the catalog now.
        this.catalog = catalog;
    }

    @GetMapping("/prices/{sku}")
    public ResponseEntity<Long> price(@PathVariable("sku") String sku) {
        return ResponseEntity.of(catalog.priceInCents(sku));
    }
}
```

### Right for Deferral: Inject a Lookup

`ObjectProvider<T>` is a Spring interface for asking the bean factory for an object later. Here the endpoint stores the provider, not the catalog. The call to `getObject()` makes the lookup point visible in the code. It would defeat the design to move that call into the constructor.

```java
package com.example.pricing;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.context.annotation.Profile;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("!direct-catalog & !proxy-catalog")
public class DeferredPriceEndpoint {
    private final ObjectProvider<PriceCatalog> catalog;

    public DeferredPriceEndpoint(ObjectProvider<PriceCatalog> catalog) {
        this.catalog = catalog;
    }

    @GetMapping("/prices/{sku}")
    public ResponseEntity<Long> price(@PathVariable("sku") String sku) {
        PriceCatalog snapshot = catalog.getObject(); // Resolve on a price request.
        return ResponseEntity.of(snapshot.priceInCents(sku));
    }
}
```

```mermaid
flowchart LR
    A["Direct constructor"] --> B["Catalog lookup at startup"]
    C["Provider constructor"] --> D["Store lookup handle"]
    E["Price request"] --> F["Call getObject"]
    D --> F
    F --> G["Catalog lookup on request"]
```

1. **Direct constructor** needs the actual object as an argument, so Spring performs **Catalog lookup at startup** when it creates the eager endpoint.
2. **Provider constructor** can finish with **Store lookup handle**. The handle is enough to build the endpoint; it does not hold a loaded catalog.
3. A **Price request** reaches **Call getObject** in the endpoint method. That is the first lookup in this application’s default mode.
4. **Store lookup handle** supplies the provider used by **Call getObject**. The endpoint does not need to know the bean name or hold an application context reference.
5. **Call getObject** performs **Catalog lookup on request**. That lookup creates the catalog if it is missing or returns the existing singleton if it was already created.

### Alternative: Put `@Lazy` on the Injection Point

A *proxy* is a stand-in object that can forward calls to a target. When `@Lazy` is placed on this constructor parameter, Spring can inject a proxy instead of resolving the actual catalog immediately. The catalog definition is still lazy: otherwise, the eager pass could create the catalog separately even if the endpoint only held a proxy.

```java
package com.example.pricing;

import org.springframework.context.annotation.Lazy;
import org.springframework.context.annotation.Profile;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
@Profile("proxy-catalog & !direct-catalog")
public class ProxyPriceEndpoint {
    private final PriceCatalog catalog;

    public ProxyPriceEndpoint(@Lazy PriceCatalog catalog) { // Inject a stand-in.
        this.catalog = catalog;
    }

    @GetMapping("/prices/{sku}")
    public ResponseEntity<Long> price(@PathVariable("sku") String sku) {
        return ResponseEntity.of(catalog.priceInCents(sku));
    }
}
```

The proxy keeps the call site close to ordinary constructor injection, but it hides where target resolution can fail. The concrete `PriceCatalog` class and its lookup method are non-final so a subclass proxy can forward the call. Use the provider when you want the lookup to be visible or do not want to make the type proxyable just to defer creation. Neither approach makes a required lookup succeed when the catalog cannot be built.

**Key points**
- Definition-level `@Lazy` changes eager startup; injection-point `@Lazy` changes what gets injected.
- `ObjectProvider.getObject()` makes the deferred lookup explicit.
- Keep the definition lazy as well as the lookup if the target must not be created by the eager pass.

## Under the Hood

### Refresh Registers Definitions, Then Creates Eager Beans

Boot’s servlet application context ultimately extends `GenericApplicationContext`. Its `DefaultListableBeanFactory` already exists when `AbstractApplicationContext.refresh()` begins: `GenericApplicationContext` creates it in its constructor. The refresh step called `obtainFreshBeanFactory()` obtains that existing factory for use; it does not allocate a replacement.

A *factory post-processor* can inspect or modify bean recipes before ordinary application beans are created. During refresh, `ConfigurationClassPostProcessor` processes configuration classes. It uses `ConfigurationClassBeanDefinitionReader` to register definitions for factory methods such as `priceCatalog()`. Component scanning is a separate registration path: `ClassPathBeanDefinitionScanner` registers the scanned components itself. The factory keeps definitions by bean name, separately from the registry of created singletons. Registering `priceCatalog` records how to make it, including its lazy flag. It does not execute the method.

```mermaid
sequenceDiagram
    participant C as Context
    participant P as Config
    participant F as Factory
    participant T as Tomcat
    C->>P: Process configuration
    P->>F: Register catalog definition
    C->>T: Create server, defer connectors
    C->>F: Pre-instantiate eager singletons
    F-->>C: Finish eager initialization
    C->>T: Start web server lifecycle
```

1. **Context** runs **Config**, the `ConfigurationClassPostProcessor`, to process configuration classes during refresh. Spring needs the definitions before it can decide what to create.
2. **Config** uses its definition reader to register `priceCatalog` with **Factory**. At this point there is a recipe, not a loaded file or a catalog instance.
3. **Context** creates embedded **Tomcat** in `onRefresh()`. Boot removes the connectors there so this setup does not yet open the listening port.
4. **Context** calls **Factory** to pre-instantiate eager singletons during `finishBeanFactoryInitialization()`. This is when the sample’s default endpoint gets its provider and when the direct endpoint, if active, demands the catalog.
5. **Factory** returns to **Context** when eager initialization finishes. If the direct lookup fails because the file is missing, refresh fails instead of reaching the next step.
6. **Context** runs its lifecycle processor during `finishRefresh()`. `WebServerStartStopLifecycle` starts the web server, and **Tomcat** opens the listening port.

`DefaultListableBeanFactory.preInstantiateSingletons()` works from the registered bean names and consults the definitions for their scope and lazy setting. For the ordinary beans in this example, that means asking for the eager singletons and skipping a direct lookup for the lazy `priceCatalog`. A dependency lookup from one of the beans it does create can still reach `priceCatalog`.

The endpoint’s constructor arguments are resolved before Spring invokes the constructor. `AutowiredAnnotationBeanPostProcessor` identifies the single constructor as a candidate, and `ConstructorResolver` asks the factory to resolve its argument. For `PriceCatalog`, `DefaultListableBeanFactory.resolveDependency()` resolves a catalog bean. For `ObjectProvider<PriceCatalog>`, that method supplies a factory-backed provider without resolving the catalog. For the `@Lazy` parameter in `ProxyPriceEndpoint`, `ContextAnnotationAutowireCandidateResolver` supplies a proxy that resolves the target when a call needs it.

### The Request Reaches the Same Singleton Factory

When the first price request calls `getObject()`, the provider resolves the `PriceCatalog` dependency. This is not a separate way to instantiate a bean. It reaches the ordinary bean lookup path. `AbstractBeanFactory.doGetBean()` checks for an existing singleton. When the singleton must be created, that path calls into `AbstractAutowireCapableBeanFactory`, which owns `createBean()` and `doCreateBean()`. The creation path invokes the `@Bean` factory method, which is where the file read occurs.

```mermaid
sequenceDiagram
    participant H as Handler
    participant P as Provider
    participant F as Factory
    participant C as Catalog config
    H->>P: getObject
    P->>F: Resolve PriceCatalog
    alt No catalog singleton
        F->>C: Invoke priceCatalog
        C-->>F: Return loaded catalog
    else Catalog singleton exists
        F->>F: Read shared instance
    end
    F-->>P: Return catalog
    P-->>H: Return catalog
    H->>H: Look up product code
```

1. **Handler**, the price endpoint on the request thread, calls `getObject()` on **Provider** because this request needs the catalog.
2. **Provider** asks **Factory** to resolve `PriceCatalog` using the dependency type captured when Spring injected the provider.
3. If no singleton exists and this lookup must create it, **Factory** invokes `priceCatalog()` on **Catalog config**. The factory method reads the file and builds the immutable snapshot.
4. **Catalog config** returns the loaded catalog to **Factory**. Spring completes bean initialization and makes the singleton available for later lookups.
5. If the catalog already exists, **Factory** reads the shared instance from its singleton registry instead of calling **Catalog config** again.
6. **Factory** returns the catalog to **Provider**, and **Provider** returns it to **Handler**. The provider itself does not perform file I/O or keep a second catalog.
7. **Handler** looks up the product code in memory. It sends the price if present or returns HTTP 404 if the loaded catalog has no such code.

`DefaultSingletonBeanRegistry` maintains the completed singleton instances by bean name and coordinates their creation. If several requests arrive before this ordinary lazy singleton finishes initializing, they do not each build a successful copy. A request that needs to create it does the work synchronously, and other lookups can wait for that work. If creation fails, there is no completed instance to reuse; a later lookup can attempt creation again.

Lazy creation shifts bean lifecycle work as well as construction. If a bean has an initialization callback, that callback runs when the bean is created, not at a universal time for all beans. For example, `CommonAnnotationBeanPostProcessor` invokes a `jakarta.annotation.PostConstruct` method after injection and before `InitializingBean.afterPropertiesSet()`. There is no separate initialization worker just because the bean was marked lazy.

### See It Yourself

Add the logging level to `application.yml` and leave the catalog path in place. The factory’s debug logging helps show when singleton creation occurs; the example’s `Reading price catalog` message is the narrower signal that the supplier file is being accessed.

```yaml
pricing:
  catalog-path: ./catalog.properties
logging:
  level:
    org.springframework.beans.factory.support.DefaultListableBeanFactory: DEBUG
```

Set breakpoints in `DefaultListableBeanFactory.preInstantiateSingletons()` and in `CatalogConfiguration.priceCatalog()`. In the default mode, the first breakpoint is reached during refresh, while the second is reached on the request thread after you call the price endpoint. With `direct-catalog` active, the second breakpoint is reached during refresh. Compare the call stacks rather than relying on the ordering of unrelated log lines.

**Key points**
- Boot’s servlet context already has its bean factory when refresh begins.
- Definition registration, singleton creation, and opening the listening port are distinct steps.
- A deferred lookup uses the same singleton creation path, but the caller that triggers it can be an HTTP request thread.

## Control Startup Order and Failure

Use a direct dependency when one bean needs another bean’s value. Sometimes the prerequisite is instead a *side effect*: a change outside the objects themselves. Suppose the shop has an audit writer that opens `prices.log`. Another bean creates its parent directory, but the writer is given the directory path through configuration. There is no constructor or factory method parameter connecting the two beans.

`@DependsOn` names a bean that must be initialized before Spring creates the annotated bean. In this case the writer needs the directory creation to have happened. The example also includes a wrong version using `@Order`, which supplies ordering metadata for operations such as sorting an injected list, not for scheduling singleton creation. Activate `audit-demo` for the correct writer, or `audit-demo,audit-order-only` to register the version without the dependency.

```java
package com.example.pricing;

import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.DependsOn;
import org.springframework.context.annotation.Lazy;
import org.springframework.context.annotation.Profile;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;

@Configuration(proxyBeanMethods = false)
@Profile("audit-demo")
public class PricingAuditConfiguration {
    @Bean(destroyMethod = "close")
    @Profile("audit-order-only")
    @Order(Ordered.LOWEST_PRECEDENCE) // Wrong: does not delay bean creation.
    BufferedWriter auditWriterWithOrder(
            @Value("${pricing.audit-directory:./var/pricing}") String directory)
            throws IOException {
        return openWriter(directory);
    }

    @Bean
    AuditDirectory auditDirectory(
            @Value("${pricing.audit-directory:./var/pricing}") String directory)
            throws IOException {
        return new AuditDirectory(Files.createDirectories(Path.of(directory)));
    }

    @Bean(destroyMethod = "close")
    @Profile("!audit-order-only")
    @Lazy(false)
    @DependsOn("auditDirectory") // Complete directory creation before opening the file.
    BufferedWriter auditWriter(
            @Value("${pricing.audit-directory:./var/pricing}") String directory)
            throws IOException {
        return openWriter(directory);
    }

    private static BufferedWriter openWriter(String directory) throws IOException {
        return Files.newBufferedWriter(
                Path.of(directory).resolve("prices.log"),
                StandardOpenOption.CREATE,
                StandardOpenOption.APPEND);
    }

    public record AuditDirectory(Path path) {}
}
```

```mermaid
sequenceDiagram
    participant F as Factory
    participant D as Audit directory
    participant W as Audit writer
    F->>D: Create parent directory
    D-->>F: Return directory bean
    F->>W: Open prices log
    W-->>F: Return writer bean
```

1. **Factory** sees `@DependsOn("auditDirectory")` when it resolves **Audit writer**. It looks up **Audit directory** first and creates it if it has not already been built.
2. **Audit directory** returns its bean to **Factory** after `Files.createDirectories()` succeeds. A failure at this step prevents writer creation.
3. **Factory** can now create **Audit writer**. The method opens `prices.log` in the prepared directory.
4. **Audit writer** returns the writer to **Factory**. Spring manages the singleton and calls its configured `close` method at shutdown.

The wrong version can appear to work if the directory already exists or if Spring happens to create its bean first. Neither outcome proves that the writer declares its prerequisite. If you control both methods and the writer can consume `AuditDirectory.path()`, it is better to inject `AuditDirectory` as a factory method parameter and drop the string reference. Use `@DependsOn` when there really is no object reference to express. The name is checked when Spring resolves the dependent bean, not by the Java compiler.

### Decide Where Failures Belong

Boot can make eligible beans lazy by default through a bean-factory post-processor. This is the broad switch, not the targeted change made in the price example:

```yaml
spring:
  main:
    lazy-initialization: true # Broad default, not a check that required beans work.
pricing:
  catalog-path: ./catalog.properties
```

This setting changes more than catalog initialization. Failures that used to stop startup can move to unrelated first-use paths. Explicit `@Lazy(false)`, as on the correct audit writer, opts a required bean out of that default. It does not mean “create this bean before all other eager beans.” It means the factory must not skip it merely because the broad lazy setting is enabled. The writer’s dependency still determines what must go first.

A useful production question is what happens if traffic arrives as soon as a replica is admitted. Parsing a catalog on one request delays that request; a burst of price requests can leave multiple request threads waiting for the same initialization. If the file is missing permanently, repeated first-use attempts can generate repeated errors and log entries. If every replica needs the feature immediately, you have moved the work into the traffic window rather than removed it. Compare both startup time and first-use latency, including with concurrent requests and with bad input.

Initialization also has a boundary. `@DependsOn` waits for the prerequisite bean’s creation to complete. If that bean merely submits a job to another thread and returns, the annotation does not wait for the job. If the dependent bean truly needs the result, return the result from a synchronous prerequisite or use an explicit completion signal and tie traffic admission to it.

**Key points**
- Prefer a direct dependency when the consumer can use the prerequisite object.
- Use `@DependsOn` for a named initialization side effect, not to wait for background work.
- Use `@Lazy(false)` for required eager beans when applying Boot’s broad lazy default.
- Measure cold requests as well as startup, and decide which failures must stop deployment.

## What Lazy Initialization and Startup Order Is NOT

```mermaid
flowchart LR
    Q["Choose the guarantee"]
    Q --> S["Scope: how many instances"]
    Q --> D["Dependency: what must exist first"]
    Q --> R["Readiness: may traffic enter"]
```

1. Start at **Choose the guarantee**. A change that starts the JVM faster does not by itself answer how many objects exist, which object precedes another, or when a replica should receive traffic.
2. Follow **Scope: how many instances** when the question is about the lifetime and reuse of objects. A lazy singleton remains a singleton.
3. Follow **Dependency: what must exist first** when one component needs another object or its initialization side effect. Supply the dependency instead of relying on a sort order.
4. Follow **Readiness: may traffic enter** when the question is whether this replica can serve the work it will receive. Judge that from required capabilities, not from the presence of a process or an open socket.

### It Is Not a Different Scope

A *scope* defines how Spring stores and reuses instances. Eager and lazy singletons differ in when their one shared instance is first created, not in how many requests share it. Calling `getObject()` from every request does not read the file every time. It asks the factory for the singleton each time. Replacing the file after a successful load also does not refresh the in-memory snapshot; reloading is a separate design decision.

### It Is Not a Sort Order

A lower `@Order` value can put a handler earlier in an ordered list. It does not make that handler’s constructor finish before another bean’s constructor. There is also a distinct lifecycle for components that need to be *started* after creation. For example, `SmartLifecycle` phases coordinate start and stop callbacks. A phase is not a substitute for a dependency needed inside a constructor.

### It Is Not a Readiness Check

*Readiness* is whether a running replica should receive traffic. A listening port proves the server can accept connections, not that a lazy catalog is valid. Boot runs `ApplicationRunner` and `CommandLineRunner` callbacks after context refresh, when the web server can already be listening, and reports `ReadinessState.ACCEPTING_TRAFFIC` after the runners complete. If you use a runner to warm a required feature, make sure your deployment actually gates traffic on readiness rather than treating a successful TCP connection as sufficient. And if nothing ever checks the lazy catalog during startup, Boot’s readiness transition does not validate it for you.

**Key points**
- Lazy creation does not change scope or reload a singleton.
- Sorting objects and starting lifecycle components are separate from constructing dependencies.
- A listening port, an application readiness signal, and a successful feature call prove different things.

## Putting It All Together

Start with the supplier file in the project directory, then run the application with neither price profile active. In a second terminal, compare the shop request with two price requests.

```bash
printf '%s\n' 'MUG-1=1299' 'BAG-2=3499' > catalog.properties
mvn spring-boot:run
```

```bash
curl -i http://localhost:8080/shop
curl -i http://localhost:8080/prices/MUG-1
curl -i http://localhost:8080/prices/MUG-1
```

The shop request returns the store name without reading the catalog. The first price request returns HTTP 200 with `1299` and triggers the catalog-read log message. The second returns the same price without another read. A request for an unknown code after a successful load returns HTTP 404. That is a valid lookup with no matching product, not a failure to initialize the catalog.

Now use a path that does not exist. Stop the previous application before each run. In the first run below, `/shop` still responds, but a price request fails with HTTP 500 in this example. In the second run, the same missing file prevents refresh from completing, so that application instance never opens its listening port. Only the lookup timing changed.

```bash
mvn spring-boot:run \
  -Dspring-boot.run.arguments=--pricing.catalog-path=./missing-catalog.properties

mvn spring-boot:run \
  -Dspring-boot.run.profiles=direct-catalog \
  -Dspring-boot.run.arguments=--pricing.catalog-path=./missing-catalog.properties
```

```mermaid
flowchart LR
    Q["Are prices required when traffic starts?"]
    Q -->|"Yes"| E["Load during startup"]
    Q -->|"No"| L["Load on first price lookup"]
    E --> V["Verify bad input blocks startup"]
    L --> C["Verify cold requests and errors"]
```

1. Start at **Are prices required when traffic starts?** Answer from the replica’s job, not from a preference for a short startup log.
2. If yes, choose **Load during startup**. Direct injection into an eager endpoint achieves that here. For a policy that should hold regardless of which endpoint consumes the catalog, make the catalog definition itself eager.
3. From **Load during startup**, reach **Verify bad input blocks startup**. Test with a missing or malformed catalog so you know the required check cannot be bypassed by an accidental change in the bean graph.
4. If no, choose **Load on first price lookup**. A lazy definition and a deferred lookup let the independent shop route remain available.
5. From **Load on first price lookup**, reach **Verify cold requests and errors**. Test the first request separately from warm requests, test overlapping cold requests, and verify that a catalog failure is distinguishable from an unknown product.

Keep the choice near the bean and its consumer. The provider tells a reader where the preview application first needs prices. An eager definition tells a production operator what a successful refresh has verified. Neither is universally better; each puts the cost and the failure at the point where that deployment can handle them.

**Key points**
- Keep required capabilities eager and defer optional work at an explicit lookup point.
- Test the same broken input in both startup modes to verify where failure occurs.
- Judge a lazy change by startup behavior, first-use behavior, and what happens when initialization fails.
