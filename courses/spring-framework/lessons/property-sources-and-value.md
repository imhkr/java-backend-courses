# Property Sources and @Value

At 09:00, your shipping service moves from a laptop to staging. It still prints `carrier timeout=750ms`, even though the staging carrier takes longer to respond. The timeout is a constant in Java, so changing it means rebuilding and redeploying the service.

You move the timeout to `application.yml` and set `SHIPPING_CARRIER_TIMEOUT_MS=1500` in staging. The same application artifact now starts with `750` on your laptop and `1500` in staging. You changed a deployment setting, not the code.

Then an incident responder starts a replica with `--shipping.carrier.timeout-ms=2500`. That replica uses `2500` while its neighbors still use `1500`. All three values are valid. To explain the difference, you need to know which input Spring checks first.

You also need to know *when* Spring reads the setting. If the application reads it while constructing a shared object, changing a file afterward does not update that object. The difference between a lookup and a stored value matters as much as the order of the inputs.

**A property source is a named provider of configuration values, and `@Value` asks Spring to resolve a value from those sources and convert it to the declared Java type when Spring creates a bean.**

## One Key, Several Sources

A *property key* is the name you use to look up a setting. Here it is `shipping.carrier.timeout-ms`. A *bean* is an object Spring creates or manages. The bean that needs this setting should ask for the key; it should not know whether the value came from a file, the process environment, or the command line.

Spring's `Environment` is the application's configuration lookup interface. It searches an ordered set of `PropertySource` objects. A source that has no value for a key returns `null`, so the search continues. The first source to return a non-null value wins. Spring does not compare the values or try to determine which one is newer.

```mermaid
flowchart TD
    Start["Look up shipping.carrier.timeout-ms"] --> Cli["Command-line arguments"]
    Cli -->|Present| V2500["Use 2500"]
    Cli -->|Absent| Env["Operating system environment"]
    Env -->|Present| V1500["Use 1500"]
    Env -->|Absent| Yaml["application.yml"]
    Yaml -->|Present| V750["Use 750"]
    Yaml -->|Absent| Missing["No source supplied a value"]
```
1. **Look up shipping.carrier.timeout-ms** starts a search in priority order, not in the order you edited the inputs.
2. **Command-line arguments** can supply the key directly. If present, **Use 2500** ends the search. If absent, continue to **Operating system environment**.
3. **Operating system environment** can supply the key as `SHIPPING_CARRIER_TIMEOUT_MS`. If present, **Use 1500** ends the search. If absent, continue to **application.yml**.
4. **application.yml** supplies the packaged default in this example. If present, **Use 750** ends the search. Otherwise, **No source supplied a value** leaves the caller to decide how to handle the missing setting.

This is a subset of Spring Boot's usual ordering, not the full list. For this case, command-line arguments outrank Java system properties, which outrank operating system environment variables, which outrank configuration loaded from `application.yml`. Java system properties are process-local settings you can pass to the JVM with `-D`. Tests can also add sources with higher priority than the application's normal inputs.

Start with `src/main/resources/application.yml`. This file travels with the application artifact and supplies a value when the deployment does not override it:

```yaml
shipping:
  carrier:
    timeout-ms: 750
```

The YAML loader exposes that nested scalar under the flattened key `shipping.carrier.timeout-ms`. At lookup time, Spring's `SystemEnvironmentPropertySource` can match uppercase environment names with underscores in place of periods and hyphens. That is why `SHIPPING_CARRIER_TIMEOUT_MS` works for this lookup. Keep the Java lookup name lowercase and hyphenated where appropriate; do not hard-code the environment variable spelling in the bean.

Assume a Maven project built as a runnable Boot jar at `target/shipping-service.jar`:

```bash
java -jar target/shipping-service.jar
SHIPPING_CARRIER_TIMEOUT_MS=1500 java -jar target/shipping-service.jar
SHIPPING_CARRIER_TIMEOUT_MS=1500 java -jar target/shipping-service.jar \
  --shipping.carrier.timeout-ms=2500
```

Run these as separate launches. The first uses the packaged setting if nothing with higher priority overrides it. The second adds an environment override for that process. The third adds a command-line override. A higher-priority blank or malformed value can still win the lookup; Spring does not treat a conversion failure as a reason to try the next source.

**Key points**
- One property key can appear in several named sources; the first non-null value wins.
- A packaged YAML value is a default for deployment, not a guarantee of the effective value.
- Lookup priority and type conversion are separate decisions.

## Inject a Value at the Constructor

A *placeholder* is a reference of the form `${key}` that Spring replaces with a property value. `@Value("${shipping.carrier.timeout-ms}")` marks a constructor argument for placeholder resolution. With one constructor on a managed class, Spring can use it without `@Autowired`.

Here is the runnable example. `CarrierTimeout` and the application class belong in the same package. The runner executes once per application launch and reports the value that actually reached the bean.

```java
package com.example.shipping;

import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class ShippingApplication {

    public static void main(String[] args) {
        SpringApplication.run(ShippingApplication.class, args);
    }

    @Bean
    ApplicationRunner reportCarrierTimeout(CarrierTimeout carrierTimeout) {
        return args -> System.out.printf(
                "carrier timeout=%dms%n", carrierTimeout.duration().toMillis());
    }
}
```

```java
package com.example.shipping;

import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class CarrierTimeout {

    private final Duration duration;

    public CarrierTimeout(@Value("${shipping.carrier.timeout-ms}") int timeoutMillis) {
        if (timeoutMillis <= 0) {
            throw new IllegalArgumentException("shipping.carrier.timeout-ms must be positive");
        }
        this.duration = Duration.ofMillis(timeoutMillis);
    }

    public Duration duration() {
        return duration;
    }
}
```

```mermaid
flowchart LR
    Key["Required timeout placeholder"] --> Number["Integer constructor argument"]
    Number --> Check["Positive value check"]
    Check -->|Valid| Duration["Stored Duration"]
    Check -->|Invalid| Reject["Bean creation fails"]
```
1. **Required timeout placeholder** asks for a value without supplying a fallback. A missing value stops this Boot application before the constructor runs.
2. **Integer constructor argument** is the result of converting the resolved text. Text such as `fast` fails conversion and never reaches the constructor.
3. **Positive value check** applies the application's rule. Spring can convert `0` to an integer, but that does not make it a valid timeout.
4. **Stored Duration** records a valid value with its unit. If the check fails instead, **Bean creation fails** because the constructor throws.

Constructor injection makes the setting visible at the point where the object becomes usable. A unit test can call `new CarrierTimeout(1500)` without Spring, and it runs exactly the same positive-value check. The object stores a `Duration` instead of exposing a bare integer that another caller might read as seconds. The example does not configure an HTTP client: it produces the value you would pass to that client's timeout setting.

If a key is genuinely optional, write `${key:fallback}`. The expression `${shipping.carrier.timeout-ms:750}` yields `750` when the key cannot be resolved. It does not turn `fast` into `750`, and an empty string is not the same as a missing key. Use one intentional default location. In this application, putting `750` in YAML keeps it visible alongside the rest of the packaged configuration; repeating it in Java gives maintainers two places to keep in sync.

There is also a difference between marking a value required and providing no default anywhere. With the YAML shown here, the deployment can omit an override and the setting still resolves. If every deployment must choose its own value, remove the packaged default as well as any placeholder fallback.

**Key points**
- Put a small number of required values on the constructor and store them in useful Java types.
- Spring checks whether the value converts; your code checks whether it makes sense.
- A placeholder fallback covers absence, not bad input.

## Under the Hood

Two operations happen at different times. First, Boot prepares the sources and Spring registers a string resolver. Later, when Spring creates `CarrierTimeout`, it discovers the constructor annotation, invokes that resolver, converts the result, and calls the constructor. The annotation does not read the YAML file itself.

```mermaid
sequenceDiagram
    participant B as Boot
    participant E as Env
    participant C as Context
    participant F as Factory
    participant T as Timeout
    B->>E: Prepare ordered sources
    B->>C: Refresh context
    C->>F: Run factory post-processors
    C->>F: Create eager singletons
    F->>F: Read suggested value
    F->>E: Resolve key via sources
    E-->>F: Return first value
    F->>F: Evaluate and convert
    F->>T: Call constructor
```
1. **Boot** prepares **Env**, the `Environment`, with ordered sources. The YAML file's entries are loaded before Spring resolves the constructor argument.
2. **Boot** asks **Context**, the application context, to refresh. Refresh prepares the bean factory and creates the application's ordinary eager beans.
3. **Context** runs factory post-processors against **Factory**, the bean factory. The placeholder post-processor registers a string resolver before ordinary eager singletons are created.
4. **Context** asks **Factory** to create eager singletons. An *eager singleton* is a bean created during refresh and shared within the factory; `CarrierTimeout` is one in this application.
5. **Factory** reads the suggested value, the literal `${shipping.carrier.timeout-ms}` from `@Value`, while resolving the constructor parameter.
6. **Factory** calls its registered string resolver, which consults **Env** and its ordered property sources in this example.
7. **Env** supplies the first non-null value for the key. The lookup does not merge multiple timeout values.
8. **Factory** evaluates the resolved string as a bean expression if applicable and converts the result to the constructor's declared type.
9. **Factory** calls the constructor of **Timeout**, the `CarrierTimeout` bean. The constructor checks the integer and stores a `Duration` before the finished singleton is made available.

### Boot Builds the Search Order

`SpringApplication` prepares the environment before refreshing the context. In a normal launch, `ConfigDataEnvironmentPostProcessor` participates in that preparation. *Config data* is Boot's term for configuration it loads from locations such as `application.yml`. Boot's `YamlPropertySourceLoader` loads the YAML documents and exposes their keys as property sources. The environment's `MutablePropertySources` holds the sequence against which property lookups run. A lookup reads this sequence; it does not reopen and parse the YAML file.

A source has a name as well as values. The name distinguishes, for example, system environment variables from a particular configuration file. The backing data differs by source: the YAML source exposes loaded entries, and the system environment source adapts names from the process environment. The lookup contract lets the bean factory ask for a setting without knowing any of those details.

### Spring Registers the Placeholder Resolver

A *bean factory post-processor* adjusts bean definitions or the factory itself before ordinary beans are instantiated. Boot's `PropertyPlaceholderAutoConfiguration` provides a `PropertySourcesPlaceholderConfigurer` if there is no user-supplied one. The configurer is a bean factory post-processor. Its `postProcessBeanFactory` method prepares a property resolver, processes placeholders in bean definitions, and registers a `StringValueResolver` using the factory's `addEmbeddedValueResolver` method. That last step is the one the constructor annotation depends on: the annotation text gets resolved when the argument is needed, not by rewriting the annotation at startup.

With the usual Boot configurer, the resolver uses an environment-backed property source. It delegates to the environment rather than copying every setting into a second map for `@Value`. The configurer can also use local properties when explicitly set up to do so, which is one reason not to replace it casually.

### The Factory Resolves the Argument

Spring selects the single constructor of `CarrierTimeout`. `ConstructorResolver` asks the `DefaultListableBeanFactory` to resolve its parameter. A `DependencyDescriptor` describes that injection point, including its annotations and target type. `QualifierAnnotationAutowireCandidateResolver` can read `@Value` and return its text as the suggested value. That tells the factory to resolve the text rather than look for another bean of type `int`.

`DefaultListableBeanFactory` passes the suggested string to `resolveEmbeddedValue`. The registered resolver expands `${shipping.carrier.timeout-ms}` by looking up the key. For this required placeholder, a missing key without a fallback causes an error. Once the placeholder resolves, the factory passes the result through bean expression evaluation. A *bean expression* is executable configuration syntax such as `#{...}`; for plain text such as `1500`, there is no expression to execute. The factory then uses a `TypeConverter` to obtain an `int` for the constructor.

For the launches shown here, environment preparation and eager construction run on the thread that called `SpringApplication.run`. There is no worker polling the key. After initialization, Spring keeps the singleton in its singleton registry, and subsequent users of the bean read the stored `Duration`. A lazy bean, which is created only when first requested, moves this work to that request for the bean. It still does not repeat the work on every method call.

### See It Yourself

Launch the third command with a debugger and set a constructor breakpoint in `CarrierTimeout`. The argument should be `2500`. Then set a breakpoint in `DefaultListableBeanFactory.doResolveDependency` and stop when the dependency descriptor identifies that constructor parameter. Step from the suggested value through `resolveEmbeddedValue` and conversion. You can watch the value change from the placeholder string to the resolved text to the integer argument.

Next, override the value with `--shipping.carrier.timeout-ms=fast`. The constructor breakpoint should no longer fire for `CarrierTimeout`: the failure occurs during conversion. Run again with `--shipping.carrier.timeout-ms=0`. This time the constructor runs, and its positive-value check fails. Those two launches distinguish a type error from an application rule without relying on the outer startup exception's wording.

**Key points**
- Boot loads configuration sources before context refresh; `@Value` injection reads from the prepared environment.
- The placeholder configurer registers the resolver before eager application beans use it.
- The factory resolves the placeholder, evaluates any expression, and converts the result before calling the constructor.
- Once injected into a singleton, the value is stored state, not a live lookup.

## Make Overrides Safe to Operate

Configuration mistakes look different at different stages. A malformed value can stop a deployment before it serves traffic. A syntactically valid but excessive timeout can start successfully and cause a much harder incident. If carrier calls stay open longer, requests can occupy client connections and leave other calls waiting for the pool. A higher timeout may simply move the failure from the carrier call to the caller's own deadline.

```mermaid
flowchart TD
    Input["Effective timeout"] --> Parse["Convert to integer"]
    Parse -->|Cannot convert| Startup["Reject at startup"]
    Parse -->|Converted| Budget["Check application limit"]
    Budget -->|Outside limit| Startup
    Budget -->|Inside limit| Calls["Use for carrier calls"]
    Calls --> Observe["Watch waits and timeouts"]
```
1. **Effective timeout** is the winning property value, not necessarily the packaged value.
2. **Convert to integer** checks the representation. If conversion fails, **Reject at startup** prevents this eager bean from being created.
3. **Check application limit** verifies that a converted number fits the application's policy. An out-of-range number also leads to **Reject at startup**.
4. **Use for carrier calls** means the client can use the accepted duration. Acceptance does not prove that the setting is healthy under load.
5. **Watch waits and timeouts** means observing both call failures and contention for the resources those calls hold. A lower timeout count is not an improvement if pool waits climb.

### Limit the Values, Not Just the Type

Suppose the team allocates at most `2500ms` to waiting for a carrier in a single attempt. The limit is a policy for this example, not a recommendation for all services. A client can have separate deadlines for connecting, acquiring a connection, and reading a response. Before wiring the value to a client, decide which wait the setting controls and how it fits inside the time allowed by the caller.

This alternative holder shows where to enforce the limit. It is not annotated as another component; use it instead of the original holder when adopting that policy.

```java
package com.example.shipping;

import java.time.Duration;

import org.springframework.beans.factory.annotation.Value;

public class BudgetedCarrierTimeout {

    private static final int MAX_TIMEOUT_MILLIS = 2500;

    private final Duration duration;

    public BudgetedCarrierTimeout(
            @Value("${shipping.carrier.timeout-ms}") int timeoutMillis) {
        if (timeoutMillis <= 0 || timeoutMillis > MAX_TIMEOUT_MILLIS) {
            throw new IllegalArgumentException(
                    "shipping.carrier.timeout-ms must be between 1 and 2500");
        }
        this.duration = Duration.ofMillis(timeoutMillis);
    }

    public Duration duration() {
        return duration;
    }
}
```

If a deployment supplies `90000`, conversion succeeds but the constructor rejects it. Check such changes on a single replica before rolling them out. Compare carrier latency and timeout counts with pool waits and total request duration. Fail-fast validation can protect the declared range, but it cannot tell you which value inside that range works under real traffic.

### Use Boot Config Data for Deployment Files

`@PropertySource` is a Spring Framework annotation that adds a named source from a resource when Spring processes a configuration class. It is useful for a conventional `.properties` resource in Framework code. By default, it is not a YAML loader, and the source is added during context refresh. That timing is too late for Boot settings it has already read, such as early logging settings.

Consider this wrong approach to loading a second YAML file. The code compiles, but the default `@PropertySource` machinery does not flatten its YAML into the intended keys:

```java
package com.example.shipping;

import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.PropertySource;

@Configuration(proxyBeanMethods = false)
@PropertySource("classpath:carrier.yml") // Not a YAML config-data loader.
public class IncorrectCarrierFileConfiguration {
}
```

For a deployment-owned YAML file, use a Boot config-data import instead. Replace the main `application.yml` with this variant:

```yaml
spring:
  config:
    import: "file:./config/carrier.yml" # Required deployment file.
shipping:
  carrier:
    timeout-ms: 750
```

Supply `./config/carrier.yml` relative to the process working directory:

```yaml
shipping:
  carrier:
    timeout-ms: 1500
```

If the file is missing, Boot fails to load the required import. Use the `optional:` prefix only when starting without the file is acceptable. Values from the imported document take precedence over the document declaring the import; higher-priority inputs, such as the command line in this example, can still override the timeout. Choose one normal deployment channel for the setting so incident responders do not have to reconcile several overrides on every replica.

**Key points**
- Bound configuration values against an application policy, not just a Java type.
- Use Boot config data for YAML and for settings Boot needs before context refresh.
- Make absence intentional: a required file fails startup; an optional file may leave a packaged default in effect.
- Verify timeout changes against resource contention and the caller's deadline.

## What Property Sources and @Value Are NOT

```mermaid
flowchart TD
    Need["What changes?"] -->|One startup setting| Value["Constructor value"]
    Need -->|Several related settings| Group["Typed configuration object"]
    Need -->|Value during execution| Live["Explicit lookup or update design"]
    Need -->|Object not created by Spring| Caller["Caller passes a value"]
```
1. **What changes?** asks how the setting is grouped, when it must take effect, and who creates the object that uses it.
2. **Constructor value** fits one startup setting that Spring should resolve as it creates a bean.
3. **Typed configuration object** fits several related settings that should be read and checked together.
4. **Explicit lookup or update design** fits a value you need to obtain during execution. Merely reading again is not enough unless there is an updated source to read.
5. **Caller passes a value** fits an object that Spring did not create. An annotation on that object's constructor does not change how Java calls it.

### Not a Live Subscription

Editing a file does not cause Boot to reload its config data into an already running application. Nor does a later change to the environment's property sources rewrite an existing bean's `final` field. If the service accepts a restart to change the timeout, constructor injection is a good fit. It makes the value stable throughout the lifetime of that bean.

If an operation must use the environment's *current* value, you can resolve the key explicitly:

```java
package com.example.shipping;

import java.time.Duration;

import org.springframework.core.env.Environment;

public class CarrierTimeoutLookup {

    private final Environment environment;

    public CarrierTimeoutLookup(Environment environment) {
        this.environment = environment;
    }

    public Duration currentTimeout() {
        int timeoutMillis = environment.getRequiredProperty(
                "shipping.carrier.timeout-ms", Integer.class); // Resolve on this call.
        if (timeoutMillis <= 0) {
            throw new IllegalStateException("shipping.carrier.timeout-ms must be positive");
        }
        return Duration.ofMillis(timeoutMillis);
    }
}
```

That code does a lookup and conversion on every call. It does not install a watcher or reload YAML. If a system deliberately supports runtime updates, decide who changes the source, how the new values are validated, and whether several values must switch together. Resolve a timeout once per operation if the operation needs a consistent value across multiple steps.

### Not a Configuration Model

One or two constructor placeholders can make a dependency clear. Six placeholders for carrier address, credentials, timeout, and retry limits spread one configuration model across many injection points. They also make it easy to validate fields individually while missing a rule that depends on several of them.

Use Boot's `@ConfigurationProperties` when settings form a group. It binds keys under a common prefix into a typed object. The example below shows the type and its registration; it is an alternative design, not an additional set of required keys for the runnable example.

```java
package com.example.shipping;

import java.net.URI;
import java.time.Duration;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(CarrierProperties.Settings.class)
public class CarrierProperties {

    @ConfigurationProperties("shipping.carrier")
    public record Settings(URI baseUrl, Duration timeout) {
    }
}
```

```yaml
shipping:
  carrier:
    base-url: "https://carrier.example"
    timeout: "1500ms"
```

Here `timeout` replaces `timeout-ms`, and the value carries its own unit. Adopting this model means changing both the consumer and the deployment key; replacing the YAML alone would break the existing `@Value` lookup. Binding also does not establish your application's allowed timeout range. Add that check when you adopt the typed model.

### Not an Annotation That Java Executes

If your code writes `new CarrierTimeout(750)`, Java passes `750`. There is no Spring lookup, even if the call is inside a `@Bean` method. In that case Spring manages the returned object, but your method has already called its constructor. Put the annotation on the parameter that Spring actually supplies:

```java
package com.example.shipping;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class CarrierTimeoutFactory {

    @Bean
    BudgetedCarrierTimeout carrierTimeout(
            @Value("${shipping.carrier.timeout-ms}") int timeoutMillis) {
        return new BudgetedCarrierTimeout(timeoutMillis); // Java gets the resolved argument.
    }
}
```

Use this factory in place of the original component registration and update the runner to accept `BudgetedCarrierTimeout`. Do not add it unchanged to the runnable example: both registrations would use the bean name `carrierTimeout`. For an ordinary class you construct outside Spring, pass the setting explicitly from your managed boundary instead.

**Key points**
- Neither `@Value` nor an explicit environment lookup reloads configuration files.
- Use typed binding when settings share a prefix and need to be understood together.
- Put `@Value` on the constructor or factory method parameter Spring actually resolves.

## Putting It All Together

For the shipping service, keep the packaged `750ms` default in `application.yml`, inject one required constructor parameter, and store it as a `Duration`. Use one normal deployment override, such as `SHIPPING_CARRIER_TIMEOUT_MS=1500`. If you add an incident-only command-line override, record which replica got it and remove it when the incident is over. Otherwise, a later environment change can appear to do nothing because the command line still wins.

```mermaid
flowchart LR
    Default["Packaged default"] --> Pick["Pick the winning source"]
    Override["Deployment override"] --> Pick
    Pick --> Validate["Convert and validate"]
    Validate -->|Invalid| Stop["Stop startup"]
    Validate -->|Valid| Store["Store one duration"]
    Store --> Verify["Verify the effective setting"]
```
1. **Packaged default** supplies `750` when no higher-priority source supplies the key. It lets a developer start the service without creating a deployment file.
2. **Deployment override** supplies a value for a particular process, such as `1500` in staging. It does not require a rebuild.
3. **Pick the winning source** checks priority; it does not average the values or prefer a value just because it converts.
4. **Convert and validate** first obtains an integer and then checks the allowed range. On failure, **Stop startup** prevents an invalid eager bean from being used.
5. **Store one duration** gives the bean a fixed value to expose. **Verify the effective setting** confirms what the replica actually started with, rather than what the deployment manifest intended.

You can verify a higher-priority value without editing a machine's environment. With `spring-boot-starter-test` on the test classpath, `@SpringBootTest` loads the Boot context and supplies an inline test property. The test launches without a web server and uses the same `CarrierTimeout` class as the application.

```java
package com.example.shipping;

import java.time.Duration;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import static org.junit.jupiter.api.Assertions.assertEquals;

@SpringBootTest(
        classes = ShippingApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.NONE,
        properties = "shipping.carrier.timeout-ms=1800")
class CarrierTimeoutTest {

    private final CarrierTimeout carrierTimeout;

    @Autowired
    CarrierTimeoutTest(CarrierTimeout carrierTimeout) {
        this.carrierTimeout = carrierTimeout;
    }

    @Test
    void injectsOverrideInsteadOfPackagedDefault() {
        assertEquals(Duration.ofMillis(1800), carrierTimeout.duration());
    }
}
```

Run it with `mvn test -Dtest=CarrierTimeoutTest`. This test covers the path from an override through placeholder resolution and conversion into the bean. It does not prove that a deployment passed its environment variable, or that `1800ms` is safe at peak traffic. Check the effective value on the deployed replica and compare request latency, pool waits, and timeout failures during rollout. Log only settings that are safe to expose; the startup print used for this numeric timeout is not a pattern for credentials.

When the next configuration incident arrives, ask two questions in order: “Which source won for this key?” and “When did this object read it?” The first explains why a replica started with the wrong value. The second explains why changing a source afterward did not change the running bean.

**Key points**
- Make the normal override channel explicit and keep deployment-only exceptions visible.
- Test the point where a resolved value reaches the bean, not just the presence of a key.
- Diagnose source precedence first and bean creation timing second.
