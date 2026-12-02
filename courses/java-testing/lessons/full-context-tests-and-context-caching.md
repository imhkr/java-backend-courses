# Full Context Tests and Context Caching

A checkout release starts charging $4.99 on a $50.00 order. The shipping unit tests still pass: they construct the fee policy with a threshold of 5,000 cents, while the application reads a different threshold from `application.yml`. The policy is correct. The configuration the application ships with is not.

You add a test that starts the application and sends `GET /shipping/fee?subtotalCents=5000`. It exercises the Spring application context: the container that creates and connects application objects, called beans. The new test fails because the real configuration reaches the real policy.

A teammate adds a second test class for a 4,999-cent order. Both classes need the same application, but one repeats the fee threshold as a test-only property. Now that class can miss a regression in the shipped configuration, and Spring can start a separate application for what was meant to be the same test setup.

You remove the unnecessary override and give both classes one shared configuration. The first class that needs the application pays the startup cost. The other can use the same application context, while both still make and check their own HTTP requests.

**A full-context test loads the configured Spring application rather than one selected layer, and context caching lets tests with the same merged configuration reuse that application context within one Java virtual machine (JVM).**

## Choose the Test Boundary

A test boundary determines which parts of the system the test exercises together. A unit test can tell you whether `ShippingPolicy` waives the fee at exactly 5,000 cents. It cannot tell you whether Spring bound that value from the application’s configuration or whether the HTTP route calls the policy at all.

```mermaid
flowchart LR
    Unit["Unit test"] --> Direct["Policy with supplied settings"]
    Full["Full-context test"] --> Port["Local HTTP port"]
    Port --> Controller["ShippingController"]
    Controller --> Policy["ShippingPolicy"]
    Policy --> Settings["Bound ShippingProperties"]
```
1. The **Unit test** calls the **Policy with supplied settings** directly. It supplies the threshold itself, so a failure points to the fee calculation, not application setup.
2. The **Full-context test** sends a request to the **Local HTTP port**, where the embedded server accepts a real connection.
3. The **Local HTTP port** receives an HTTP request that Spring MVC routes to `ShippingController`. MVC converts the query value to an integer before it invokes the controller.
4. `ShippingController` delegates the calculation to `ShippingPolicy`. The test checks that the application connects those two objects correctly.
5. `ShippingPolicy` uses `Bound ShippingProperties`: values Spring has converted from configuration into a Java object. The response therefore depends on the application’s effective settings, not a policy object built by the test.

A test slice loads a selected part of the application, such as MVC, rather than the whole configuration. Use a slice when the question is about request binding or response formatting and you do not need the real collaborators. Use a full context when the failure could be in the connection between layers: configuration binding, bean selection, or a request passing through the application’s actual components.

A full context does not require a listening socket. `@SpringBootTest` defaults to `MOCK`, which gives a servlet application a test web environment without starting its embedded HTTP listener. `RANDOM_PORT` starts the embedded server and lets the operating system choose an available port. Use it when listening and handling real HTTP are part of the claim. Avoid assigning every test the same fixed port: two workers starting at once can compete for it.

“Full” describes the configuration boundary, not the amount of infrastructure in the test. This shipping application has no database or broker. In a larger application, which beans exist depends on the selected configuration, classpath, and active profiles. A profile is a named condition that can select configuration or beans. A full-context test proves something about the combination it actually starts, not every combination you deploy.

**Key points**
- Test fee arithmetic directly; load Spring when the wiring or configuration is part of the claim.
- Choose `MOCK` for a full servlet context without a listener and `RANDOM_PORT` for real HTTP.
- A full context exercises one effective application configuration, not every deployment configuration.

## Share One Test Configuration

The example has one application configuration and two independent tests. One checks the price immediately below the boundary; the other checks the price exactly at it. Neither supplies the threshold itself.

```mermaid
flowchart LR
    Paid["ShippingPaidFeeTest"] --> Shared["@ShippingIntegrationTest"]
    Free["ShippingFreeFeeTest"] --> Shared
    Shared --> Boot["ShippingApplication"]
    Boot --> Config["application.yml"]
```
1. `ShippingPaidFeeTest` uses `@ShippingIntegrationTest` to select the application and HTTP test settings.
2. `ShippingFreeFeeTest` uses the same `@ShippingIntegrationTest`. It changes the subtotal, not the startup configuration.
3. `@ShippingIntegrationTest` names `ShippingApplication` explicitly so both classes start from the same application entry point.
4. `ShippingApplication` runs with the shipping settings from `application.yml`. The tests verify those defaults instead of copying them into test properties.

Use this `pom.xml` with Java 25. The web starter supplies Spring MVC and embedded Tomcat; the web test starter supplies Spring’s test support and the assertion and test libraries used here.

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
    <artifactId>shipping</artifactId>
    <version>1.0.0-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

Put the application types under `src/main/java/com/example/shipping`, each in its own file. The application registers `ShippingProperties` so Spring Boot can bind the `shipping` settings to it.

```java
package com.example.shipping;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(ShippingProperties.class)
public class ShippingApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShippingApplication.class, args);
    }
}
```

```java
package com.example.shipping;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("shipping")
public record ShippingProperties(int freeAtCents, int standardFeeCents) {}
```

Put the prices in `src/main/resources/application.yml`. Using integer cents keeps this example focused on the boundary rather than decimal rounding.

```yaml
shipping:
  free-at-cents: 5000
  standard-fee-cents: 499
```

The policy owns the threshold comparison. The controller owns the translation from an HTTP query value to a policy call and returns the fee in cents as plain text.

```java
package com.example.shipping;

import org.springframework.stereotype.Service;

@Service
public class ShippingPolicy {

    private final ShippingProperties properties;

    public ShippingPolicy(ShippingProperties properties) {
        this.properties = properties;
    }

    public int feeFor(int subtotalCents) {
        return subtotalCents >= properties.freeAtCents()
                ? 0
                : properties.standardFeeCents();
    }
}
```

```java
package com.example.shipping;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ShippingController {

    private final ShippingPolicy policy;

    public ShippingController(ShippingPolicy policy) {
        this.policy = policy;
    }

    @GetMapping(value = "/shipping/fee", produces = MediaType.TEXT_PLAIN_VALUE)
    public String fee(@RequestParam("subtotalCents") int subtotalCents) {
        return Integer.toString(policy.feeFor(subtotalCents));
    }
}
```

Put the following types under `src/test/java/com/example/shipping`. `@ShippingIntegrationTest` is a composed annotation: it gives a recurring set of test settings one name. It requests a real server bound to the loopback address, which is reachable from the same machine. It does not override the shipping prices.

```java
package com.example.shipping;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

import org.springframework.boot.test.context.SpringBootTest;

@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@SpringBootTest(
        classes = ShippingApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = "server.address=127.0.0.1") // Share server settings, not business overrides.
public @interface ShippingIntegrationTest {}
```

`ShippingHttp` sends the actual request using the JDK client. Its timeouts bound the wait for a connection and response; the test does not hang indefinitely when it cannot reach the server.

```java
package com.example.shipping;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

final class ShippingHttp {

    private final URI baseUri;

    ShippingHttp(int port) {
        this.baseUri = URI.create("http://127.0.0.1:" + port);
    }

    HttpResponse<String> feeFor(int subtotalCents) throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(
                        baseUri.resolve("/shipping/fee?subtotalCents=" + subtotalCents))
                .timeout(Duration.ofSeconds(10))
                .GET()
                .build();

        try (var client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .build()) {
            return client.send(request, HttpResponse.BodyHandlers.ofString());
        }
    }
}
```

`@LocalServerPort` supplies the port the server actually bound. Each test checks the status as well as the body: receiving a response is not enough if the route failed before it reached the policy.

```java
package com.example.shipping;

import java.io.IOException;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.server.LocalServerPort;

import static org.assertj.core.api.Assertions.assertThat;

@ShippingIntegrationTest
class ShippingPaidFeeTest {

    private final ShippingHttp shipping;

    @Autowired
    ShippingPaidFeeTest(@LocalServerPort int port) {
        this.shipping = new ShippingHttp(port);
    }

    @Test
    void chargesBelowTheThreshold() throws IOException, InterruptedException {
        var response = shipping.feeFor(4999);

        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("499");
    }
}
```

```java
package com.example.shipping;

import java.io.IOException;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.server.LocalServerPort;

import static org.assertj.core.api.Assertions.assertThat;

@ShippingIntegrationTest
class ShippingFreeFeeTest {

    private final ShippingHttp shipping;

    @Autowired
    ShippingFreeFeeTest(@LocalServerPort int port) {
        this.shipping = new ShippingHttp(port);
    }

    @Test
    void waivesTheFeeAtTheThreshold() throws IOException, InterruptedException {
        var response = shipping.feeFor(5000); // Change the request, not the context.

        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("0");
    }
}
```

The two classes make cross-class reuse visible. You do not need one class per boundary value in a real suite. Group tests by behavior, and let the shared annotation describe the startup settings they have in common.

**Key points**
- Share startup settings through a composed annotation; vary scenarios through request inputs.
- Use `@LocalServerPort` rather than guessing or reserving a port.
- Keep business defaults in `application.yml` when the goal is to test what the application ships.

## Under the Hood

`@SpringBootTest` connects JUnit to Spring through `SpringExtension`, a JUnit extension that participates in test setup and parameter resolution. It also selects `SpringBootTestContextBootstrapper`. The bootstrapper builds the description of what to load; it does not start Tomcat just because JUnit discovered a test class.

Spring’s `TestContextManager` coordinates the test lifecycle. The test’s `TestContext` makes the application context available when a listener or the extension needs it. In this example, resolving the constructor needs a context because `@LocalServerPort` reads a value made available by the running server. A test listener can request the context earlier, so the constructor is not necessarily where the first lookup occurs.

```mermaid
sequenceDiagram
    participant Ext as SpringExtension
    participant Test as TestContext
    participant Del as Cache delegate
    participant Cache as Context cache
    participant Boot as Boot loader
    participant Run as SpringApplication
    participant App as Application context

    Ext->>Test: Request application context
    Test->>Del: Request context for merged configuration
    Del->>Cache: Look up key
    alt Cache hit
        Cache-->>Del: Return existing context
    else Cache miss
        Cache-->>Del: No context for key
        Del->>Cache: Read failure count for key
        Cache-->>Del: Return failure count
        break Failure threshold reached
            Del-->>Test: Throw without loading
            Test-->>Ext: Propagate failure
        end
        Del->>Cache: Load and cache using callback
        opt Cache at capacity
            Cache->>Cache: Evict and close least recently used context
        end
        Cache->>Del: Invoke load callback
        Del->>Boot: Load configuration
        Boot->>Run: Run application with test configuration
        Run->>App: Create and refresh context
        App-->>Run: Refresh complete
        Run-->>Boot: Return context after successful startup
        Boot-->>Del: Return loaded context
        Del-->>Cache: Return loaded context from callback
        Cache->>Cache: Store successful result
        Cache-->>Del: Return loaded context
    end
    Del-->>Test: Supply context
    Test-->>Ext: Supply context
```
1. `SpringExtension` requests the application context through `TestContext`, which passes the merged configuration to `DefaultCacheAwareContextLoaderDelegate`.
2. The **Cache delegate** looks up that configuration in the **Context cache**. The cache stores contexts by configuration, not by test method.
3. On a **Cache hit**, the cache returns the existing context without invoking the **Boot loader**.
4. On a **Cache miss**, the delegate checks the failure count. If the threshold has been reached, it throws without loading. Otherwise, it supplies a load callback to the cache. The default cache makes room if necessary before invoking that callback.
5. The callback invokes `SpringBootContextLoader`, which uses `SpringApplication` to create and refresh the context. Refresh prepares the bean factory and starts the relevant application services.
6. If startup succeeds, the callback returns the loaded context to the cache, which stores it. A failed load does not produce a cached context.
7. The delegate returns the context through `TestContext`. On this path, `SpringExtension` can now resolve the port so JUnit can construct the test instance.

### What Spring compares

The cache key is a `MergedContextConfiguration`: a description assembled from the test annotations, inherited settings, and framework contributions. Its equality check compares configuration classes and resource locations, initializer classes, active profiles, property source descriptors and inline properties, the context loader, and any parent configuration. It also compares context customizers: objects that describe extra setup Spring or Boot will apply. Web-specific merged configuration can carry additional settings, such as a web resource base path.

The test class name is not what decides equality. `ShippingPaidFeeTest` and `ShippingFreeFeeTest` can have equal keys because their startup inputs match. Their method names, request URLs, and assertions do not affect the key. Conversely, two contexts can resolve a property to the same value and still have different keys: the lookup compares the configuration descriptions before it has a loaded application to inspect.

The default cache is a shared, in-memory `DefaultContextCache`. It maps merged configurations to contexts and tracks hits and misses. A hit reuses the existing context and its singleton beans. A singleton bean is one shared instance per bean definition in that context. Spring does not recreate those objects merely because the next test lives in another class.

### What a miss pays for

`SpringApplication` prepares the environment, including the values loaded from `application.yml`, then creates the servlet application context. That context already has a `DefaultListableBeanFactory`, which holds the bean definitions and manages bean instances. During `AbstractApplicationContext.refresh()`, Spring processes configuration and discovers the controller and policy. It creates the configuration properties object and supplies the required dependencies when it constructs those beans.

The server has a separate startup step. `ServletWebServerApplicationContext.onRefresh()` creates the embedded Tomcat server, but Boot removes Tomcat’s connectors during initialization. A connector is the server component that accepts HTTP connections. The listener is not ready just because the Tomcat object exists. Spring finishes initializing the remaining non-lazy singletons, and `WebServerStartStopLifecycle` starts the web server during `finishRefresh()`. The server then listens on the assigned port. `@LocalServerPort` resolves the resulting `local.server.port` value, not the requested port of `0`.

This work happens as part of loading the context for the test. Once the test sends a request, Tomcat handles it on a server thread, separate from the JUnit thread waiting for the response. Spring MVC’s `DispatcherServlet` dispatches the request to the mapped controller, and MVC binds `subtotalCents` before invoking it. The cache does not handle that request. It saved the work of rebuilding the application that handles it.

### See It Yourself

Run just the two example classes in one reusable Maven Surefire fork. A fork is a separate JVM that executes tests.

```bash
mvn -Dtest=ShippingPaidFeeTest,ShippingFreeFeeTest \
    -DforkCount=1 -DreuseForks=true \
    -Dlogging.level.org.springframework.test.context.cache=DEBUG \
    test
```

Inspect the cache log for `size`, `missCount`, and `hitCount`. In this isolated example, expect one successful context load for the two classes and multiple cache hits. Do not expect exactly one hit per test: listeners and the extension can look up the context several times. To see the distinction in a debugger, break in `DefaultCacheAwareContextLoaderDelegate.loadContext()` and in `SpringBootContextLoader.loadContext()`. The first breakpoint catches lookups; the second catches loads.

**Key points**
- Spring compares merged configuration before it starts the application.
- A cache hit avoids a new context refresh; a successful cold load pays for bean setup and, in this mode, server startup.
- Read cache statistics as lookup counts, not as counts of test classes or test methods.

## Prevent Cache Churn

Cache churn is repeated loading because tests keep asking for different configurations or because a context is no longer cached when a later test needs it. It often appears first as a slow build: each test method is quick, but the suite spends much of its time starting applications.

```mermaid
flowchart LR
    Next["Next context lookup"] --> Match{"Matching key still cached?"}
    Match -->|Yes| Reuse["Reuse existing context"]
    Match -->|No| Threshold{"Failure threshold reached?"}
    Threshold -->|Yes| Skip["Skip load and report failure"]
    Threshold -->|No| Capacity{"Cache at capacity?"}
    Capacity -->|Yes| Evict["Evict and close least recently used context"]
    Capacity -->|No| Load["Load application context"]
    Evict --> Load
    Load -->|Success| Store["Cache loaded context"]
    Load -->|Failure| Fail["Record and report load failure"]
```
1. The **Next context lookup** asks **Matching key still cached?** A key can be absent because its context has never loaded or because it was removed.
2. On **Yes**, Spring can **Reuse existing context** without loading the application again.
3. On **No**, Spring checks the failure threshold for that key. If it has been reached, Spring skips the load and reports the failure.
4. If a load is permitted and the cache is at capacity, Spring removes and closes the least recently used context before starting the new one.
5. Spring caches the new context only if it loads successfully. A failed startup does not leave a usable context for the next test.

A common mistake is to pin a property that already has the required value. This test still checks the boundary, but it no longer checks the threshold the application ships. The extra inline property also changes the key even when its value happens to match `application.yml`.

```java
package com.example.shipping;

import java.io.IOException;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(
        classes = ShippingApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "server.address=127.0.0.1",
            "shipping.free-at-cents=5000" // Wrong: masks the shipped value and changes the key.
        })
class ShippingRedundantOverrideTest {

    private final ShippingHttp shipping;

    @Autowired
    ShippingRedundantOverrideTest(@LocalServerPort int port) {
        this.shipping = new ShippingHttp(port);
    }

    @Test
    void waivesTheFeeAtThePinnedThreshold() throws IOException, InterruptedException {
        var response = shipping.feeFor(5000);

        assertThat(response.statusCode()).isEqualTo(200);
        assertThat(response.body()).isEqualTo("0");
    }
}
```

Use `ShippingFreeFeeTest` for the shipped-default check. If you just need to prove the policy also works with a 6,000-cent threshold, test that policy directly. If you need to prove that Spring binds an alternate deployment configuration correctly, a separate context is warranted. Share that deliberate configuration among the tests that need it rather than forcing them into the default one.

Watch for less obvious differences when apparently identical tests miss. Inline property strings are part of the key, so use consistent spelling and formatting. A bean override replaces an application bean for a test; test-specific overrides such as `@MockitoBean` can change the set of context customizers and prevent sharing. Methods declared with `@DynamicPropertySource` also contribute to customization. Do not assume a supplier returning a different value later will, by itself, force Spring to create a different context.

The default cache capacity is 32 contexts. That is not a limit on test classes. If a suite cycles through more configurations than fit, useful contexts can be evicted before they are used again. Repeated startup costs CPU, heap, and sometimes database connections. Raising the limit can reduce reloads, but it can also keep more objects and resources in memory across the suite. First remove accidental configuration differences. Then measure whether a larger cache helps on the build worker that has to run it.

```bash
mvn -Dspring.test.context.cache.maxSize=48 \
    -Dlogging.level.org.springframework.test.context.cache=DEBUG \
    test
```

Treat `48` as an experiment, not a target. Set the limit as a test JVM system property, not as application configuration. If the suite instead reports that a context load was skipped after an earlier failure, find the first startup exception for that key. Spring’s default context failure threshold is one failed load attempt per key; increasing cache capacity will not fix a missing dependency or an invalid property.

**Key points**
- Equivalent effective settings do not guarantee equal cache keys.
- Remove accidental overrides before increasing cache capacity.
- When Spring skips a load after a failure, diagnose the first startup error for that key.

## What Context Caching Is NOT

### A Fresh Fixture for Every Test

A fixture is the data and objects a test starts with. JUnit can construct fresh test objects while Spring reuses the same application objects. In this example that is safe: the controller and policy keep no mutable request state, and the properties record is immutable. In a service that stores edits in a singleton map, a later test can observe an earlier test’s entries even though its own test object is new.

`@DirtiesContext` tells Spring that the context is no longer safe to reuse. It removes and closes the affected context so a later lookup must load another one. Applying it to the read-only shipping request is the wrong fix for a problem the example does not have.

```java
package com.example.shipping;

import java.io.IOException;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.annotation.DirtiesContext;

import static org.assertj.core.api.Assertions.assertThat;

@ShippingIntegrationTest
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_EACH_TEST_METHOD) // Wrong: no state to reset.
class ShippingNeedlesslyDirtyTest {

    private final ShippingHttp shipping;

    @Autowired
    ShippingNeedlesslyDirtyTest(@LocalServerPort int port) {
        this.shipping = new ShippingHttp(port);
    }

    @Test
    void readsTheStandardFee() throws IOException, InterruptedException {
        assertThat(shipping.feeFor(4999).body()).isEqualTo("499");
    }
}
```

The right version is `ShippingPaidFeeTest`: it exercises the same route and leaves the context usable. For a stateful feature, reset the data you own or give each test distinct data. Reserve `@DirtiesContext` for cases where a test changes the application context or leaves a bean in a state you cannot reliably restore. If tests run in parallel, do not close a shared context while another test depends on it.

### A Transaction Rollback Across HTTP

A transaction groups database operations so they commit or roll back together. With a suitable transaction manager, Spring can open a test-managed transaction on the test thread and roll it back afterward. A request to a real server is handled on a different thread. The server does not inherit the test’s transaction.

```mermaid
sequenceDiagram
    participant Test as Test thread
    participant Server as Server thread
    participant Db as Database

    Test->>Db: Begin transaction A
    Test->>Server: Send create order request
    Server->>Db: Write order in transaction B
    Server->>Db: Commit transaction B
    Server-->>Test: Return success
    Test->>Db: Roll back transaction A
```
1. The **Test thread** starts transaction A against the **Database**. This is the transaction Spring can roll back when the test finishes.
2. The **Test thread** sends a create-order request to the **Server thread**. The HTTP request does not carry transaction A.
3. The **Server thread** writes the order to the **Database** in its own transaction B.
4. The **Server thread** commits transaction B. The write is now independent of what happens to transaction A.
5. The **Server thread** returns success to the **Test thread** after the application write completes.
6. The **Test thread** rolls back transaction A. The order committed by transaction B remains in the **Database**.

The shipping example has no database, but the distinction matters as soon as you add a write endpoint. If an HTTP test needs rows the server can see, commit its setup data. For cleanup, delete only the rows the test owns, or give parallel workers isolated databases or schemas. Rebuilding the context does not undo a commit to an external database.

### A Cache Shared by Build Workers

Context reuse is local to the test JVM. If Surefire runs two classes in separate forks, equal keys do not help them share an application. Test order is not a substitute for reuse either: each class must pass when run by itself, where its first lookup starts with an empty cache.

More workers can reduce wall-clock time when the suite has enough independent work. They can also multiply memory use and application startups when each worker needs the same expensive context. Compare execution time and resource use before reducing or increasing worker count. A high cache hit rate is useful only if the build is still fast and the tests are still isolated.

**Key points**
- Sharing Spring beans does not imply that mutable test data resets.
- Rolling back a test-thread transaction does not undo a real server’s commit.
- Separate JVMs have separate caches; never make a test depend on a previous class.

## Putting It All Together

When you add a test, start with the failure it should catch. “A shipped threshold of 5,001 cents breaks the promise of free shipping at $50.00” crosses configuration, routing, and business policy. “At any threshold, equality waives the fee” is a policy rule. The first warrants the shared HTTP test setup; the second can run without Spring.

```mermaid
flowchart LR
    Change["New shipping behavior"] --> Wiring{"Needs Spring wiring?"}
    Wiring -->|No| Unit["Test the policy directly"]
    Wiring -->|Yes| Config{"Needs different startup settings?"}
    Config -->|No| Shared["Use ShippingIntegrationTest"]
    Config -->|Yes| Separate["Name the alternate configuration"]
```
1. For **New shipping behavior**, ask **Needs Spring wiring?** Identify whether the bug could live in how the application creates, configures, or connects its beans.
2. On **No**, **Test the policy directly**. Supply the settings and assert the calculation without starting Spring.
3. On **Yes**, ask **Needs different startup settings?** A new request value or expected response does not, by itself, require another context.
4. On **No**, **Use ShippingIntegrationTest**. Keep the same application configuration and give the test its own input and assertions.
5. On **Yes**, **Name the alternate configuration** so that tests exercising the same difference can share it and readers can see why it exists.

Run the free-shipping class on its own to check that it needs no earlier test. Then run the suite together to exercise context reuse.

```bash
mvn -Dtest=ShippingFreeFeeTest test
mvn test
```

If the suite slows down, use the cache log to distinguish two different problems. Many cold loads point to different keys, eviction, or separate workers. A small number of loads with slow tests points elsewhere: request handling, setup data, or a dependency that the application waits on. The cache can remove repeat startup work; it cannot make a slow request faster.

The shipping tests earn their place because they protect a boundary the unit test cannot see. They preserve that claim when they share a context: each sends a real request, each checks its own result, and neither changes the settings that the test is meant to verify.

**Key points**
- Use full-context tests for failures that can occur between configured parts of the application.
- Reuse an existing configuration when only the scenario changes; create another when the startup difference matters.
- Check independence in isolation and diagnose startup cost with cache statistics across the suite.
