# @ConfigurationProperties

At 9 a.m., the warehouse API starts sending stock lookups to a partner that is responding slowly. The on-call engineer sets `warehouse.client.request-timeout` to `750ms`. The application starts, but requests still wait two seconds. The HTTP client reads a different key, and its fallback hides the mismatch.

The problem is not that the setting lives outside Java. It is that several classes read pieces of the same configuration, each with its own spelling, fallback, and idea of what counts as a valid value. To find the actual timeout, you have to trace the code that builds the HTTP request.

Now give those settings one home: a Java record named `WarehouseClientProperties`. The record holds a `URI` for the partner address and a `Duration` for the request timeout. A duration is an amount of time with a unit, so `750ms` and `2s` need no conversion arithmetic in the HTTP client.

When the deployment uses a misspelled key or a nonpositive timeout, the application fails during startup instead of quietly taking traffic with a bad setting. The HTTP client receives the checked record and uses its timeout directly. You still need to decide what the timeout should be, but there is only one place to check what it is.

**`@ConfigurationProperties` tells Spring Boot to bind a named group of external settings to a Java object with typed fields.**

## Give Related Settings One Owner

A *property* is a named configuration value. In `warehouse.client.request-timeout`, `warehouse.client` is the *prefix*: the shared beginning of every property name owned by this client. `request-timeout` is the name of one setting within that group. Own the prefix where you own the behavior. The warehouse client should own its timeout; it should not also own the database connection pool size.

*Binding* means taking those named values, converting them to the Java types you declared, and constructing or filling the object that holds them. `750ms` becomes a `Duration`. The URL becomes a `URI`. These conversions answer “Can Java represent this input?” They do not answer “Is this input acceptable for our client?” A negative duration is representable, but it is not an acceptable request timeout. That second question is *validation*.

```mermaid
flowchart LR
    A["Prefix: warehouse.client"] --> B["Properties record"]
    B --> C["WarehouseAvailabilityClient"]
    C --> D["HTTP request"]
```

1. **Prefix: warehouse.client** groups the partner address and timeout under one name. Operators use that group when configuring the deployment.
2. **Properties record** receives the values under the prefix as Java types. It is where the application checks rules specific to those settings.
3. **WarehouseAvailabilityClient** receives the record through its constructor. It does not look up keys or supply a second set of defaults.
4. **HTTP request** uses the address and timeout from the client. Applying the values here is what makes changing configuration affect behavior.

The record is a contract between deployment and code. A required field means a deployment must provide it; a default means the application has an intentional behavior when it is left out. For this client, an address is required because guessing which warehouse system to call can send traffic to the wrong place. The timeout has a `750ms` default because the team has chosen a starting budget for stock lookups. A default should be a decision you can explain, not a way to conceal missing configuration.

Grouping also makes configuration review easier. If a pull request changes the Java type from `Duration` to `int`, the team can ask what happened to the time unit. If it adds a setting, reviewers can see who will use it and what happens when it is omitted. None of that requires reading the networking code first.

**Key points**
- Choose a prefix for one component’s settings, not for an entire application.
- Binding converts input to Java types; validation checks what your application will accept.
- Default a setting only when leaving it out has a deliberate, safe meaning.

## Bind and Use the Settings

Start with a Maven application using `spring-boot-starter-parent` version `4.2.0`, Java release `25`, and `org.springframework.boot:spring-boot-maven-plugin`. The example uses the Boot core starter and the JDK HTTP client; you do not need a web starter to send an outbound request. Add the configuration processor as a compile-time tool, not as something the running application needs.

For a Maven build that inherits plugin management from the Boot parent, these are the relevant dependency and compiler plugin entries. The explicit processor path lets the compiler run the processor on Java 25. It generates metadata, a description of the property names and types that editors can use for completion. Binding does not read that metadata to discover the record.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter</artifactId>
    </dependency>
</dependencies>
<build>
    <plugins>
        <plugin>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-maven-plugin</artifactId>
        </plugin>
        <plugin>
            <groupId>org.apache.maven.plugins</groupId>
            <artifactId>maven-compiler-plugin</artifactId>
            <configuration>
                <parameters>true</parameters>
                <annotationProcessorPaths>
                    <path>
                        <groupId>org.springframework.boot</groupId>
                        <artifactId>spring-boot-configuration-processor</artifactId>
                    </path>
                </annotationProcessorPaths>
            </configuration>
        </plugin>
    </plugins>
</build>
```

Here is the initial configuration. Keep the property names in lowercase, with hyphens between words. `example.com` is a placeholder; use the real partner address in a deployment that makes requests.

```yaml
warehouse:
  client:
    base-url: "https://warehouse.example.com/"
    request-timeout: "750ms"
```

The record below uses a *compact constructor*: a record constructor that checks the parameters before Java assigns them to the record components. `@DefaultValue` supplies the timeout when the setting is absent. This example deliberately treats the base URL as an origin, meaning a scheme and host with an optional port, rather than as a path prefix. The rule matches the way the HTTP client resolves its endpoint.

```java
package com.example.warehouse;

import java.net.URI;
import java.time.Duration;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

@ConfigurationProperties(prefix = "warehouse.client", ignoreUnknownFields = false)
public record WarehouseClientProperties(
        URI baseUrl,
        @DefaultValue("750ms") Duration requestTimeout) {

    public WarehouseClientProperties {
        if (baseUrl == null
                || !"https".equalsIgnoreCase(baseUrl.getScheme())
                || baseUrl.getHost() == null
                || baseUrl.getPort() == 0
                || baseUrl.getPort() > 65535
                || baseUrl.getRawUserInfo() != null
                || baseUrl.getRawQuery() != null
                || baseUrl.getRawFragment() != null
                || !("/".equals(baseUrl.getRawPath()) || "".equals(baseUrl.getRawPath()))) {
            throw new IllegalArgumentException(
                    "warehouse.client.base-url must be an HTTPS origin");
        }
        if (requestTimeout == null || requestTimeout.isZero() || requestTimeout.isNegative()) {
            throw new IllegalArgumentException(
                    "warehouse.client.request-timeout must be positive");
        }
    }
}
```

`ignoreUnknownFields = false` asks Boot to reject properties it finds under this prefix but cannot bind. That is useful for an application-owned group with a small, well-defined set of keys. A misplaced key outside the prefix is not covered by this check. Likewise, constructor checks are not a requirement of `@ConfigurationProperties`; they are a dependency-free way to enforce this example’s rules. Put a setting name in each error so the operator knows where to look, without putting the supplied value in the message.

Use `@EnableConfigurationProperties` to register this particular record as a Spring *bean*, an object managed by the application context. The context is Spring’s registry and lifecycle manager for those objects. The application also registers one reusable JDK `HttpClient`; the service does not create a new client for each lookup.

```java
package com.example.warehouse;

import java.net.http.HttpClient;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
@EnableConfigurationProperties(WarehouseClientProperties.class)
public class WarehouseApplication {

    public static void main(String[] args) {
        SpringApplication.run(WarehouseApplication.class, args);
    }

    @Bean
    HttpClient warehouseHttpClient() {
        return HttpClient.newHttpClient();
    }
}
```

The client below is a component discovered under the application’s package. Spring supplies both dependencies through its constructor. The example partner endpoint returns `204` for an item in stock and `404` otherwise; other status codes are failures, not evidence that the item is out of stock. The item ID is a `UUID`, so its string form can be appended as a single path segment without accepting arbitrary URL text.

```java
package com.example.warehouse;

import java.io.IOException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.UUID;

import org.springframework.stereotype.Component;

@Component
public class WarehouseAvailabilityClient {

    private final WarehouseClientProperties properties;
    private final HttpClient httpClient;

    public WarehouseAvailabilityClient(
            WarehouseClientProperties properties, HttpClient httpClient) {
        this.properties = properties;
        this.httpClient = httpClient;
    }

    public boolean isInStock(UUID itemId) throws IOException, InterruptedException {
        var request = HttpRequest.newBuilder(
                        properties.baseUrl().resolve("/v1/availability/" + itemId))
                .timeout(properties.requestTimeout()) // Apply the bound value here.
                .GET()
                .build();

        var response = httpClient.send(request, HttpResponse.BodyHandlers.discarding());
        return switch (response.statusCode()) {
            case 204 -> true;
            case 404 -> false;
            default -> throw new IOException(
                    "Unexpected warehouse response status: " + response.statusCode());
        };
    }
}
```

```mermaid
flowchart TD
    A["WarehouseApplication"] --> B["WarehouseClientProperties"]
    A --> C["HttpClient"]
    B --> D["WarehouseAvailabilityClient"]
    C --> D
    D --> E["GET /v1/availability/{itemId}"]
```

1. **WarehouseApplication** explicitly registers **WarehouseClientProperties**, so Boot knows which record to bind.
2. **WarehouseApplication** defines the **HttpClient** bean so requests can reuse one configured client instance.
3. **WarehouseClientProperties** enters **WarehouseAvailabilityClient** through its constructor, supplying the checked origin and timeout.
4. **HttpClient** enters **WarehouseAvailabilityClient** through the same constructor, supplying the object that sends requests.
5. **WarehouseAvailabilityClient** builds **GET /v1/availability/{itemId}** when its method is called. Starting the application registers and constructs the client; it does not call the partner.

For one or two groups, explicit registration keeps the list visible. If you later have many groups under a known package, `@ConfigurationPropertiesScan` is the alternative that discovers them by package. Choose one registration approach for a given type. Do not add `@Component` to this record to try to make it bind: Spring’s ordinary component construction resolves constructor arguments as bean dependencies, whereas this record’s constructor arguments are external values.

**Key points**
- Use `@EnableConfigurationProperties` for an explicit list of types to bind.
- A record’s canonical constructor is where Boot supplies the converted values.
- The configuration processor helps editors; it is not required to bind properties at runtime.
- Apply the settings in the consumer; defining a timeout field does not enforce a timeout.

## Under the Hood

Follow one setting from `application.yml` to `.timeout(properties.requestTimeout())`. Two things happen at different times. At startup, Boot assembles the settings, registers the type, and constructs the record. On a stock lookup, the client reads a Java field through an accessor. It does not call the binder again.

```mermaid
sequenceDiagram
    participant App as SpringApplication
    participant Env as Environment
    participant Config as Spring configuration processing
    participant Reg as Boot registrar
    participant Factory as Bean factory
    participant Supplier as Settings instance supplier
    participant Bind as Boot Binder
    participant Sources as Adapted property sources
    participant Props as Settings record
    participant Client as WarehouseAvailabilityClient
    rect rgb(235, 245, 255)
        Note over App,Client: Startup
        App->>Env: Prepare property sources
        Config->>Reg: Invoke registrar imported by the enable annotation
        Reg->>Factory: Register settings bean definition
        Factory->>Supplier: Invoke supplier to create settings bean
        Supplier->>Bind: Bind via ConfigurationPropertiesBinder
        Bind->>Sources: Look up canonical property names
        Sources-->>Bind: Supply matching values in source order
        Bind->>Props: Invoke canonical constructor with converted values
        Props-->>Bind: Return constructed record
        Bind->>Bind: Check for unbound properties
        Bind-->>Supplier: Return bound record
        Supplier-->>Factory: Return settings instance
        Factory->>Client: Supply record as a constructor dependency
    end
    rect rgb(240, 250, 240)
        Note over Props,Client: Stock lookup
        Client->>Props: Call requestTimeout()
        Props-->>Client: Return the stored Duration
    end
```

1. **Boot** prepares the **Environment**, the Spring object that exposes the available configuration sources. It does this before the application’s ordinary beans are created.
2. While processing the application configuration, **Spring configuration processing** (`ConfigurationClassPostProcessor`) invokes Boot's **Registrar**, which `@EnableConfigurationProperties` imports.
3. The **Registrar** registers a bean definition for **Boot** to use. A bean definition is a recipe for creating an object, not the object itself.
4. During bean creation, **Boot** asks the **Binder** to create the settings bean. It needs that object, for example, before it can supply the client’s constructor arguments.
5. The **Binder** looks through configuration sources adapted from the **Environment** so it can match canonical names such as `warehouse.client.request-timeout`.
6. The **Environment** supplies the matching values through those sources. Source order determines which value wins when more than one source defines the same key.
7. The **Binder** converts the values and invokes the canonical constructor on **Settings**, the record type. The constructor gets a `URI` and a `Duration`, not YAML text.
8. **Settings** returns the checked record if its constructor succeeds. If a check throws, there is no record to return.
9. The **Binder** supplies the **Settings** bean to **Boot**, which makes the object available for injection.
10. On a lookup, the client running in **Boot** reads the timeout from **Settings**. The record accessor returns the already-bound `Duration`.

### From YAML to a property source

`SpringApplication.run` prepares the environment. A *property source* is a named collection of settings, such as values from a file or from environment variables. Boot’s `ConfigDataEnvironmentPostProcessor` processes config data, including application files, during environment preparation. For YAML, `YamlPropertySourceLoader` loads documents into property sources. The nested YAML structure makes the file pleasant to read; a property source exposes a key such as `warehouse.client.request-timeout` rather than requiring the consumer to walk YAML nodes.

Spring maintains an ordered collection of property sources. The binder works with Boot’s `ConfigurationPropertySource` abstractions adapted from those sources. This matters because binding names are canonical, while the source’s spelling can vary. The *relaxed binding* rules let Java’s `requestTimeout` match `request-timeout` in YAML. They handle supported naming variations, not spelling mistakes: `request-timout` does not become `request-timeout`.

### From annotation to object creation

During context refresh, Spring’s `ConfigurationClassPostProcessor` processes `WarehouseApplication` as configuration. `@EnableConfigurationProperties` imports Boot’s `EnableConfigurationPropertiesRegistrar`, an implementation of Spring’s `ImportBeanDefinitionRegistrar` interface. Registration adds a definition for `WarehouseClientProperties` to the bean factory, the part of the context that creates and supplies bean instances. At this point, registering the record has not checked the URL or made a partner call.

For this constructor-bound record, Boot registers the definition with an instance supplier, a callback the bean factory uses to get the instance. That callback goes through `ConfigurationPropertiesBinder` to Boot’s `Binder`. This is why the context does not try to find a `URI` bean and a `Duration` bean as dependencies of the record. The constructor describes configuration values, while the constructor of `WarehouseAvailabilityClient` describes bean dependencies. They look similar in Java and are created in different ways.

For this example there is no separate setter phase. `Binder` looks for named values for the record’s constructor parameters. Its conversion pipeline uses Boot’s application conversion support, which understands inputs such as `750ms`. For the absent timeout, the constructor-parameter default takes the same route: `@DefaultValue("750ms")` is text that must be converted before Java can pass it to the constructor. The record receives the converted values, runs its checks, and becomes the settings object.

With eager initialization, the normal default used here, the startup thread creates the singleton beans. A *singleton* in this context is one bean instance shared within the application context. A conversion failure, constructor exception, or strict unbound-property failure aborts creation of the settings bean and fails startup. The failing key and the underlying reason are more useful than the outer exception that reports that a dependent bean could not be created.

### From stored value to request

The record contains final references to an immutable `URI` and `Duration`. All calls to this client can read the same values without the application synchronizing access to the record. There is no polling thread to detect edits to the YAML file. In this application, a configuration change takes effect when you create a new application context, normally by restarting the process.

At runtime the thread calling `isInStock` creates a new request, applies the `Duration`, and waits in the synchronous `HttpClient.send` call. That wait is a feature of the HTTP call, not a cost of binding. The other distinction is equally important: a deadline on this JDK request is not a deadline for the whole business operation. Time spent before the call, and time spent on any later retry, belongs to a larger budget you have to design separately.

### See It Yourself

Put a breakpoint in the `WarehouseClientProperties` compact constructor and launch `WarehouseApplication` in a debugger. Inspect `baseUrl` and `requestTimeout`: the second parameter is already a `Duration`. The stack contains the binder and bean creation code, not the warehouse client’s request method. A breakpoint on `.timeout(properties.requestTimeout())` is reached only when a caller invokes `isInStock`.

Run the example once with the original file, once with a command-line override, and once with an input that cannot be converted. The first argument changes the typed timeout without changing Java. The second prevents the application from starting. These commands do not call the example address.

```bash
mvn spring-boot:run
mvn spring-boot:run -Dspring-boot.run.arguments=--warehouse.client.request-timeout=2s
mvn spring-boot:run -Dspring-boot.run.arguments=--warehouse.client.request-timeout=fast
```

Try `0ms` as another contrast. That string converts successfully, so you reach the constructor, but the constructor rejects it. `fast` fails earlier, during conversion. The distinction tells you whether to fix the input format or the input value.

**Key points**
- Boot prepares ordered property sources before it creates ordinary singleton beans.
- The registrar defines the bean; the binder resolves, converts, and passes values to its constructor.
- Conversion errors and constructor validation errors occur at different steps.
- A request reads the bound object, not the configuration file.

## Keep Bad Settings Out of Production

The easiest production failures to prevent are those that fail startup. The harder ones are values that look valid but make the system behave badly. Treat these as different cases: binding catches malformed input, validation catches violations of rules you declared, and planning for load catches consequences neither check can infer.

```mermaid
flowchart TD
    A["Settings at startup"] --> B{"Can Boot convert the inputs?"}
    B -->|No| C["Reject startup"]
    B -->|Yes| D{"Do the constructor checks pass?"}
    D -->|No| C
    D -->|Yes| G{"Does strict binding find unbound keys?"}
    G -->|Yes| C
    G -->|No| E["Start with accepted settings"]
    E --> F["Check behavior under load"]
```

1. **Settings at startup** are the inputs available to Boot after it prepares the property sources.
2. **Can Boot convert the inputs?** rejects malformed values such as `fast` before the constructor runs.
3. **Do the constructor checks pass?** rejects converted values that violate the client’s rules, such as a zero timeout.
4. **Does strict binding find unbound keys?** runs after successful construction and rejects startup if Boot finds unbound keys in this group.
5. **Start with accepted settings** means Boot accepted the configuration. It does not mean the external system is reachable.
6. **Check behavior under load** follows startup because accepted values can still be wrong for real traffic, particularly when the partner slows down.

### A misspelled key can look like a working deployment

Here is the wrong file. The mistake is one character. Without strict binding, the record could receive its `750ms` default while the operator thinks the deployment uses two seconds. With this lesson’s record, Boot reports an unbound property under the prefix and fails startup.

```yaml
warehouse:
  client:
    base-url: "https://warehouse.example.com/"
    request-timout: "2s" # Wrong: missing the second e in the timeout key.
```

Here is the corrected file, assuming the team deliberately chose two seconds:

```yaml
warehouse:
  client:
    base-url: "https://warehouse.example.com/"
    request-timeout: "2s" # This key binds to requestTimeout.
```

Strict binding also has a rollout cost. If you add a property to a shared deployment configuration before all application instances know about it, an old version restarted with the new configuration can refuse to start. That includes rolling back to an old version. Keep configuration compatible with every version that might start during a rollout, or deliver the new keys only to the versions that understand them. If several applications need a shared file, give each application its own prefix rather than changing the rules for unrelated consumers.

### An explicit time unit is not an explicit load budget

Write `750ms` or `2s`, not `750`, even if the unitless form would bind as milliseconds here. Units are for the person reviewing the change as much as for the converter. Conversely, `30s` has a perfectly clear unit and passes the example’s positivity check. It may still be the wrong answer. If the warehouse stalls, synchronous callers remain occupied while they wait. More lookups can pile up, holding request state and competing for outgoing connections. The failure can show up as latency in parts of the application that never read this property.

Choose the timeout with the caller’s deadline in mind. If the inbound operation has one second left to complete, a two-second warehouse request cannot fit inside it. If the team has a hard upper bound for partner calls, enforce that bound in the constructor as another `Duration` comparison. Otherwise, measure latency, timeout rates, and concurrent calls during slow-partner tests before changing the setting. A longer timeout can make one isolated call succeed while making a busy service less available.

### A valid URL is not a healthy dependency

The constructor enforces an HTTPS origin with no embedded credentials. It does not resolve DNS, establish a connection, or prove that the partner will serve the expected endpoint. Do not put a remote probe inside the constructor to make the validation feel more complete. A partner outage would then turn a settings check into a reason every new instance fails to start. Use an intentional health or runtime failure strategy for connectivity, and keep configuration checks local and deterministic.

Check what you log as well. A record’s generated `toString()` includes its component values. It is safe to print a deliberately selected timeout in a local exercise; it is not safe to develop a habit of printing whole settings objects. Tomorrow’s record might include a credential or a sensitive internal address. Report the property name and the condition it failed, and log only values you have chosen to expose.

**Key points**
- Strict binding catches unknown keys under the prefix, but old builds can reject new keys during rollouts.
- Write explicit units and choose timeout values for the full call budget, not just one successful request.
- Validate syntax and local rules at startup; check partner connectivity separately.
- Do not log entire configuration objects by default.

## What @ConfigurationProperties Is NOT

```mermaid
flowchart LR
    A["Typed settings bean"] --> B["Not scattered lookups"]
    A --> C["Not live reload"]
    A --> D["Not HTTP client setup"]
```

1. **Typed settings bean** means one Spring-managed object holds the values for the group. In this example the object is constructed and checked at startup.
2. **Not scattered lookups** contrasts injecting that object with interpreting individual keys throughout the business code.
3. **Not live reload** means the current bean does not change when a file on disk changes. Binding at startup and refreshing configuration while the application runs are separate designs.
4. **Not HTTP client setup** means the bean has no effect on the transport until the consumer applies the values to the request or client it builds.

### Not a replacement for all single-value injection

`@Value` is a Spring annotation that can inject an individual setting. It can be reasonable for one isolated property. The problematic pattern is using several independent lookups for fields that belong together, with fallback behavior copied into consumers. The class below compiles. It also ignores the timeout in the lesson’s original YAML because it asks for a different key.

```java
package com.example.warehouse;

import java.net.URI;
import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;

public class ScatteredWarehouseSettings {

    private final URI baseUrl;
    private final Duration requestTimeout;

    public ScatteredWarehouseSettings(
            @Value("${warehouse.client.base-url}") URI baseUrl,
            @Value("${warehouse.client.timeout:2000}") long timeoutMillis) { // Wrong key.
        this.baseUrl = baseUrl;
        this.requestTimeout = Duration.ofMillis(timeoutMillis);
    }

    public URI baseUrl() {
        return baseUrl;
    }

    public Duration requestTimeout() {
        return requestTimeout;
    }
}
```

If registered as a bean, that class would use two seconds with the original YAML because `warehouse.client.timeout` is absent, not because the configured timeout is two seconds. Leave the wrong example unregistered. The right implementation is `WarehouseAvailabilityClient`, whose constructor receives `WarehouseClientProperties` and whose request uses `properties.requestTimeout()`. The default now lives beside the setting it belongs to, and there is no string key at the point of use.

### Not a live configuration system

Changing `application.yml` on disk is not enough to replace a record already injected into a running client. The sample has no file watcher and no rebinding step. That is useful when you want a process to keep one coherent configuration throughout its lifetime. A restart or replacement instance establishes a clear point at which the new values apply.

If a requirement says operators must change timeouts in a running process, define how new settings become visible to consumers, what happens if validation fails, and whether an in-flight request keeps its old timeout. Those are policies for configuration refresh, not consequences of adding `@ConfigurationProperties` to a type.

### Not an HTTP client configurator

A prefix is a label, not an instruction to a library. Naming a property `warehouse.client.request-timeout` does not make `HttpClient` search for it. A client implementation can bind the property correctly and still accidentally omit `.timeout(...)`; startup checks on the record would all pass. The request is where the value takes effect.

The same applies when several clients share a process. The warehouse timeout should not quietly become the billing timeout because both use `HttpClient`. Give each settings group an owner and check the options that its consumer applies. When reviewing a new setting, trace it both ways: from the external name to the typed field, and from the typed field to the line that changes behavior.

**Key points**
- Prefer a typed group when settings describe one component and need shared rules.
- Startup binding does not refresh the state of a running bean.
- A property has no effect on a library until a consumer applies it.

## Putting It All Together

The warehouse client now has a short path from operator intent to request behavior: a key in `application.yml`, a typed record that either binds or fails, and a service constructor that receives it. You can exercise the contract without connecting to a warehouse. You can also test the record directly with Java values, but a direct constructor call will not catch a misspelled YAML property or prove that Boot interprets the `ms` suffix as intended.

```mermaid
flowchart LR
    A["Set warehouse.client keys"] --> B["Start and check binding"]
    B --> C["Confirm the applied timeout"]
    C --> D["Exercise a slow partner"]
```

1. **Set warehouse.client keys** gives the deployment an explicit address and a timeout with a unit, or allows the declared timeout default to apply.
2. **Start and check binding** confirms that Boot registered the bean, converted the values, and accepted them. Try an invalid value as well, so you know the application rejects it.
3. **Confirm the applied timeout** follows the record into the `HttpRequest`. This distinguishes “the setting exists” from “the client uses it.”
4. **Exercise a slow partner** checks behavior with a delayed test endpoint and realistic concurrency. A successful startup cannot show how waiting calls affect the rest of the application.

Spring Boot’s `ApplicationContextRunner` is a test utility that starts a small context. Use it when you want to test registration and binding without starting the entire application. With `org.springframework.boot:spring-boot-starter-test` in test scope, the following JUnit tests exercise the real properties record. The first leaves the timeout out to verify the default. The second supplies a positive duration with an explicit unit. The third supplies an otherwise valid configuration with one extra, misspelled key.

```java
package com.example.warehouse;

import java.time.Duration;

import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Configuration;

import static org.assertj.core.api.Assertions.assertThat;

class WarehouseClientPropertiesTest {

    private final ApplicationContextRunner contextRunner = new ApplicationContextRunner()
            .withUserConfiguration(BindingConfiguration.class)
            .withPropertyValues("warehouse.client.base-url=https://warehouse.example.com/");

    @Test
    void bindsDefaultTimeout() {
        contextRunner.run(context -> {
            assertThat(context).hasNotFailed();
            var properties = context.getBean(WarehouseClientProperties.class);
            assertThat(properties.requestTimeout()).isEqualTo(Duration.ofMillis(750));
        });
    }

    @Test
    void convertsExplicitTimeout() {
        contextRunner.withPropertyValues("warehouse.client.request-timeout=2s")
                .run(context -> {
                    assertThat(context).hasNotFailed();
                    var properties = context.getBean(WarehouseClientProperties.class);
                    assertThat(properties.requestTimeout()).isEqualTo(Duration.ofSeconds(2));
                });
    }

    @Test
    void rejectsMisspelledTimeout() {
        contextRunner.withPropertyValues("warehouse.client.request-timout=2s")
                .run(context -> assertThat(context.getStartupFailure())
                        .hasRootCauseInstanceOf(
                                org.springframework.boot.context.properties.bind
                                        .UnboundConfigurationPropertiesException.class)
                        .hasStackTraceContaining("warehouse.client.request-timout"));
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(WarehouseClientProperties.class)
    static class BindingConfiguration {
    }
}
```

Run `mvn test` to check the contract. These tests supply properties directly to the environment, so they verify binding and registration, not YAML parsing or HTTP behavior. When a consumer changes, verify that it still applies the timeout. When the timeout value changes in production, verify how it behaves against a slow partner. Keep those checks separate: if one fails, you want to know whether the problem is the configuration, the consumer, or the behavior under load.

That is the practical payoff. An operator can propose `750ms`, a reviewer can see the unit and the owner, and a developer can follow one accessor to the request. You have turned an implicit agreement spread across a deployment file and several classes into a contract you can inspect and test.

**Key points**
- Test the default, an explicit override, and a rejected key through the real binder.
- Verify that the consumer applies the setting separately from verifying that Boot binds it.
- Use load tests to choose acceptable values; use startup checks to reject invalid ones.
