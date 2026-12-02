# The Environment Abstraction

The team that owns the `dispatch` service starts with a 30-second interval between shipment updates. That works on a laptop. In staging, testers want updates every five seconds; in production, the downstream carrier asks for a full minute between polls.

The first fix is to call `System.getenv` in the class that polls the carrier. Now that class has to know an operating-system variable name, parse its value, and decide what to do when the variable is missing. The next class that needs a deployment setting will have to make those decisions again.

The team moves the default into `application.yml` and gives the setting one application-level name: `dispatch.poll-interval-seconds`. Staging and production still supply different values, but the Java code asks for the same name in both places.

On the next staging deployment, the service starts with five seconds and reports which input supplied it. When a developer accidentally supplies `fast` instead of `5`, startup fails instead of quietly switching to the default. The team can now answer two separate questions: what should the setting be, and which input decided what it actually was?

**Spring’s `Environment` is the interface an application uses to resolve named settings from ordered inputs and to check which named groups of configuration are enabled.**

## One Name, Several Inputs

A *property* is a named setting, such as `dispatch.poll-interval-seconds`. A *property source* is a named adapter around an input that can supply properties. An operating-system environment, JVM system properties, and a file loaded by Spring Boot can all supply values, but they do not need to store them the same way.

*Precedence* is the order in which Spring checks those sources. The standard lookup stops at the first source that supplies a non-null value for the requested key. It does not ask all the sources for a value and then compare them. That difference matters: an empty string is a value, and a malformed value in a higher-priority source does not cause Spring to try a lower-priority one.

```mermaid
flowchart TD
    Key["Requested key"] --> Args["Command-line source"]
    Args -->|"Missing"| Env["OS environment source"]
    Env -->|"Missing"| File["Configuration file source"]
    Args -->|"Found"| Value["Selected value"]
    Env -->|"Found"| Value
    File -->|"Found"| Value
    File -->|"Missing"| None["No value"]
```

1. **Requested key** is the application name passed to Spring, here `dispatch.poll-interval-seconds`.
2. **Command-line source** is checked first among the three sources shown. A matching command-line option goes straight to **Selected value**. If the key is missing, the search moves to **OS environment source**.
3. **OS environment source** can supply the value from an operating-system variable. A match goes to **Selected value**; a miss continues to **Configuration file source**.
4. **Configuration file source** supplies the packaged default if the file defines the key. If it does not, the search in this example reaches **No value**.
5. **Selected value** is the raw winner. Spring can then convert it to the type the caller requested. At **No value**, an optional lookup can return `null`, while a required lookup throws.

The diagram shows a relative order for three common Boot inputs, not the entire list. One useful source not pictured is JVM system properties: in a normal Boot launch, `-Ddispatch.poll-interval-seconds=45` outranks the operating-system variable but not a Boot command-line property. Put `-D` before `-jar`; put a Boot option such as `--dispatch.poll-interval-seconds=5` after the jar name. The JVM handles the first; Boot handles the second.

A *profile* is a named condition that can enable a group of bean definitions or, in Boot, a configuration document. An *active profile* is one explicitly selected for the application. A *default profile* supplies a match when no profiles are active. The default profile is initially named `default`; it is not implicitly active alongside `staging` or `production`.

Properties and profiles answer different questions. A property answers “How many seconds should we wait?” A profile answers “Should this group of configuration participate?” Use a property for the interval rather than making each deployment profile supply a different poller class. Profiles are useful when the application actually needs to assemble different components, for example a local carrier simulator instead of a real carrier client.

**Key points**
- A property source adapts an input; precedence decides which source supplies a key.
- A higher-priority value masks a lower-priority value even if the winner is empty or malformed.
- Use properties for values and profiles for named groups of configuration.

## Read a Setting at Startup

Start with a Boot application that has `org.springframework.boot:spring-boot-starter` on its classpath. The example is deliberately not a web application or a working poller. It shows where the interval is read, checked, and stored. Save this configuration as `src/main/resources/application.yml`:

```yaml
dispatch:
  poll-interval-seconds: 30
```

Boot exposes the nested YAML entry as `dispatch.poll-interval-seconds`. The suffix `-seconds` is part of the contract: someone changing the value in a deployment manifest should not have to read Java to discover the unit.

Put each public Java type in its own file under `src/main/java/com/example/dispatch`. The application class starts Boot:

```java
package com.example.dispatch;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class DispatchApplication {

    public static void main(String[] args) {
        SpringApplication.run(DispatchApplication.class, args);
    }
}
```

A configuration class contributes a *bean definition*, the recipe Spring uses to create a managed object. Here, the recipe is a `@Bean` factory method. Spring supplies the application’s `Environment` to the configuration class constructor, and the factory method uses it to create the settings object.

```java
package com.example.dispatch;

import java.time.Duration;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;

@Configuration(proxyBeanMethods = false)
public class DispatchConfiguration {

    private static final String INTERVAL_KEY = "dispatch.poll-interval-seconds";

    private final Environment environment;

    public DispatchConfiguration(Environment environment) {
        this.environment = environment;
    }

    @Bean
    public DispatchSettings dispatchSettings() {
        int seconds = environment.getRequiredProperty(INTERVAL_KEY, Integer.class);
        if (seconds < 1 || seconds > 300) {
            throw new IllegalArgumentException(INTERVAL_KEY + " must be between 1 and 300");
        }
        return new DispatchSettings(Duration.ofSeconds(seconds));
    }
}
```

```java
package com.example.dispatch;

import java.time.Duration;

public record DispatchSettings(Duration pollInterval) {
}
```

`getRequiredProperty` checks that there is a resolved value and asks Spring to convert it to an `Integer`. The application still has to check whether the number is acceptable. Spring can parse `0`; it does not know that a zero-second poll interval violates the carrier’s operational limits. The `1` to `300` range is this example’s application policy, not a Framework rule.

A consumer receives `DispatchSettings` through its constructor. That keeps the property name, conversion, and validation out of the consumer. This example uses an `ApplicationRunner`, a callback Boot invokes after the application context has refreshed, to print the effective interval once at startup.

```java
package com.example.dispatch;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

@Component
public class DispatchStartupReport implements ApplicationRunner {

    private final DispatchSettings settings;

    public DispatchStartupReport(DispatchSettings settings) {
        this.settings = settings;
    }

    @Override
    public void run(ApplicationArguments args) {
        System.out.println("Dispatch poll interval: "
                + settings.pollInterval().toSeconds() + " seconds");
    }
}
```

```mermaid
flowchart LR
    Runtime["Environment"] --> Factory["DispatchConfiguration"]
    Factory --> Settings["DispatchSettings"]
    Settings --> Report["DispatchStartupReport"]
    Report --> Output["Effective interval"]
```

1. **Environment** supplies the resolved property to **DispatchConfiguration** when its factory method asks for it.
2. **DispatchConfiguration** checks the number and creates **DispatchSettings**, which stores a `Duration` rather than an integer with an implicit unit.
3. **DispatchSettings** is passed to **DispatchStartupReport** by constructor injection. The report has no reason to query the environment again.
4. **DispatchStartupReport** prints **Effective interval** when Boot calls the runner. The printed number comes from the same managed settings object a poller would receive.

Assuming `dispatch.jar` is your packaged executable jar and no launch input overrides the first invocation, these two launches report 30 and 5 seconds, respectively:

```bash
java -jar dispatch.jar
java -jar dispatch.jar --dispatch.poll-interval-seconds=5
```

There is intentionally no second default in Java. If someone renames the key in the YAML file and does not supply an override, startup fails and points to the missing key. A fallback in both Java and YAML would make a typo behave like a successful deployment. Direct environment access works well for one or two settings at a configuration boundary; a larger family of related settings is usually better expressed through Boot’s type-safe configuration binding.

**Key points**
- Resolve and validate deployment values at a configuration boundary.
- A required property must resolve, but your code still defines acceptable values.
- Inject a typed settings object into consumers instead of passing property names around.

## Under the Hood

The important distinction is between preparing the inputs and reading the setting. Boot prepares the environment before it creates the application’s ordinary beans. Framework then uses the prepared environment both to decide which definitions participate and to answer lookups from those beans.

```mermaid
sequenceDiagram
    participant Boot as Boot
    participant Loader as Config loader
    participant Context as Context
    participant Factory as Dispatch config
    participant Env as Environment
    Boot->>Env: Prepare initial sources
    Boot->>Loader: Process environment
    Loader->>Env: Add config data sources
    Boot->>Context: Set environment and refresh
    Context->>Env: Evaluate profile conditions
    Context->>Factory: Create settings bean
    Factory->>Env: Resolve required integer
    Env-->>Factory: Return converted value
    Factory-->>Context: Return validated settings
```

1. **Boot** prepares **Environment** with initial sources, including system properties and operating-system variables. It also adds a command-line property source when command-line properties are enabled and arguments are supplied.
2. **Boot** invokes the **Config loader** during environment preparation, before refreshing the context. The loader needs the initial sources because they can already contain instructions about which configuration to load.
3. The **Config loader** loads the applicable configuration documents and adds their sources to **Environment**. Boot calls this facility *config data*: configuration read and applied as part of its startup process.
4. **Boot** sets **Environment** on **Context** and calls refresh, the operation that prepares the context and initializes its managed objects.
5. During configuration parsing, **Context** consults **Environment** for any profile conditions. The example has none on its beans; this step applies when a definition carries `@Profile`.
6. **Context** invokes the factory method on **Dispatch config** when it creates the settings bean. Profile decisions have already been made for definitions that reached this point.
7. **Dispatch config** asks **Environment** for the required integer. This is a synchronous call on the thread creating the bean.
8. **Environment** searches for the key and returns the converted value if it can. A missing or unconvertible value fails the call instead of returning a number.
9. **Dispatch config** validates the interval and returns the settings object to **Context**. Spring retains that object as a singleton, meaning one shared instance of this bean for this application context.

### Before Refresh: Prepare and Order the Inputs

`SpringApplication.run` performs environment preparation. The environment implements `ConfigurableEnvironment`, the mutable extension of `Environment`. The mutable interface exposes the source collection through `getPropertySources()` and provides methods for changing active and default profiles. Application code that only reads configuration generally needs the narrower `Environment` interface.

Boot’s `ConfigDataEnvironmentPostProcessor` applies config data to the environment. It can load the base `application.yml` and profile-specific inputs such as `application-staging.yml` when `staging` is active. Boot has to discover settings that affect configuration loading early: it cannot wait for a bean constructor to tell it which documents should have contributed to that bean’s creation. This is also why putting a property into the environment during ordinary bean creation cannot cause Boot to go back and reload config data.

The collection exposed by `getPropertySources()` is `MutablePropertySources`. It maintains an ordered list of `PropertySource<?>` objects and supports placement operations such as `addFirst` and `addLast`. A normal lookup traverses the order it sees; it does not sort the sources when you request a value. Sources can use different backing objects. For example, `MapPropertySource` reads from a map, and `SystemEnvironmentPropertySource` handles name variations needed for operating-system variables.

### During Refresh: Decide Which Definitions Participate

An *application context* manages bean definitions and the objects created from them. `AbstractApplicationContext.refresh()` includes a phase that invokes bean factory post-processors before the phase that creates ordinary, non-lazy singletons. A bean factory post-processor can inspect or modify definitions before those definitions are used to create objects. `ConfigurationClassPostProcessor` works in this phase to process configuration classes and their bean methods.

For `@Profile`, Spring uses `ProfileCondition`. The condition tests the profile expression against the environment. If a configuration class does not match, its bean methods are not registered through that class. If the annotation is on an individual bean method, the decision applies to that method. In either case, a skipped definition does not wait in the background for a future profile change.

The environment also makes a profile decision available to application code through `acceptsProfiles(Profiles.of("staging"))`. This checks a named profile against the active profiles, or against the default profiles if none are active. It does not register or remove anything. A new result from that method after a programmatic profile change is not evidence that Spring reran configuration parsing.

### During Bean Creation: Resolve, Convert, Validate

Framework’s environment base class, `AbstractEnvironment`, delegates property operations to a `ConfigurablePropertyResolver`. Framework’s standard implementation for an ordered set of sources is `PropertySourcesPropertyResolver`; Boot can supply a resolver suited to its configuration property sources. The teaching model is the same: ask the sources in order, select the first available value, and convert the selected value rather than searching for the first value that happens to convert.

`Environment` also exposes placeholder resolution. A *placeholder* refers to another property with a string such as `${dispatch.poll-interval-seconds}`. The resolver can resolve nested placeholders in string property values. That is another lookup, not another file load. A missing reference can cause resolution to fail even though the outer property itself is present. A plain scalar such as `30` avoids that extra dependency in this example.

If `--dispatch.poll-interval-seconds=fast` wins, the resolver cannot turn it into an `Integer`. If the value is `0`, conversion succeeds and the factory method rejects it. Both failures happen while creating the bean; neither falls through to the `30` in YAML. Without a successful refresh, the runner does not print a startup report.

In this example, preparation and bean construction run on the startup thread. There is no polling thread keeping YAML and the settings object in sync. A later `getProperty` call makes a new lookup against the environment it sees at that point. Reading `settings.pollInterval()` instead returns the value stored at startup and does not traverse any property sources.

### See It Yourself

Set a breakpoint in `ConfigDataEnvironmentPostProcessor.postProcessEnvironment` and another on the `getRequiredProperty` call in `DispatchConfiguration.dispatchSettings`. Start with `--dispatch.poll-interval-seconds=5`. The first breakpoint is reached during environment preparation; the second is reached during bean creation. At the second breakpoint, inspect the source collection on the concrete `ConfigurableEnvironment`, then step over the lookup. The result is `5`, even though the YAML still says `30`.

Repeat with `--dispatch.poll-interval-seconds=fast`. The factory method does not reach the range check. Repeat with `0`; it reaches and fails that check. Those two failures distinguish a value Spring cannot convert from a value the application can understand but refuses to use.

**Key points**
- Boot loads config data before context refresh; Framework evaluates profile conditions before ordinary singleton creation.
- `MutablePropertySources` keeps the source order; lookup uses that order rather than ranking values.
- Conversion, application validation, and storage in a settings bean are separate steps.

## Make Overrides Predictable

During an incident, “the YAML says 30” is not proof that the service is using 30. Look at the input that the running process actually received. A deployment can add an argument after the jar name, set a JVM property before it, or inject an operating-system variable. Each of those can explain a mismatch without a code change.

```mermaid
flowchart TD
    Symptom["Unexpected interval"] --> Startup["Did startup succeed?"]
    Startup -->|"No"| Failure["Read the startup cause"]
    Startup -->|"Yes"| Order["Inspect source order"]
    Failure --> Fix["Correct the winning input"]
    Order --> Fix
    Fix --> Verify["Relaunch and verify"]
```

1. **Unexpected interval** is the symptom: either the process refuses to start or the reported interval differs from the intended value.
2. **Did startup succeed?** separates a creation failure from a valid but unexpected setting.
3. On **No**, **Read the startup cause** distinguishes a missing key, a conversion failure, and a range check. Each points to a different correction.
4. On **Yes**, **Inspect source order** checks which launch input can account for the reported number. Inspect the process’s supplied configuration, not just the file in source control.
5. **Correct the winning input** means fixing or removing the unexpected override. Editing a masked default cannot change the result.
6. **Relaunch and verify** recreates the settings bean from the corrected inputs. Check the startup report before treating the change as effective.

### Wrong: Read the Operating System on Every Call

```java
package com.example.dispatch;

import java.time.Duration;

public final class OsOnlyDispatchTiming {

    public Duration pollInterval() {
        // Bypasses Spring's source order and reads the same input on every call.
        String raw = System.getenv().getOrDefault("DISPATCH_POLL_INTERVAL_SECONDS", "30");
        return Duration.ofSeconds(Long.parseLong(raw));
    }
}
```

This code is not wrong because `System.getenv` is intrinsically slow. It is wrong because it creates a second configuration contract. It ignores YAML and command-line overrides, duplicates the default, and postpones parsing until whoever calls the method. It also accepts values such as `0` and `-1`, which are parseable but outside the service’s policy. A scheduling loop built around those values can run too often or fail when it tries to schedule the next poll.

### Right: Reuse the Validated Startup Value

```java
package com.example.dispatch;

import java.time.Duration;

import org.springframework.stereotype.Component;

@Component
public final class DispatchTiming {

    private final DispatchSettings settings;

    public DispatchTiming(DispatchSettings settings) {
        this.settings = settings;
    }

    public Duration pollInterval() {
        // Reuses the value that passed startup validation.
        return settings.pollInterval();
    }
}
```

There is no repeated source traversal or numeric parsing on the polling path. The tradeoff is deliberate: changing a launch input requires recreating the application process to build a new `DispatchSettings`. For an interval that rarely changes, a verified rollout is usually easier to reason about than a live update. The range limit still does not protect a shared carrier from every replica waking up at the same instant. That load pattern is a scheduling problem, not a configuration lookup problem.

### Test the Order Without Touching Your Shell

You can test source ordering with a standalone Framework environment. This program supplies one synthetic source at the front and one at the back. It removes the two standard sources first so that a real machine property cannot change the result.

```java
package com.example.dispatch;

import java.util.Map;

import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.MutablePropertySources;
import org.springframework.core.env.StandardEnvironment;

public final class DispatchPrecedenceCheck {

    private static final String INTERVAL_KEY = "dispatch.poll-interval-seconds";

    public static void main(String[] args) {
        StandardEnvironment environment = new StandardEnvironment();
        MutablePropertySources sources = environment.getPropertySources();

        sources.remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
        sources.remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME);
        sources.addLast(new MapPropertySource("file-defaults", Map.of(INTERVAL_KEY, "30")));
        sources.addFirst(new MapPropertySource("deployment", Map.of(INTERVAL_KEY, "5")));

        System.out.println(environment.getRequiredProperty(INTERVAL_KEY, Integer.class));

        sources.remove("deployment");
        System.out.println(environment.getRequiredProperty(INTERVAL_KEY, Integer.class));
    }
}
```

The program prints `5` and then `30`. It proves the lookup rule, not Boot’s file-loading behavior: the sources are maps, and `file-defaults` is only a name. Verify real precedence with a packaged application launch as well. When diagnosing a sensitive property, record the source and the reason for the failure without printing the raw secret or dumping an entire configuration map.

**Key points**
- Fix or remove the source that wins; changing an overridden default has no effect.
- A startup settings object keeps parsing and validation off the polling path.
- A map-based check proves lookup order; a packaged launch also exercises Boot’s loading and argument handling.

## What the Environment Abstraction Is NOT

```mermaid
flowchart LR
    Env["Environment"] --> Read["Resolve properties"]
    Env --> Check["Check profiles"]
    Read -.->|"Does not bind a settings object"| Bind["Configuration binding"]
    Read -.->|"Does not watch files"| Reload["Live reload"]
    Check -.->|"Does not authorize users"| Auth["Authorization"]
```

1. **Environment** provides **Resolve properties**: look up a named setting and optionally convert its value.
2. **Environment** provides **Check profiles**: test which named configuration conditions match.
3. **Resolve properties** does not perform **Configuration binding**, which assembles an object from a group of properties.
4. **Resolve properties** does not perform **Live reload**, which would detect changes and deliver them to running consumers.
5. **Check profiles** does not perform **Authorization**, which decides whether a caller may perform an action.

### Not an Object Binder

`getRequiredProperty(key, Integer.class)` resolves one property and converts it to one target type. Configuration binding maps a group of keys into a structured object. In the example, Spring converts the integer, but `DispatchConfiguration` explicitly constructs the `DispatchSettings` record. If you find yourself writing dozens of nearby lookups, switch to Boot’s `@ConfigurationProperties` rather than growing a hand-written binder. The environment still supplies the inputs; binding solves a different problem.

### Not a Live Configuration Service

Replacing a property source can change the result of a later lookup, as the precedence program demonstrates. It does not mutate a `Duration` already stored in `DispatchSettings`. Likewise, editing the YAML file does not make a running Boot application reread it. If a service genuinely needs live updates, design how changes are validated, published, and handled by work that is already running. Otherwise, keep the documented restart boundary.

### Not a Security Boundary

A profile can decide whether a carrier simulator is part of the deployment. It cannot decide whether a particular caller is allowed to use an endpoint. Nor does putting credentials in a property source turn the environment into a secret vault. Deployment controls govern which inputs reach the process, a secret management system controls access to secret material, and authorization checks govern what callers can do.

**Key points**
- Resolving a scalar is not the same as binding a group of properties.
- A changed source does not update objects that already captured a value.
- Profiles select configuration; they do not enforce permissions.

## Putting It All Together

The deployment contract for `dispatch.poll-interval-seconds` is now small enough to document in one sentence: the setting is a whole number of seconds, defaults to 30 in the packaged application, and must be between 1 and 300. Use a deployment override when the value differs. You do not need a profile just to set the interval.

```mermaid
flowchart LR
    Default["Packaged default"] --> Resolve["Resolve interval"]
    Override["Deployment override"] --> Resolve
    Resolve --> Validate["Validate at startup"]
    Validate -->|"Valid"| Run["Use stored interval"]
    Validate -->|"Invalid"| Stop["Fail startup"]
```

1. **Packaged default** supplies `30` when no higher-priority source provides the key.
2. **Deployment override** supplies a higher-priority value when the deployment needs a different interval. Its presence, not the size of the number, makes it win.
3. **Resolve interval** selects and converts the winning value. A missing or unconvertible value cannot proceed as a valid interval.
4. **Validate at startup** checks the application’s allowed range for a successfully converted number.
5. On **Valid**, **Use stored interval** means consumers share the validated value for the lifetime of the context.
6. On **Invalid**, **Fail startup** means the application does not proceed with a hidden fallback. A failure during resolution has the same startup outcome.

These launches exercise the deployment contract. Boot’s operating-system source can translate `DISPATCH_POLL_INTERVAL_SECONDS` to the application property name. With no command-line or JVM override in the first launch, the report reads `Dispatch poll interval: 60 seconds`. The second launch demonstrates that a command-line property wins over the variable and reports `Dispatch poll interval: 5 seconds`. The third supplies a number that passes conversion but fails validation, so it never prints a successful report.

```bash
DISPATCH_POLL_INTERVAL_SECONDS=60 java -jar dispatch.jar
DISPATCH_POLL_INTERVAL_SECONDS=60 java -jar dispatch.jar --dispatch.poll-interval-seconds=5
java -jar dispatch.jar --dispatch.poll-interval-seconds=0
```

The point is not to make every class depend on `Environment`. It is to give each setting one application name, one well-defined path from deployment input to runtime value, and one place to reject bad configuration. When an override wins, you can explain why. When it is invalid, you can find out before it changes the service’s behavior under load.

**Key points**
- Give each setting one canonical name, a clear unit, and an explicit range.
- Test the packaged default, an override, and a rejected value.
- Resolve configuration at the boundary and pass validated values into application code.
