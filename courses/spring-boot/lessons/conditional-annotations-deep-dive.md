# Conditional Annotations Deep Dive

On Monday, the warehouse team gives your order service a folder for shipment manifests. A manifest lists the orders ready to ship. You add a `ManifestWriter` that writes each manifest to a file, and the warehouse can pick up its first batch.

On Tuesday, a developer starts the service on a laptop. The laptop has build output, local credentials, and no warehouse folder. It should not make a warehouse delivery just because it runs the same application.

You could put an `if` inside `write()`. That would stop the file write, but Spring would still create the writer and any other objects it needs. A constructor that checks the folder could still stop the laptop from starting, even though no delivery was requested.

Instead, let the laptop start with no writer. Let the warehouse deployment opt in to a file writer. If an integration test supplies its own writer, let the built-in one step aside. The question changes from “Should this object do anything?” to “Should Spring register this object at all?”

**A conditional annotation tells Spring to register a bean definition only when a requirement is met while it builds the application context.**

## Decide What Belongs in the Application

A *bean* is an object Spring manages. A *bean definition* is the recipe Spring registers before it creates that object: it identifies the bean and tells Spring how to make it. The *application context* holds those recipes, creates the objects, and connects objects to the dependencies they need. A condition usually decides whether the recipe goes into the registry; it does not inspect the result of running the recipe.

For manifests, make two decisions. First, is the built-in delivery feature enabled in this deployment? Second, has the application already registered a `ManifestWriter`? If the feature is off, contribute nothing. If a writer already exists, preserve it. Otherwise, register the file writer.

```mermaid
flowchart TD
    Config["Evaluate built-in manifest configuration"] --> Enabled{"Manifest delivery enabled?"}
    Enabled -->|"No"| Skip["Skip the built-in configuration"]
    Enabled -->|"Yes"| Existing{"ManifestWriter already registered?"}
    Existing -->|"Yes"| Keep["Keep the existing writer"]
    Existing -->|"No"| Register["Register the file writer"]
```

1. **Evaluate built-in manifest configuration** starts the decision about what the feature contributes, not whether any request should write a file.
2. **Manifest delivery enabled?** checks a setting for this application startup. **No** leads to **Skip the built-in configuration**, so none of its bean methods contribute a definition.
3. **Yes** leads to **ManifestWriter already registered?** This checks eligible beans known to the factory at the time of evaluation, including eligible definitions and already registered singletons.
4. If the answer is **Yes**, **Keep the existing writer** means the built-in configuration does not add another one. It does not change or disable the existing writer.
5. If the answer is **No**, **Register the file writer** adds the recipe. Spring creates the object later.

Spring Framework supplies `@Conditional`, which points to one or more implementations of its `Condition` interface. Each implementation answers whether the associated definition is eligible. Spring Boot builds on that mechanism with annotations for common questions, so most application code never needs to implement `Condition` directly.

Use `@ConditionalOnProperty` when the decision belongs to a deployment setting. Use `@ConditionalOnClass` when the decision depends on whether a Java type is available to the application’s class loader, the part of the JVM that locates and loads classes. Those questions are different: adding a library to the application might make a feature possible, but it does not mean the operator wants it enabled.

Use `@ConditionalOnBean` when a component needs another bean to have been registered already. Use `@ConditionalOnMissingBean` when providing a default that should step aside for a replacement. Neither annotation simply asks whether a Java class exists. An interface can be available to the class loader even when no bean implements it.

A condition on a configuration class gates the whole configuration; a condition on a `@Bean` method gates just that method’s contribution. Place a feature-wide switch on the class, and put a replacement check on the specific default bean. This makes it clear which entries disappear together and which can be replaced independently.

The setting in this example controls **the built-in writer**, not every writer in the application. An application-defined writer remains registered even when the built-in feature is off. If the requirement is “nobody may deliver a manifest in this environment,” enforce that rule at the point where delivery is requested, across every implementation.

**Key points**
- A condition controls registration; it does not wrap calls to the finished bean.
- Class availability, deployment intent, and bean availability are separate questions.
- Put each condition at the smallest scope that expresses the real requirement.

## Build an Opt-In Default

Start with the contract the warehouse code needs: write a manifest and return the path to the file. The caller does not need to know how the writer was selected. The `IOException` is deliberate: callers must decide what to do if the filesystem rejects the write.

```java
package com.example.manifest;

import java.io.IOException;
import java.nio.file.Path;

@FunctionalInterface
public interface ManifestWriter {

    Path write(String manifest) throws IOException;
}
```

The file implementation receives its directory through its constructor. The directory must already exist; neither construction nor application startup creates it. `Files.createTempFile` creates a new file at a path that did not already exist, so concurrent calls do not open the same existing manifest. Callers do not choose the filename. For this lesson the file is read after `write` returns, not picked up by a process watching the directory. A watcher would need a separate handoff protocol.

```java
package com.example.manifest;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

public final class DirectoryManifestWriter implements ManifestWriter {

    private final Path directory;

    public DirectoryManifestWriter(Path directory) {
        this.directory = directory;
    }

    @Override
    public Path write(String manifest) throws IOException {
        Path target = Files.createTempFile(directory, "manifest-", ".txt");
        return Files.writeString(target, manifest);
    }
}
```

The built-in configuration is an *auto-configuration*: a configuration Boot imports for an opted-in application and processes after ordinary application configuration. That order matters for replacement. By the time the default checks for a `ManifestWriter`, a regular application `@Bean` that supplies one can already be visible.

```java
package com.example.manifest;

import java.nio.file.Path;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
@ConditionalOnProperty(
        prefix = "warehouse.manifests",
        name = "enabled",
        havingValue = "true")
public class ManifestAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(ManifestWriter.class)
    ManifestWriter manifestWriter(
            @Value("${warehouse.manifests.directory}") String directory) {
        return new DirectoryManifestWriter(Path.of(directory));
    }
}
```

Register the auto-configuration in the resource `src/main/resources/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`. This file lists fully qualified class names, one per line. Do not also import this class as ordinary application configuration or arrange for a custom component scan to pick it up. Its role is to provide a default after application configuration has had a chance to contribute.

```text
com.example.manifest.ManifestAutoConfiguration
```

On a warehouse deployment, supply these values in `application.yml`. Here `/var/warehouse/manifests` is a directory the deployment provisions and grants the service permission to write to.

```yaml
warehouse:
  manifests:
    enabled: true
    directory: /var/warehouse/manifests
```

`prefix` and `name` combine to form `warehouse.manifests.enabled`. `havingValue = "true"` expresses the opt-in explicitly. A missing property does not match by default, because `matchIfMissing` defaults to `false`. Omitting `havingValue` would ask a different question: is the property present and not equal to `false`? A stray value such as `treu` would then match. With the explicit comparison, it does not match; it is not reported as a validation error either.

The `directory` placeholder is needed only when Spring creates the default writer. If the switch is off, the configuration contributes nothing. If a replacement exists, the built-in factory method is skipped, so the replacement does not have to supply a directory it will never use. In a normal Boot application, if the default wins and no directory is configured, the unresolved placeholder fails bean creation. A plain `ApplicationContextRunner` only reproduces that failure if you also configure strict placeholder resolution.

A component that genuinely supports running without delivery can receive an `ObjectProvider<ManifestWriter>` through its constructor. An `ObjectProvider` is a Spring handle for looking up a dependency on demand. Here, `getIfAvailable()` returns `null` when there is no candidate, and the method tells the caller that no file was produced. This is optional consumption, not a second check of the configuration property.

```java
package com.example.manifest;

import java.io.IOException;
import java.nio.file.Path;
import java.util.Optional;

import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Service;

@Service
public final class ManifestDelivery {

    private final ObjectProvider<ManifestWriter> writers;

    public ManifestDelivery(ObjectProvider<ManifestWriter> writers) {
        this.writers = writers;
    }

    public Optional<Path> deliver(String manifest) throws IOException {
        ManifestWriter writer = writers.getIfAvailable();
        if (writer == null) {
            return Optional.empty();
        }
        return Optional.of(writer.write(manifest));
    }
}
```

```mermaid
flowchart LR
    Caller["Warehouse batch"] --> Delivery["ManifestDelivery"]
    Delivery --> Provider["ObjectProvider"]
    Provider -->|"No candidate"| Empty["Empty result"]
    Provider -->|"Writer selected"| Writer["ManifestWriter"]
    Writer -->|"Write completed"| Path["Path to manifest"]
```

1. **Warehouse batch** calls **ManifestDelivery** with the contents it wants delivered.
2. **ManifestDelivery** asks **ObjectProvider** for a `ManifestWriter` in the application context. It does not consult `application.yml`.
3. **No candidate** leads to **Empty result**: `deliver` returns `Optional.empty()` without touching the filesystem.
4. **Writer selected** leads to **ManifestWriter**: `deliver` invokes the selected object. That can be the default or an application replacement.
5. **Write completed** leads to **Path to manifest**: `deliver` returns the path in an `Optional`. If the write throws, the caller receives the exception instead of either success result.

`getIfAvailable()` is not a way to choose randomly between writers. If several are eligible and Spring cannot select one, it reports ambiguity. The default’s condition prevents the default from adding to that ambiguity; it cannot fix two conflicting application beans. Where delivery is mandatory, inject `ManifestWriter` directly and let startup fail if Spring cannot satisfy the dependency.

**Key points**
- Specify `havingValue = "true"` for an explicit opt-in.
- Register auto-configuration as an import so application definitions can win first.
- Make the consumer optional only if no writer is a valid operating mode.

## Under the Hood

The key distinction is **reading configuration versus creating objects**. When you write `@ConditionalOnMissingBean` on `manifestWriter()`, Spring can make the decision without calling the method. It reads its annotations and type information while it is working with definitions. The method that calls `new DirectoryManifestWriter(...)` runs later, and only if its definition was registered.

```mermaid
sequenceDiagram
    participant Boot
    participant Context as Application context
    participant Config as Configuration processing
    participant Eval as Condition evaluation
    participant Beans as Bean factory
    participant Auto as ManifestAutoConfiguration bean
    Boot->>Context: Refresh
    Context->>Config: Run ConfigurationClassPostProcessor
    Config->>Eval: Check enabled property while parsing the deferred import
    Eval-->>Config: Property matches
    Config->>Beans: Register ordinary application @Bean definitions
    Config->>Eval: Recheck enabled property before registering auto-configuration
    Eval-->>Config: Property still matches
    Config->>Eval: Evaluate the missing-bean condition on manifestWriter
    Eval->>Beans: Query eligible beans by type without eager initialization
    Beans-->>Eval: No matching writer
    Eval-->>Config: Missing-bean condition matches
    Config->>Beans: Register the manifestWriter definition
    Context->>Beans: Pre-instantiate non-lazy singletons
    Beans->>Auto: Invoke manifestWriter with the resolved directory argument
    Auto-->>Beans: DirectoryManifestWriter
```

1. **Boot** starts the refresh. The **application context** runs `ConfigurationClassPostProcessor` before ordinary singleton pre-instantiation.
2. During parsing of the deferred import, Spring checks the class-level property condition against the `Environment`. If it fails, the writer is not registered.
3. The configuration reader registers ordinary application `@Bean` definitions before it reaches this auto-configuration. It rechecks the class-level condition during registration.
4. The reader then evaluates the writer method’s missing-bean condition. Boot queries the factory for eligible writers without eagerly creating them. A matching writer would make the default back off.
5. With no matching writer, the reader registers the `manifestWriter` definition. The object has not been created yet.
6. Later in refresh, the context asks the factory to pre-instantiate non-lazy singletons. The factory resolves the directory argument and invokes `manifestWriter()` on the **ManifestAutoConfiguration bean**, which returns the file writer.

Here is the same path at debugger level, using the warehouse values and no application replacement.

1. **Boot prepares the settings and context.** `SpringApplication` prepares the `Environment` before it refreshes the context. The `Environment` exposes configuration from property sources such as `application.yml` and environment variables. It is the effective value of the property that matters. The condition does not open a YAML file to find it. The context already has a `DefaultListableBeanFactory` to hold definitions as they are registered.

2. **Spring reads configuration metadata.** During refresh, `ConfigurationClassPostProcessor` drives configuration processing. `ConfigurationClassParser` reads metadata, meaning the descriptive information about a class and its annotations. `AutoConfigurationImportSelector` participates through Spring’s deferred import mechanism: its imports are handled after the parser has processed the ordinary configuration candidates. This brings `ManifestAutoConfiguration` into the configuration model without turning it into a normally scanned application component.

3. **Spring checks whether the configuration is eligible.** Framework’s `ConditionEvaluator` finds the `@Conditional` declarations associated with the annotated element, including declarations reached through Boot’s annotations. It calls the relevant `Condition` implementations. For `@ConditionalOnProperty`, that implementation is Boot’s `OnPropertyCondition`. It checks the property against the annotation’s settings using the `Environment`. A class-level condition can be evaluated as configuration is processed; do not write a custom condition that assumes it runs exactly once.

4. **Spring checks the registry at the right phase.** `ConfigurationClassBeanDefinitionReader` reads the configuration model and registers definitions for `@Bean` methods. Boot’s `OnBeanCondition`, used by `@ConditionalOnMissingBean`, participates in the registration phase, when definitions already processed can be queried. It checks the specified `ManifestWriter` type against the candidates visible then. An application method declared to return `ManifestWriter` gives Spring the relevant type without having to execute the method. A method declared to return `Object` hides that information at the point it is needed.

5. **The factory stores the recipe by name.** On a match, the reader registers a definition for `manifestWriter` in the registry backed by `DefaultListableBeanFactory`. The registry holds definitions keyed by bean name; Spring also performs type lookups over known bean information. On a non-match, no definition for that default is added. There is no dormant file writer sitting in the singleton store and waiting for the property to change.

6. **The context creates the object later.** During singleton initialization, Spring’s `AbstractAutowireCapableBeanFactory` handles creation of the selected bean. For this factory method it resolves the `@Value` argument, converts the configured string to a `Path` in the method body, and receives the `DirectoryManifestWriter` returned by the method. The shared bean is available through the factory. Resolving `Path.of(...)` constructs a path; it does not verify that the directory exists or that the process can write to it.

7. **The caller thread performs delivery.** The condition and definition registration run as part of startup on the thread refreshing the context. Later, whichever thread calls `deliver` performs the lookup and invokes the writer. The example writes synchronously on that same thread. No condition runs on each delivery, and no worker thread is created by the annotation.

Boot’s conditions can also record outcomes in a `ConditionEvaluationReport`. The report groups outcomes by configuration source, such as a configuration class or bean method, and includes the reasons Boot recorded for a match or non-match. It explains why a recipe was accepted or skipped. It does not claim the recipe was successfully instantiated, let alone that the resulting service can reach a dependency.

### See It Yourself

Run an executable Boot jar with the condition report enabled. Replace `target/warehouse.jar` with the actual jar name. The command-line setting overrides the value in the example `application.yml`.

```bash
java -jar target/warehouse.jar --debug --warehouse.manifests.enabled=false
```

Search the report for `ManifestAutoConfiguration`. With the property set to `false`, look for its property non-match. Run again with `--warehouse.manifests.enabled=true`. With no replacement, look for the positive outcomes for the configuration and its `manifestWriter` method. With a replacement registered as ordinary application configuration, the class can match while the method does not. The exact wording matters less than identifying which of the two decisions changed.

For a debugger trace, set one breakpoint in `SpringBootCondition.matches` and another in `ManifestAutoConfiguration.manifestWriter`. Inspect the annotated source at the first breakpoint because many Boot conditions pass through it. Continue to the second breakpoint. It is reached only when the definition survives and the factory creates that bean. Call `deliver` after startup to see that ordinary calls do not run either step again.

**Key points**
- Spring evaluates conditions against metadata, settings, and definitions before creating regular beans.
- A missing-bean condition only sees the candidates known at the time of its check.
- The condition report explains registration decisions, not operational health.

## Test the Decisions That Can Fail

A useful test does not merely show that an enabled context starts. It proves what is present when the switch is absent, when the default wins, and when the application supplies a replacement. Each case catches a different regression. For example, a replacement test catches both an accidentally removed missing-bean condition and a return type that is too broad for type matching.

`ApplicationContextRunner` is a Boot test utility that starts and closes a small context for each run. Here it loads just the auto-configuration being tested and any user configuration supplied by the test. It does not start a web server. The tests use the Boot test utility, JUnit Jupiter, and AssertJ.

```java
package com.example.manifest;

import java.nio.file.Path;

import org.junit.jupiter.api.Test;

import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import static org.assertj.core.api.Assertions.assertThat;

class ManifestAutoConfigurationTests {

    private final ApplicationContextRunner contextRunner =
            new ApplicationContextRunner()
                    .withConfiguration(AutoConfigurations.of(
                            ManifestAutoConfiguration.class));

    @Test
    void leavesWriterAbsentWhenNotEnabled() {
        contextRunner.run(context ->
                assertThat(context).doesNotHaveBean(ManifestWriter.class));
    }

    @Test
    void createsDirectoryWriterWhenEnabled() {
        contextRunner.withPropertyValues(
                        "warehouse.manifests.enabled=true",
                        "warehouse.manifests.directory=build/manifests")
                .run(context -> {
                    assertThat(context).hasSingleBean(ManifestWriter.class);
                    assertThat(context.getBean(ManifestWriter.class))
                            .isInstanceOf(DirectoryManifestWriter.class);
                });
    }

    @Test
    void keepsApplicationWriterWithoutRequiringDefaultDirectory() {
        contextRunner.withUserConfiguration(ReplacementConfiguration.class)
                .withPropertyValues("warehouse.manifests.enabled=true")
                .run(context -> {
                    assertThat(context).hasSingleBean(ManifestWriter.class);
                    assertThat(context.getBean(ManifestWriter.class))
                            .isSameAs(context.getBean("replacementWriter"));
                });
    }

    @Configuration(proxyBeanMethods = false)
    static class ReplacementConfiguration {

        @Bean
        ManifestWriter replacementWriter() {
            return manifest -> Path.of("test-manifest.txt");
        }
    }
}
```

The replacement returns a path without touching disk because this test checks selection, not delivery. The default test also does not write: `build/manifests` can be absent and the test will still pass. That is deliberate evidence of what the test proves and what it does not. The runner explicitly supplies the auto-configuration, so it also does not test discovery through the imports resource. A separate application startup check can catch an omitted resource entry.

```mermaid
flowchart TD
    Cases["Context runner cases"] -->|"Property absent"| None["No writer"]
    Cases -->|"Enabled with directory"| Default["Directory writer"]
    Cases -->|"Enabled with replacement"| Custom["Application writer"]
    Default -->|"Test actual writes separately"| Disk["Writable directory check"]
```

1. **Context runner cases** start independent contexts so one case’s settings and definitions do not affect the next.
2. **Property absent** leads to **No writer**. The test proves the default is opt-in.
3. **Enabled with directory** leads to **Directory writer**. The test proves the default can be constructed and selected.
4. **Enabled with replacement** leads to **Application writer**. The test proves the default steps aside without resolving its unused directory.
5. **Test actual writes separately** leads from **Directory writer** to **Writable directory check**. Use a temporary directory in a file behavior test, call `write`, then read the returned path and verify its contents. For deployment, make sure the mounted directory is usable by the service’s actual process identity.

One common production surprise is that your application supplies a writer but Spring registers the default too. The wrong way below hides the replacement type behind `Object`. The name differs from the default, so bean-name collision protection does not help. You may not discover the extra writer until a consumer tries to resolve a single candidate.

```java
package com.example.manifest;

import java.nio.file.Path;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class OpaqueWriterConfiguration {

    @Bean
    Object warehouseWriter() { // Hides the writer type during registration.
        return new DirectoryManifestWriter(Path.of("/srv/warehouse/outgoing"));
    }
}
```

The right way is to declare the type Spring needs to find. If a condition needs the implementation type rather than the interface, declare that more specific return type instead. Install only one of these example configurations; they show alternatives for the same user bean.

```java
package com.example.manifest;

import java.nio.file.Path;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class TypedWriterConfiguration {

    @Bean
    ManifestWriter warehouseWriter() { // Exposes the replacement contract.
        return new DirectoryManifestWriter(Path.of("/srv/warehouse/outgoing"));
    }
}
```

Typing a method correctly cannot repair registration order. If one auto-configuration needs a definition contributed by another, declare their order, for example with `@AutoConfiguration(after = ManifestAutoConfiguration.class)` on the dependent configuration. This orders the processing of definitions. It does not force the writer object to be constructed before an unrelated object; express object dependencies through injection.

A different failure appears only under load. A full volume can fail writes after a successful startup, and a slow mount can block the caller during each write. The example creates a file before writing its contents, so an error can leave an empty or partial file. If another process watches the folder, write to a staging location and publish the completed file using a filesystem operation with the guarantees your deployment supports. Handle failed writes and cleanup explicitly. Changing the bean condition cannot fix any of those problems.

**Key points**
- Test missing, enabled, and replaced states in separate contexts.
- Give Spring a useful declared return type before factory methods execute.
- Test filesystem behavior separately from bean selection.

## What Conditional Annotations Are NOT

```mermaid
flowchart LR
    Setting["Startup condition"] --> Registry["Bean registry"]
    Request["Shipment request"] --> Rule["Request-time policy"]
    Writer["Selected writer"] --> IO["Filesystem operation"]
```

1. **Startup condition** controls **Bean registry** during context construction. It decides which definitions Spring has available.
2. **Shipment request** goes through **Request-time policy** when work arrives. That policy can make a different decision for each shipment.
3. **Selected writer** performs a **Filesystem operation** when called. That operation succeeds or fails according to the actual state of the filesystem, not the old registration decision.

### Not a Live Feature Switch

Changing a property after startup does not rerun ordinary configuration processing or remove existing singleton beans. Replacing the property value in a file on disk is not a command to rebuild the context. If operators need to pause deliveries without restarting, put a live decision in the delivery path. That decision needs a source that can update at runtime and a rule for what callers see while delivery is paused.

Use a condition when adding or removing a component changes how the deployment is assembled. Use a runtime policy when the same assembled application must make different decisions over time. A runtime pause and startup opt-in can coexist because they answer different questions.

### Not a Rule for Each Shipment

A condition does not see the order, warehouse, or tenant attached to a call. For example, taking a configuration-time decision based on the first warehouse ID the process sees would be wrong even if you could supply that ID: a second warehouse needs its own decision, not the first warehouse’s answer cached in the bean registry.

Keep authorization, tenant rules, and routing in request or job code, where the input is available. Use conditions to assemble the implementations that code is allowed to choose from. If every request needs a policy decision anyway, creating a separate conditional configuration for each request case buys nothing.

### Not a Health Check or Failover Plan

`@ConditionalOnClass` can tell you that a dependency type is available; it cannot tell you that the dependency is configured or usable. `@ConditionalOnBean` can tell you about a definition that matches; it cannot promise its constructor will succeed. A matching `ManifestWriter` likewise says nothing about free disk space.

Avoid direct network or filesystem probes in a custom `Condition`. They put external latency and failures on the startup path, can run more than once, and produce a decision that grows stale. Use startup validation for prerequisites that must be in place, runtime error handling for the write itself, and health reporting where operators need to see continuing failures.

**Key points**
- Conditions select components at startup; they are not mutable runtime controls.
- Request-specific decisions belong where the request data exists.
- A matching condition proves eligibility, not availability or successful delivery.

## Putting It All Together

Picture the next release going to three places. The laptop has no `warehouse.manifests.enabled` property and no writer. The warehouse sets it to `true` and gets the file writer. The integration test enables the feature but supplies a replacement and never needs a warehouse directory. The laptop and warehouse can run the same packaged application. The test exercises the same built-in configuration in a separate context with a test-only replacement.

```mermaid
flowchart TD
    Build["Packaged application"] --> Laptop["Laptop with no opt-in"]
    Build --> Warehouse["Warehouse with opt-in"]
    Test["Context runner with the same auto-configuration"] --> Integration["Test with opt-in and replacement"]
    Laptop --> Absent["No writer"]
    Warehouse --> Directory["Directory writer"]
    Integration --> Replacement["Application writer"]
```

1. The laptop and warehouse use the same **packaged application**. The **context runner** loads the same auto-configuration class, but supplies the replacement through test configuration instead of launching the packaged application.
2. **Laptop with no opt-in** reaches **No writer** because the property condition does not match. It does not need a placeholder directory value.
3. **Warehouse with opt-in** reaches **Directory writer** because the property matches and no application definition supplies the contract. The deployment must provision the configured directory.
4. **Integration with opt-in and replacement** reaches **Application writer** because the registered replacement makes the missing-bean condition fail. The unused built-in method is not called.

Start with the contract and decide whether the consuming code can operate without it. If not, use a required constructor dependency and fail early when it is missing. If absence is a valid mode, give the caller a distinct result for “not delivered” rather than reporting success for work that never happened.

Next, decide who owns each startup decision. Let a deployment property express operator intent. Let a declared bean type express an application replacement. Put the property on the feature’s configuration and the type check on the default that can be replaced. Keep the creation method free of work that should occur only when you have an actual manifest.

When a deployment surprises you, first read the condition report to find out whether the configuration and method matched. Then inspect the effective property, declared return type, and registration order as appropriate. Once the intended writer exists, stop debugging annotations and follow the actual call: the next failure may simply be a slow or unwritable directory.

**Key points**
- Start with an explicit feature switch and a default that backs off.
- Make “no delivery” distinct from both success and a failed write.
- Diagnose registration first, bean creation second, and actual delivery third.
