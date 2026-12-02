# Type-Safe Configuration

The dispatch service reads its carrier URL, request timeout, and retry limit from three `@Value` fields. Each field looks harmless. Then a deployment sets `DISPATCH_CARRIER_REQUESTTIMEOUT=0ms`. The service starts, but the first order fails when the HTTP client rejects the timeout.

The team adds a check to the HTTP client. A week later, a worker that reads the same settings adds a different check. Now there are two answers to the question “Is this a valid carrier configuration?” Neither answer is visible in the deployment file.

Move those settings into a Java record named `CarrierProperties`. Give its members types that express what they mean: `URI` for the address and `Duration` for the timeout. Register the record with Spring Boot and check its values before the application starts accepting work.

Now an operator still chooses the timeout at deployment, but the application owns the rules. The HTTP client receives one checked object instead of looking up three separate strings.

**Type-safe configuration is the practice of binding a named group of external settings to a typed Java object and validating the values at the application boundary.**

## Give Related Settings One Owner

The question to ask is not “How do I replace `@Value`?” It is “Which settings must make sense together?” A carrier endpoint and the time you allow that carrier to respond belong to one integration. A billing job’s schedule does not, even if both settings are stored in the same file.

A *prefix* is the shared beginning of a group of property names. Use `dispatch.carrier` to identify the carrier group. *Binding* means finding values by name, converting them to the destination Java types, and populating the destination object. *Validation* checks whether those converted values are acceptable. A string can convert to a `Duration` successfully and still represent an invalid timeout.

```mermaid
flowchart LR
    A["Deployment settings"] --> B["Carrier prefix"]
    B --> C["Typed values"]
    C --> D["Policy checks"]
    D -->|pass| E["Carrier client"]
    D -->|fail| F["Startup failure"]
```
1. **Deployment settings** supply values from outside the Java code, so an operator can change them without rebuilding the service.
2. **Carrier prefix** selects `dispatch.carrier` and its children without bringing in unrelated settings.
3. **Typed values** represent the selected inputs as Java values, such as a `Duration` instead of the text `750ms`.
4. **Policy checks** decide whether those values are valid for this integration. A conversion error stops the process before these checks can run.
5. **Carrier client** receives the configuration if the checks pass. It does not parse strings or choose fallback values.
6. **Startup failure** keeps an invalid instance from accepting work. Fix the deployment setting rather than asking each request to handle it.

A Java type gives you a vocabulary, not a policy. `URI` can represent a relative path such as `/quotes`. `Duration` can represent a negative interval. Neither type knows that this service requires an HTTPS endpoint or that requests must finish within five seconds. State those rules where you define the group.

Do not put every property into an `ApplicationProperties` record. A large group makes unrelated consumers depend on the same contract and turns a small change into a review of every subsystem. Split by ownership and by which values need to be checked together.

**Key points**
- Group settings that belong to the same integration or must obey the same rules.
- Conversion answers “Can Java represent this?” Validation answers “Can this service use it?”
- Keep deployment choices outside the code and the rules for those choices inside it.

## Bind and Validate a Record

For this example, start with a Spring Boot 4.2.0 Maven project that uses the Boot parent and targets Java 25. Add the validation starter for Jakarta Bean Validation, the standard API for declaring and checking constraints. Add Boot’s test starter for the configuration test later in the lesson. Neither Spring MVC nor a database is needed.

```xml
<dependencies>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-validation</artifactId>
    </dependency>
    <dependency>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-test</artifactId>
        <scope>test</scope>
    </dependency>
</dependencies>
```

Here is the failure-prone version. `@Value` can convert values to Java types; the problem is that each injection point defines its own slice of the contract. In this version, the code chooses a default of zero and does not reject it. The class is an alternative example, not a component to register alongside the replacement.

```java
package com.example.dispatch;

import java.net.URI;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;

public final class ScatteredCarrierSettings {

    private final URI endpoint;
    private final Duration requestTimeout;
    private final int maxRetries;

    public ScatteredCarrierSettings(
            @Value("${dispatch.carrier.endpoint}") URI endpoint,
            @Value("${dispatch.carrier.request-timeout:0ms}")
                    Duration requestTimeout, // Missing input becomes unusable.
            @Value("${dispatch.carrier.max-retries:1}") int maxRetries) {
        this.endpoint = endpoint;
        this.requestTimeout = requestTimeout;
        this.maxRetries = maxRetries;
    }
}
```

A record declares its values and the constructor that accepts them in one place. Its fields cannot be reassigned, and the value types here are immutable too. `@ConfigurationProperties` defines the binding prefix. `@Validated` tells Boot to apply validation to the bound object. `@DefaultValue` supplies an input to the binder when a property is absent; it is not a fallback for a present but invalid value.

```java
package com.example.dispatch;

import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotNull;
import java.net.URI;
import java.time.Duration;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;
import org.springframework.validation.annotation.Validated;

@Validated
@ConfigurationProperties(prefix = "dispatch.carrier", ignoreUnknownFields = false)
public record CarrierProperties(
        @NotNull URI endpoint,
        @NotNull @DefaultValue("750ms") Duration requestTimeout,
        @Min(0) @Max(2) @DefaultValue("1") int maxRetries) {

    @AssertTrue(message = "endpoint must use HTTPS and have a host")
    public boolean isEndpointAllowed() {
        return endpoint == null
                || ("https".equalsIgnoreCase(endpoint.getScheme())
                    && endpoint.getHost() != null);
    }

    @AssertTrue(message = "request-timeout must be positive and at most 5s")
    public boolean isRequestTimeoutAllowed() {
        return requestTimeout == null
                || (requestTimeout.compareTo(Duration.ZERO) > 0
                    && requestTimeout.compareTo(Duration.ofSeconds(5)) <= 0);
    }
}
```

The two boolean methods are JavaBean-style getters, so Bean Validation can evaluate their `@AssertTrue` constraints when validating the object. The getters let `@NotNull` own the missing-value error rather than reporting two violations for the same omission. The HTTPS check is an input rule, not proof that the host is reachable or trusted.

Register the record through `@EnableConfigurationProperties`. This is explicit: a reader can see which configuration group the application enables. For a larger application, `@ConfigurationPropertiesScan` can discover groups by package. Use one approach here. Do not make this record a `@Component`: constructor binding supplies constructor arguments from properties, whereas ordinary component creation resolves constructor arguments as bean dependencies.

```java
package com.example.dispatch;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

@SpringBootApplication
@EnableConfigurationProperties(CarrierProperties.class)
public class DispatchApplication {

    public static void main(String[] args) {
        SpringApplication.run(DispatchApplication.class, args);
    }
}
```

```yaml
dispatch:
  carrier:
    endpoint: "https://carrier.example.com"
    request-timeout: "750ms"
    max-retries: 1
```

The values in `application.yml` make the example easy to review. Delete `request-timeout` and `max-retries` and the binder uses the defaults declared on the record. There is no default for `endpoint`: choosing where the application sends carrier requests is a deployment decision. The example domain is a placeholder, not a working carrier endpoint.

Inject the record where it is used. This client builds one `HttpClient` for reuse. The example sends a GET request for a quote and returns the response so the caller can decide what to do with its status. `maxRetries` is an input for a separate retry policy; the client shown here does not retry.

```java
package com.example.dispatch;

import java.io.IOException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import org.springframework.stereotype.Component;

@Component
public final class CarrierClient {

    private final CarrierProperties properties;
    private final HttpClient httpClient;

    public CarrierClient(CarrierProperties properties) {
        this.properties = properties;
        this.httpClient = HttpClient.newHttpClient();
    }

    public HttpResponse<String> fetchQuote()
            throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(
                        properties.endpoint().resolve("/quotes"))
                .timeout(properties.requestTimeout())
                .GET()
                .build();
        return httpClient.send(request, HttpResponse.BodyHandlers.ofString());
    }
}
```

`resolve("/quotes")` deliberately selects a path at the root of the configured origin. If your carrier requires a deployment-specific base path, model that choice explicitly instead of assuming the endpoint path survives a leading slash.

```mermaid
flowchart LR
    A["application.yml"] --> C["CarrierProperties"]
    B["Record defaults"] --> C
    C --> D["CarrierClient"]
    D --> E["HTTP request"]
```
1. **application.yml** supplies the configured endpoint, timeout, and retry limit.
2. **Record defaults** supply the timeout and retry limit only when their respective properties are missing.
3. **CarrierProperties** holds the converted, checked values as one object. It does not open a connection.
4. **CarrierClient** receives that object through its constructor and creates a reusable JDK HTTP client.
5. **HTTP request** uses the configured origin and timeout each time `fetchQuote` is called, without looking up either property again.

**Key points**
- Register a constructor-bound record with `@EnableConfigurationProperties` or `@ConfigurationPropertiesScan`.
- Give defaults to choices the application can safely make; require values that depend on the deployment.
- Inject the bound object and keep parsing and configuration checks out of request code.

## Under the Hood

Start at `@EnableConfigurationProperties(CarrierProperties.class)`. The annotation does not read YAML or create the record when Java loads `DispatchApplication`. It imports registration code that runs while Spring prepares the definitions of the objects it manages. A *bean definition* is a recipe for creating a managed object, not the object itself.

Before the application context is refreshed, Boot prepares the `Environment`, Spring’s view of deployment properties. Boot’s `ConfigDataEnvironmentPostProcessor` contributes configuration data such as `application.yml`. The environment exposes ordered *property sources*: named views of inputs such as file data and process environment variables. They are not copied into fields on `DispatchApplication`. They remain inputs to lookups against their sources.

During refresh, `ConfigurationClassPostProcessor` processes the application’s configuration class. `EnableConfigurationPropertiesRegistrar` handles the import for `@EnableConfigurationProperties` and registers binding infrastructure and a definition for `CarrierProperties`. The definition records that the type uses value-object binding: Boot constructs the object from values named in its constructor, rather than constructing an empty object and calling setters.

```mermaid
sequenceDiagram
    participant Reg as Registrar
    participant Factory as Bean factory
    participant Binder as Binder
    participant Sources as Sources
    participant Client as Client
    Reg->>Factory: Register properties recipe
    Factory->>Binder: Build carrier configuration
    Binder->>Sources: Look up named values
    Sources-->>Binder: Return matching inputs
    Note over Binder: Convert, construct, validate
    Binder-->>Factory: Return checked record
    Factory->>Client: Inject record into constructor
```
1. **Registrar** adds a bean definition for the constructor-bound record. Registration describes what to build; it does not yet resolve the endpoint.
2. **Bean factory** creates the properties bean during singleton creation and uses Boot’s binding infrastructure to build it. A singleton is the instance the factory reuses for that bean in this context.
3. **Binder** walks the prefix and constructor parameters, asking **Sources** for matching inputs under names such as `dispatch.carrier.request-timeout`.
4. **Sources** return the matching values according to their precedence, meaning their order of priority. If no source supplies the timeout, the binder can use its declared default.
5. **Binder** converts the inputs, calls the record constructor, and runs the applicable binding checks on the result. If a check fails, there is no successful return to the factory.
6. **Bean factory** receives the checked record and makes it available as the properties bean.
7. **Client** receives the same record through constructor injection. The arrow shows the dependency order, not a promise that Spring first discovered the client at that moment.

For this constructor-bound path, Boot’s `ConfigurationPropertiesBeanRegistrar` supplies the bean-creation logic. That logic calls `ConfigurationPropertiesBinder`, Boot’s integration between the bean factory and `org.springframework.boot.context.properties.bind.Binder`. Do not confuse it with the setter-binding path: for an already constructed JavaBean, `ConfigurationPropertiesBindingPostProcessor` binds onto the existing instance before initialization. In the record path, there is no existing record to populate.

The binder reads through `ConfigurationPropertySource` adapters. These present the underlying property sources using Boot’s configuration naming rules. `ConfigurationPropertyName` represents a name such as `dispatch.carrier.request-timeout` in its canonical form. The binder can find an environment variable named `DISPATCH_CARRIER_REQUESTTIMEOUT` for that name; the variable is not a second Java member and does not need another annotation. Source precedence still applies. Matching two spellings does not give them equal priority.

The binder carries the target type with its name lookup. `Bindable` describes a destination, including its type, so `Binder` is not guessing whether `750ms` is a string, a duration, or some other value. Boot’s conversion infrastructure, including `ApplicationConversionService`, supplies conversion rules for values such as durations. `750ms` becomes a `Duration`, the endpoint becomes a `URI`, and `1` becomes the primitive `int` argument. A value such as `soon` fails during conversion, before validation can check the timeout’s range.

After construction, Boot’s `ValidationBindHandler` applies validation when configured for the target. In this example, `@Validated` and the Bean Validation provider make the record’s constraints effective. Boot also configures `NoUnboundElementsBindHandler` for `ignoreUnknownFields = false` so it can reject entries under the prefix that no member consumed, where the source supports enumerating them. Neither check makes a network call. A failure propagates out of bean creation; Boot’s startup diagnostics can show the affected property, its origin when available, and the reason.

In this application, the normal eager singleton creation runs on the thread that calls `SpringApplication.run`, typically `main`. No request thread performs the binding. If you use the same group in a Boot servlet service with the same eager initialization, the embedded Tomcat server is created during `onRefresh()`, but its connectors are not opened then. `WebServerStartStopLifecycle` starts the server during `finishRefresh()`, after eager singletons have been created. That ordering is why a bad carrier setting can prevent a new replica from serving traffic. If you opt into lazy initialization, do not assume the same failure timing: an unused lazy dependency may not be created until first use.

### See It Yourself

In an IDE, set a breakpoint in `Binder.bind` and look for the call whose name is `dispatch.carrier`. Follow the call stack back through `ConfigurationPropertiesBinder`. Set a second breakpoint in `CarrierClient`’s constructor. Start normally and inspect the `Duration` in the constructor. Then run with an argument that the binder can convert but validation must reject:

```bash
./mvnw spring-boot:run \
  -Dspring-boot.run.arguments=--dispatch.carrier.request-timeout=0ms
```

Use `mvn` instead if your project does not have a Maven Wrapper. On the failing run, the properties bean cannot be created and the client constructor is not reached. Change `0ms` to `soon` to observe a different failure: conversion stops before the range check. The distinction tells you which part of the contract to inspect.

**Key points**
- Boot prepares sources first, registers bean definitions next, then binds eager properties beans during creation.
- The binder looks up names, converts to destination types, constructs the record, and applies binding checks.
- A binding error reports unusable input; it does not mean the carrier was contacted.

## Keep the Contract Safe in Production

An override is only useful if Boot can find it. For a process environment variable, Boot’s documented mapping replaces dots with underscores, removes hyphens, and uppercases the result. `dispatch.carrier.request-timeout` maps to `DISPATCH_CARRIER_REQUESTTIMEOUT`. Boot's mapper also tries an undocumented legacy form, `DISPATCH_CARRIER_REQUEST_TIMEOUT`, on direct lookups. Don't rely on it, because the same variable also reads as `dispatch.carrier.request.timeout`. Do not assume a strict binder can diagnose every incorrectly spelled variable that never resolves under the intended prefix.

```bash
# Avoid: undocumented legacy form, ambiguous with dispatch.carrier.request.timeout.
export DISPATCH_CARRIER_REQUEST_TIMEOUT=200ms
unset DISPATCH_CARRIER_REQUEST_TIMEOUT

# Right: remove the hyphen from request-timeout.
export DISPATCH_CARRIER_REQUESTTIMEOUT=200ms
./mvnw spring-boot:run
```

For a typo in an enumerable source such as `application.yml`, strict binding helps. The first example has a key no member consumes; the second uses the canonical spelling and an explicit unit. Without strict binding, a misspelled optional property can leave the default in place, which may look like a latency problem instead of a configuration mistake.

```yaml
dispatch:
  carrier:
    endpoint: "https://carrier.example.com"
    request-timout: "200ms" # Wrong: no property consumes this key.
```

```yaml
dispatch:
  carrier:
    endpoint: "https://carrier.example.com"
    request-timeout: "200ms" # Right: the key and unit are explicit.
```

Strict binding also has a rollout cost. If two application versions share a file and one adds a setting under `dispatch.carrier`, the older version can reject it. An attractive default for a service that owns its file is not automatically the right choice for mixed-version deployments. Version configuration with the application, or stage the change so older processes do not receive keys they cannot bind.

```mermaid
flowchart TD
    A["New deployment values"] --> B["Startup checks"]
    B -->|fail| C["Keep serving on old replicas"]
    B -->|pass| D["Limited rollout"]
    D -->|latency or errors rise| E["Pause rollout"]
    D -->|signals stay acceptable| F["Expand rollout"]
```
1. **New deployment values** change the behavior of the next application instance, even though its code may be unchanged.
2. **Startup checks** reject values the application cannot bind or allow. Passing them proves local validity, not production suitability.
3. **Keep serving on old replicas** is what a rollout should allow when startup fails. It requires the deployment to retain healthy replicas instead of replacing them all at once.
4. **Limited rollout** puts valid settings on a small share of traffic so their effect is measurable.
5. **Pause rollout** if latency or errors rise. Compare the newly configured instances with those still using the old values before expanding.
6. **Expand rollout** if the signals stay acceptable under representative traffic, while continuing to watch queue depth and downstream load.

Consider what a valid timeout can do under load. If 200 carrier calls arrive per second and a stalled carrier causes each call to occupy one worker for the full timeout, the steady-state demand is about 40 concurrent calls at `200ms` and 400 at `2s`, before retries. This is arithmetic under stated assumptions, not a benchmark. A fixed worker pool may cap the number running, but the excess work can then pile up in its queue. A queued caller can miss its own deadline before the carrier call even starts.

A retry, if enabled elsewhere, is an extra attempt after a failure. Two retries allow up to three attempts for one operation. A bound of five seconds on one attempt is not a five-second operation budget: attempts, pauses between attempts, and queueing all consume time. Keep a caller’s total deadline separate from per-attempt settings. When you actually implement retries, constrain the combined policy rather than assuming that validating each field independently is enough.

Be careful what you expose while diagnosing a rollout. A record’s generated `toString()` includes its components. Do not log the whole configuration object or put credentials in endpoint URLs. Log safe, selected facts such as the configured duration and the deployment revision; inspect values with sensitive content only through access-controlled tooling.

**Key points**
- Use canonical names and explicit units in YAML; verify environment-variable spellings separately.
- Strict binding finds many typos but can reject newer keys on older application versions.
- A locally valid timeout can still exhaust workers or increase downstream traffic under load.

## What Type-Safe Configuration Is NOT

```mermaid
flowchart TD
    A["Typed configuration"] --> B["Not a compile-time check"]
    A --> C["Not a live control plane"]
    A --> D["Not a connectivity probe"]
```
1. **Typed configuration** gives consumers a checked Java object created from external inputs.
2. **Not a compile-time check** means Java verifies uses of the record, not the contents of a future deployment file.
3. **Not a live control plane** means binding a singleton does not watch its sources or switch a running application to a new policy.
4. **Not a connectivity probe** means checking the address and timeout does not verify the network or the carrier.

### Not Compile-Time Checking of Deployment Files

The compiler can reject passing a `String` where the client expects a `Duration`. It cannot reject `request-timeout: soon` in the file an operator mounts next month. Boot catches that when the application binds the file. If your deployment assembles configuration separately from the build, test that assembled configuration too, not just the defaults in the repository.

### Not Live Reconfiguration

Editing `application.yml` on disk does not change the existing `CarrierProperties` record. A new lookup from `Environment` is also not a replacement for a consistently bound group of settings: two independent lookups do not give you an atomic update of an entire policy. If the setting must change without a restart, design an explicit update path that validates a complete new snapshot and publishes it as one unit. For this service, a rolling restart is simpler and keeps each instance’s settings predictable.

### Not a Network Readiness Check

A syntactically valid HTTPS URI with a host can still point to a missing DNS record, present an untrusted certificate, or respond with `503`. Do not make validation getters call the carrier. That would add a remote dependency to local bean creation and could make every replacement replica fail to start during the same carrier outage. Observe connectivity separately, and decide whether a carrier outage should make the entire dispatch service unavailable or merely disable carrier-dependent work.

**Key points**
- Java checks consumers at compile time; Boot checks deployed values when it binds them.
- A constructor-bound singleton is a snapshot, not a subscription to property changes.
- Check local rules at startup and treat remote health as a separate operational decision.

## Putting It All Together

A useful test asks the same question as a deployment: “Given these property names and values, can Spring create the configuration bean I expect?” Constructing `new CarrierProperties(...)` can test a Java method, but it cannot test property names, default conversion, or whether validation is connected to the binder.

Use `ApplicationContextRunner`, a Boot test utility that starts a small application context for each scenario. Register just the properties group and Boot’s validation auto-configuration. This exercises binding without building the HTTP client or performing a network call. The tests assume the dependencies shown earlier, including the validation provider.

```mermaid
flowchart LR
    A["Test inputs"] --> B["Small context"]
    B -->|valid| C["Assert typed values"]
    B -->|invalid| D["Assert startup failure"]
    C --> E["Deployment contract"]
    D --> E
```
1. **Test inputs** supply named properties like the deployment does, including omitted values and invalid ones.
2. **Small context** uses Boot’s registration, conversion, and validation for the record without loading the full application.
3. **Assert typed values** verifies the types and defaults consumers actually receive after a successful start.
4. **Assert startup failure** verifies that a bad value prevents the configuration bean from being created.
5. **Deployment contract** is the combination of both outcomes: the example proves what the application accepts and what it refuses.

```java
package com.example.dispatch;

import java.net.URI;
import java.time.Duration;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.context.properties.ConfigurationPropertiesBindException;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.boot.validation.autoconfigure.ValidationAutoConfiguration;
import org.springframework.context.annotation.Configuration;

import static org.assertj.core.api.Assertions.assertThat;

class CarrierPropertiesTest {

    private final ApplicationContextRunner contextRunner =
            new ApplicationContextRunner()
                    .withConfiguration(AutoConfigurations.of(
                            ValidationAutoConfiguration.class))
                    .withUserConfiguration(CarrierConfiguration.class)
                    .withPropertyValues(
                            "dispatch.carrier.endpoint=https://carrier.example.com");

    @Test
    void bindsEndpointAndAppliesDefaults() {
        contextRunner.run(context -> {
            assertThat(context).hasSingleBean(CarrierProperties.class);
            CarrierProperties settings = context.getBean(CarrierProperties.class);
            assertThat(settings.endpoint())
                    .isEqualTo(URI.create("https://carrier.example.com"));
            assertThat(settings.requestTimeout()).isEqualTo(Duration.ofMillis(750));
            assertThat(settings.maxRetries()).isEqualTo(1);
        });
    }

    @Test
    void rejectsZeroTimeout() {
        contextRunner
                .withPropertyValues("dispatch.carrier.request-timeout=0ms")
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure())
                            .isInstanceOf(ConfigurationPropertiesBindException.class)
                            .hasStackTraceContaining(
                                    "request-timeout must be positive and at most 5s");
                });
    }

    @Test
    void rejectsMisspelledTimeoutKey() {
        contextRunner
                .withPropertyValues("dispatch.carrier.request-timout=200ms")
                .run(context -> {
                    assertThat(context).hasFailed();
                    assertThat(context.getStartupFailure())
                            .isInstanceOf(ConfigurationPropertiesBindException.class)
                            .hasStackTraceContaining("dispatch.carrier.request-timout");
                });
    }

    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(CarrierProperties.class)
    static class CarrierConfiguration {
    }
}
```

The zero-timeout test uses a parseable value on purpose. A test with `soon` would prove conversion rejects bad text, but it could pass even if Bean Validation were no longer active. The typo test checks a different guarantee: the service does not silently take the `750ms` default when an operator meant to set `200ms`. These tests start from property names, so they exercise more of the contract than direct record construction.

For a small migration, take one integration at a time. Move the existing keys into a record without renaming them, preserve safe defaults, and write one acceptance test and one rejection test before replacing the consumers. If you discover an unsafe historical default, treat changing it as a deployment change rather than burying it inside the move to a record. The next person reviewing the rollout should be able to tell whether you changed the shape of the Java code, the behavior in production, or both.

**Key points**
- Test binding through a small context, not just by calling the record constructor.
- Use a parseable but unacceptable value to prove validation is active.
- Migrate by integration and make changed deployment behavior explicit.
