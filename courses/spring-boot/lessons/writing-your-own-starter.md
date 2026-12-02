# Writing Your Own Starter

Checkout needs `ORD-1234` to look the same in API responses and support tickets. The team writes a Java formatter and tells Spring to make it available to the application.

Returns needs `RET-1234`, so it copies the Spring setup and changes the prefix. When a third team copies it and leaves `ORD` in place, the platform team has three copies of the setup to maintain.

The platform team packages the shared setup. Checkout and returns now add the same dependency and set their own prefixes in `application.yml`.

A team with older references can supply its own formatter without removing the dependency. A team that doesn't need the shared default can turn it off.

**A Spring Boot starter is a dependency that brings in the libraries for a feature, often including auto-configuration that supplies defaults when the application meets stated conditions.**

## Decide What the Starter Owns

A dependency is a library named in the application's build. The *classpath* is where Java finds classes and resources. Putting `ReferenceFormatter` on the classpath makes the type available, but it doesn't make a *bean*: an object Spring manages and can supply to other objects. Supplying a dependency this way is called *injection*.

*Auto-configuration* is Spring configuration that Boot discovers from a library. This starter should register a default formatter when the feature is enabled and no formatter has already been registered. The application still decides what prefix it wants and whether it needs a formatter at all.

```mermaid
flowchart LR
    A["Checkout app"] --> B["Starter dependency"]
    B --> C["Auto-configuration library"]
    A --> D["Checkout settings"]
    D --> C
    C --> E["Default formatter"]
```
1. **Checkout app** declares **Starter dependency** instead of copying Spring configuration.
2. **Starter dependency** brings in **Auto-configuration library**, which contains the formatter contract and its Spring integration.
3. **Checkout app** sets **Checkout settings** in its own `application.yml`.
4. **Checkout settings** tell **Auto-configuration library** whether to offer the default and which prefix to use.
5. **Auto-configuration library** supplies **Default formatter** only when its conditions pass.

Use two Maven modules. `reference-spring-boot-autoconfigure` contains the code and discovery resource. `reference-spring-boot-starter` contains just a `pom.xml` that pulls in the integration and Boot's base starter. A dependency obtained through another dependency is *transitive*. Publish both modules as ordinary JARs, not as executable Boot archives.

There's no need for a third module until someone wants the formatter without the Spring integration. And if only checkout needs this setup, put it in checkout. A starter makes sense when multiple applications want the same default and someone will maintain that contract.

**Key points**
- The starter adds dependencies; auto-configuration decides which beans to register.
- Put shared defaults in the library and application choices in the application.
- Publish ordinary library JARs; only the consumer needs to run Boot.

## Build and Use the Starter

Use Maven 3.9+ and a JDK 25 compiler. Check `mvn -version`: Maven can be using a different JDK from the one you expect. The build sets `--release 25`, so the published classes require Java 25 or later at runtime. That's a constraint of this example, not a claim about Boot's minimum Java version.

The build also requires `org.springframework.boot:spring-boot-dependencies:4.2.0` to resolve from a repository your Maven installation can access. If that release is unavailable to you, resolve that prerequisite before debugging the Java code. Use a matching Boot 4.2.0 consumer; this is not a Boot 3 drop-in, even if the consumer runs on Java 25. Supporting another Boot line means building and testing against that line's dependencies.

### Set Up the Two Modules

Save this as the root `pom.xml`. The *bill of materials*, or BOM, supplies dependency versions but doesn't add dependencies. It also doesn't manage the Maven plugins in this build, so pin those separately.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>reference-parent</artifactId>
    <version>1.0.0</version>
    <packaging>pom</packaging>
    <modules>
        <module>reference-spring-boot-autoconfigure</module>
        <module>reference-spring-boot-starter</module>
    </modules>
    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>
    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-dependencies</artifactId>
                <version>4.2.0</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>
    <build>
        <pluginManagement>
            <plugins>
                <plugin>
                    <groupId>org.apache.maven.plugins</groupId>
                    <artifactId>maven-compiler-plugin</artifactId>
                    <version>3.14.1</version>
                </plugin>
                <plugin>
                    <groupId>org.apache.maven.plugins</groupId>
                    <artifactId>maven-surefire-plugin</artifactId>
                    <version>3.5.4</version>
                </plugin>
            </plugins>
        </pluginManagement>
    </build>
</project>
```

```mermaid
flowchart LR
    A["Checkout app"] --> B["Reference starter"]
    B --> C["Boot base starter"]
    B --> D["Reference integration"]
    C --> E["Boot auto-configure API"]
    D -.-> E
```
1. **Checkout app** declares **Reference starter** to get the complete feature.
2. **Reference starter** brings in **Boot base starter** as its supported Boot foundation.
3. **Reference starter** also brings in **Reference integration**, which contains the feature code.
4. **Boot base starter** supplies **Boot auto-configure API** to the consumer.
5. **Reference integration** compiles against **Boot auto-configure API**, but the dotted arrow marks an optional Maven dependency: this edge doesn't pull Boot into consumers on its own.

Save the next file as `reference-spring-boot-autoconfigure/pom.xml`. Maven's `<optional>true</optional>` keeps an API on this module's compile and test classpaths without passing it to consumers transitively. Use that for Boot here because the Boot application or starter supplies it. Apply the same rule to a driver or client used only by a conditional integration. Make it a normal dependency of a starter only if that starter promises the integration out of the box. Maven's `provided` scope likewise doesn't propagate, but it also omits the dependency from this project's runtime classpath; use it when the runtime is expected to supply the library.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>com.example</groupId>
        <artifactId>reference-parent</artifactId>
        <version>1.0.0</version>
    </parent>
    <artifactId>reference-spring-boot-autoconfigure</artifactId>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-autoconfigure</artifactId>
            <optional>true</optional>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <configuration>
                    <annotationProcessorPaths>
                        <path>
                            <groupId>org.springframework.boot</groupId>
                            <artifactId>spring-boot-configuration-processor</artifactId>
                            <version>4.2.0</version>
                        </path>
                    </annotationProcessorPaths>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

The configuration processor runs at build time and generates `META-INF/spring-configuration-metadata.json`. Editors can use it to suggest property names and types. It infers `example.reference.prefix` from the properties record below, but it doesn't infer the `enabled` switch from a condition. For that key, add `src/main/resources/META-INF/additional-spring-configuration-metadata.json` to the integration module:

```json
{
  "properties": [
    {
      "name": "example.reference.enabled",
      "type": "java.lang.Boolean",
      "defaultValue": true,
      "description": "Whether to register the reference formatter auto-configuration."
    }
  ]
}
```

Save this as `reference-spring-boot-starter/pom.xml`. No web server or driver is needed to format a string.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>com.example</groupId>
        <artifactId>reference-parent</artifactId>
        <version>1.0.0</version>
    </parent>
    <artifactId>reference-spring-boot-starter</artifactId>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
        </dependency>
        <dependency>
            <groupId>com.example</groupId>
            <artifactId>reference-spring-boot-autoconfigure</artifactId>
            <version>${project.version}</version>
        </dependency>
    </dependencies>
</project>
```

### Implement the Default

Put each type in its own file under `reference-spring-boot-autoconfigure/src/main/java/com/example/reference/`. Consumers depend on the interface; the implementation receives its prefix through its constructor.

```java
package com.example.reference;

@FunctionalInterface
public interface ReferenceFormatter {
    String format(long number);
}
```

```java
package com.example.reference;

final class PrefixReferenceFormatter implements ReferenceFormatter {
    private final String prefix;

    PrefixReferenceFormatter(String prefix) {
        this.prefix = prefix;
    }

    @Override
    public String format(long number) {
        return prefix + "-" + number;
    }
}
```

Spring's `Environment` is its view of configuration values from sources such as `application.yml` and command-line arguments. *Binding* uses those values to construct or populate a typed object. Here, Boot binds the prefix and uses `REF` if the value is missing.

```java
package com.example.reference;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

@ConfigurationProperties("example.reference")
public record ReferenceProperties(@DefaultValue("REF") String prefix) {
}
```

A *bean definition* is Spring's recipe for creating a bean. A *condition* decides whether to register configuration or a bean definition. Put the enable condition on the class to gate the whole integration. Put the missing-bean condition on the factory method so the default *backs off*: it isn't registered if an eligible formatter is already defined.

```java
package com.example.reference;

import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
@ConditionalOnProperty(
        prefix = "example.reference",
        name = "enabled",
        havingValue = "true",
        matchIfMissing = true)
@EnableConfigurationProperties(ReferenceProperties.class)
public class ReferenceAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(ReferenceFormatter.class) // Keep a consumer's formatter.
    ReferenceFormatter referenceFormatter(ReferenceProperties properties) {
        return new PrefixReferenceFormatter(properties.prefix());
    }
}
```

Create `src/main/resources/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` in the integration module. It lists fully qualified class names, one per line.

```text
com.example.reference.ReferenceAutoConfiguration
```

### Run a Separate Consumer

Run `mvn clean install` at the starter project's root. Then create a separate Maven application. This is its complete `pom.xml`; it doesn't inherit the starter project's parent.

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
    <artifactId>checkout</artifactId>
    <version>1.0.0</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>com.example</groupId>
            <artifactId>reference-spring-boot-starter</artifactId>
            <version>1.0.0</version>
        </dependency>
    </dependencies>
</project>
```

In checkout's `src/main/resources/application.yml`, set the prefix:

```yaml
example:
  reference:
    prefix: ORD
```

Put `CheckoutApplication` in `src/main/java/com/example/checkout/`. The runner is a bean whose callback Boot invokes after context refresh. Its factory method needs exactly one resolvable formatter.

```java
package com.example.checkout;

import com.example.reference.ReferenceFormatter;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args);
    }

    @Bean
    ApplicationRunner printReference(ReferenceFormatter formatter) {
        return arguments -> System.out.println(formatter.format(1234));
    }
}
```

Run `mvn spring-boot:run` in checkout. The runner prints `ORD-1234`. Checkout's *component scan*, which finds annotated application classes by package, starts at `com.example.checkout`. It doesn't visit the sibling `com.example.reference` package. The imports resource is what connects them.

**Key points**
- Verify the compiler, runtime, and Boot artifact prerequisites before building.
- Keep optional integration dependencies out of the consumer's classpath unless the starter promises them.
- Generate configuration metadata for editors; it doesn't validate runtime values.
- Test discovery in a consumer that neither scans nor explicitly imports the library configuration.

## Under the Hood

Two events explain this starter: Boot finds and registers a recipe, then Spring creates the object from that recipe. They happen during *context refresh*, when Spring prepares the application context, the container that holds bean definitions and supplies beans.

```mermaid
sequenceDiagram
    participant Boot as SpringApplication
    participant Context as Application context
    participant Config as Configuration processing
    participant Group as Auto-configuration import group
    participant Selector as AutoConfigurationImportSelector
    participant Factory as Bean factory
    participant Reference as Reference config
    Boot->>Context: Refresh
    Context->>Config: Run configuration registry post-processing
    Config->>Config: Parse initial application configuration
    Config->>Group: Process deferred auto-configuration imports
    Group->>Selector: Obtain candidate entries
    Selector-->>Group: Return filtered candidates and exclusions
    Group->>Group: Apply combined exclusions and sort candidates
    Group-->>Config: Return ordered imports
    Config->>Config: Parse selected configurations
    Config->>Factory: Register matching definitions
    Context->>Factory: Initialize non-lazy singletons
    Factory->>Factory: Resolve bound properties
    Factory->>Reference: Call formatter factory method
    Reference-->>Factory: Return default formatter
```
1. **SpringApplication** refreshes the **Application context**. During registry post-processing, `ConfigurationClassPostProcessor` uses its parser to read the initial application configuration, starting with `CheckoutApplication`.
2. After that initial parse, the parser processes deferred imports through the **Auto-configuration import group**. The group obtains entries from **AutoConfigurationImportSelector**, which reads candidate names, removes duplicates, and applies exclusions and filters.
3. The **Auto-configuration import group** applies the combined exclusions and sorts the remaining candidates. It returns the ordered imports to the parser, which parses those configurations.
4. `ConfigurationClassBeanDefinitionReader` registers definitions that pass their applicable conditions with the **Bean factory**. The missing-bean check does not instantiate a formatter.
5. Later in refresh, the **Application context** asks the **Bean factory** to initialize non-lazy singletons. A singleton is one shared instance per singleton-scoped bean definition in this container.
6. **Bean factory** resolves the properties argument, creating and binding the record if it doesn't already exist.
7. **Bean factory** calls the factory method on **Reference config** with the bound properties.
8. **Reference config** returns the formatter. **Bean factory** completes initialization and makes the instance available for injection.

### Discovery and Registration

`@SpringBootApplication` includes `@EnableAutoConfiguration`, which imports `AutoConfigurationImportSelector`. It implements `DeferredImportSelector`: Spring processes it after parsing initial application configuration. `ConfigurationClassPostProcessor` uses `ConfigurationClassParser` to handle that work. Boot reads candidate names through `ImportCandidates`, removes duplicates, applies exclusions and filters, and sorts the selected auto-configurations.

`ConfigurationClassBeanDefinitionReader` then turns parsed configuration into definitions. The enable condition reads `example.reference.enabled` directly from the `Environment`. The missing-bean condition looks at bean definitions known so far, not at objects Spring might create later. That timing lets application definitions take precedence and explains why auto-configuration order matters when two libraries offer the same default.

### Creation and Use

`DefaultListableBeanFactory` stores definitions by bean name and resolves dependencies by type. Later in refresh, `AbstractApplicationContext.finishBeanFactoryInitialization` triggers initialization of non-lazy singletons. The creation path in `AbstractAutowireCapableBeanFactory` resolves the formatter method's arguments before invoking it. Boot's `Binder` binds the prefix when the properties record is created.

The formatter might be created when Spring reaches its definition or earlier because the runner needs it. Either way, the runner gets an initialized formatter. With the defaults shown here, startup work runs on the thread that called `SpringApplication.run`, normally `main`. Calls to `format` then use the same immutable prefix without repeating discovery, binding, or dependency resolution.

### See It Yourself

From checkout, run:

```bash
mvn spring-boot:run -Dspring-boot.run.arguments=--debug
```

Look for `ReferenceAutoConfiguration` and `ReferenceAutoConfiguration#referenceFormatter` in the condition report. With a correctly typed override, the class can still match while the factory method does not. A breakpoint in `ReferenceAutoConfiguration.referenceFormatter` shows the bound `ORD` during refresh; a breakpoint in `PrefixReferenceFormatter.format` hits later, when the runner uses it.

**Key points**
- Discovery selects configuration names; conditions decide which definitions get registered.
- Missing-bean checks see definitions processed so far, not future instances.
- Bean creation and binding happen after registration, not on every call to `format`.

## Test the Contract and Handle Failure

Test the registration rules in a small context, then run the packaged consumer. They catch different failures: a factory method can work perfectly in a test even if the JAR doesn't tell Boot how to discover it.

```mermaid
flowchart LR
    A["Starter checks"] --> B["Small context"]
    A --> C["Packaged consumer"]
    B --> D["Default and override"]
    B --> E["Disabled feature"]
    C --> F["Discovery and injection"]
```
1. **Starter checks** use **Small context** to exercise the rules without starting checkout.
2. **Starter checks** also use **Packaged consumer** to exercise the installed dependency as checkout sees it.
3. **Small context** checks **Default and override**, including the bound prefix and the application bean that makes the default back off.
4. **Small context** checks **Disabled feature** without a runner that would require the missing bean.
5. **Packaged consumer** checks **Discovery and injection** by starting checkout without explicitly importing the library configuration.

### Test the Rules and the JAR

Put this test in `reference-spring-boot-autoconfigure/src/test/java/com/example/reference/`. `ApplicationContextRunner` creates and closes a context for each run. `AutoConfigurations.of(...)` deliberately bypasses imports-file discovery.

```java
package com.example.reference;

import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import static org.assertj.core.api.Assertions.assertThat;

class ReferenceAutoConfigurationTest {

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withConfiguration(AutoConfigurations.of(ReferenceAutoConfiguration.class));

    @Test
    void suppliesDefaultPrefix() {
        assertFormat(runner, "REF-1234");
    }

    @Test
    void bindsApplicationPrefix() {
        assertFormat(runner.withPropertyValues("example.reference.prefix=ORD"), "ORD-1234");
    }

    @Test
    void keepsApplicationFormatter() {
        assertFormat(runner.withBean("legacyFormatter", ReferenceFormatter.class,
                () -> number -> "legacy/" + number), "legacy/1234");
    }

    @Test
    void skipsDisabledConfiguration() {
        runner.withPropertyValues("example.reference.enabled=false").run(context -> {
            assertThat(context).doesNotHaveBean(ReferenceFormatter.class);
            assertThat(context).doesNotHaveBean(ReferenceProperties.class);
        });
    }

    private void assertFormat(ApplicationContextRunner contextRunner, String expected) {
        contextRunner.run(context -> {
            assertThat(context).hasSingleBean(ReferenceFormatter.class);
            assertThat(context.getBean(ReferenceFormatter.class).format(1234))
                    .isEqualTo(expected);
        });
    }
}
```

After `mvn clean install`, run checkout again. If the context tests pass but checkout can't find a formatter, inspect the archive before changing the bean method:

```bash
jar --list --file reference-spring-boot-autoconfigure/target/reference-spring-boot-autoconfigure-1.0.0.jar
```

Look for `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`. If it's there, use the condition report to distinguish an exclusion or a failed condition from missing discovery.

### Guard Optional Types Before Spring Inspects Them

Suppose an add-on offers formatter metrics when Micrometer is present. The following is a **wrong** optional extension, not part of the base build. To compile these two examples, add BOM-managed `io.micrometer:micrometer-core` as an optional dependency of the integration module.

```java
package com.example.reference;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
public class UnsafeMetricsAutoConfiguration {

    @Bean
    @ConditionalOnClass(SimpleMeterRegistry.class) // Too late to guard the signature.
    SimpleMeterRegistry referenceMeterRegistry() {
        return new SimpleMeterRegistry();
    }
}
```

Spring can inspect factory method signatures before evaluating a method condition. If the return type is missing at runtime, that inspection can fail with `NoClassDefFoundError` rather than a clean back-off. Put the condition on a separate configuration class that owns every method signature involving the optional library:

```java
package com.example.reference;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
@ConditionalOnClass(SimpleMeterRegistry.class) // Check class metadata first.
public class ReferenceMetricsAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(MeterRegistry.class)
    SimpleMeterRegistry referenceMeterRegistry() {
        return new SimpleMeterRegistry();
    }
}
```

Boot can read a direct class-level `@ConditionalOnClass` from annotation metadata without loading the configuration class. If the library is absent, Spring skips the class before inspecting its methods. List only the guarded class if you try this extension. For a shared outer configuration, use a separate guarded nested configuration and keep optional types out of the outer class's signatures. Test both classpaths; `ApplicationContextRunner.withClassLoader(...)` with Boot's `FilteredClassLoader` can hide the optional package for the absent-library case.

### Separate Registration Order From Injection Choices

If two auto-configurations both offer a formatter guarded by `@ConditionalOnMissingBean`, the first eligible definition registered makes the second back off. Declare the relationship on the configuration, not on its bean method. For example, add this alternative default to the integration module and list it alongside `ReferenceAutoConfiguration` to see the ordering take effect:

```java
package com.example.reference;

import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;

@AutoConfiguration(before = ReferenceAutoConfiguration.class)
@ConditionalOnProperty(
        prefix = "example.reference",
        name = "enabled",
        havingValue = "true",
        matchIfMissing = true)
public class PartnerReferenceAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(ReferenceFormatter.class)
    ReferenceFormatter partnerFormatter() {
        return new PrefixReferenceFormatter("PARTNER");
    }
}
```

With both candidates enabled and no application formatter, `partnerFormatter` is registered first and the original default backs off. `before` and `after` on `@AutoConfiguration` express the same kind of ordering relationship as `@AutoConfigureBefore` and `@AutoConfigureAfter`. Boot uses that annotation metadata when sorting auto-configuration imports. Use `beforeName` or `afterName` if you need to name a configuration without taking a compile-time dependency on it. The order of lines in the imports file isn't the contract.

Spring's `@Order` is for ordering components where supported, such as elements in an injected list. It doesn't tell Boot which auto-configuration gets its missing-bean check first. Neither `@Order` nor auto-configuration ordering guarantees bean creation order. Creation follows dependency relationships: if one bean needs another, declare that dependency.

Application overrides have a different failure mode. This factory method hides its formatter behind `Object`:

```java
package com.example.checkout;

import com.example.reference.ReferenceFormatter;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class HiddenFormatterConfiguration {

    @Bean
    Object legacyFormatter() { // Wrong: hides the type during registration.
        return (ReferenceFormatter) number -> "legacy/" + number;
    }
}
```

The missing-bean check can miss it and register the default. Once both instances are visible as formatters, resolving an unqualified formatter can fail with `NoUniqueBeanDefinitionException`; whether the runner sees both depends on when the hidden bean is instantiated. Don't treat a run that happens to start as proof that the override worked.

Instead, declare the actual type. If checkout intentionally needs two implementations, `@Primary` selects the usual one for a single-valued injection with no more specific choice. A *qualifier* narrows the candidates at the injection point. Use one when the caller explicitly needs a particular format rather than the application's usual one. Replace the hidden example with this configuration:

```java
package com.example.checkout;

import com.example.reference.ReferenceFormatter;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;

@Configuration(proxyBeanMethods = false)
public class CheckoutFormatterConfiguration {

    @Bean
    @Primary // Usual formatter for unqualified injection.
    ReferenceFormatter checkoutFormatter() {
        return number -> "ORD-" + number;
    }

    @Bean
    ReferenceFormatter legacyFormatter() {
        return number -> "legacy/" + number;
    }

    @Bean
    LegacyTicketWriter legacyTicketWriter(
            @Qualifier("legacyFormatter") ReferenceFormatter formatter) {
        return new LegacyTicketWriter(formatter);
    }

    public record LegacyTicketWriter(ReferenceFormatter formatter) {
        public String referenceFor(long number) {
            return formatter.format(number);
        }
    }
}
```

Either typed bean is enough to make the starter back off. `@Primary` doesn't remove the other bean. Without it or another way to choose a candidate, the original runner's `formatter` argument is ambiguous and checkout fails during startup. If you need only the legacy format, declare just `legacyFormatter`; no preference is necessary.

### Make Opt-Out and Cost Explicit

Use `example.reference.enabled: false` to turn off this integration. The condition reads that key directly, so `ReferenceProperties` doesn't need an `enabled` field. The trade-off is that binding doesn't validate the switch. A present string such as `enabled: "yes"` doesn't match `true`: the configuration is skipped without a boolean binding error. A misspelled key such as `enabeld` leaves the real key absent, so `matchIfMissing = true` keeps the default on. Editor metadata helps catch both mistakes but doesn't enforce them.

To remove the configuration from Boot's candidate list entirely, use the following in checkout's `application.yml`, or replace its class annotation with `@SpringBootApplication(exclude = ReferenceAutoConfiguration.class)` and import that type.

```yaml
spring:
  autoconfigure:
    exclude:
      - com.example.reference.ReferenceAutoConfiguration
```

An exclusion targets one listed class, not the whole starter JAR or its dependencies. If you add the optional examples, exclude their configurations separately when needed. Neither an exclusion nor the enable flag removes application-defined beans. Without such a bean, checkout's required runner argument is unsatisfied and startup fails. An application that genuinely doesn't need references should also omit or condition its dependent feature.

The default formatter performs no I/O. Replacing it with a remote lookup changes the cost of every call: under load, requests can pile up waiting for the remote service. Doing the lookup in a bean constructor instead makes service availability a startup dependency. Keep those costs visible to consumers rather than introducing them in a library update that looks like a formatting change.

**Key points**
- Test registration in a small context and discovery from the installed JAR.
- Guard optional types at the configuration-class boundary, before method inspection.
- Use auto-configuration ordering for competing defaults and qualifiers or `@Primary` for injection choices.
- Document what opt-out removes and what still requires a formatter.

## What a Starter Is NOT

```mermaid
flowchart LR
    A["Starter"] -->|Does not replace| B["Application entry point"]
    A -->|Does not replace| C["Dependency BOM"]
    A -->|Does not replace| D["Component scan"]
```
1. **Starter** does not replace **Application entry point**: checkout still calls `SpringApplication.run`.
2. **Starter** does not replace **Dependency BOM**: a starter adds dependencies, while a BOM supplies versions for declared dependencies.
3. **Starter** does not replace **Component scan**: checkout still scans its own components, and Boot finds library configuration through the imports resource.

### Not an Application

Don't add a `main` method or `@SpringBootApplication` to the starter. Put runnable examples in a separate consumer so they test the same published dependency other teams will install.

### Not a BOM

Publishing a BOM can help consumers align several internal starters, but importing it doesn't install the formatter. The consumer still declares the starter it wants.

### Not a Broad Component Scan

List library configurations explicitly and declare their guarded beans. Scanning the library package can register helpers even when the intended configuration is disabled. Moving a Java class should not silently change which defaults the starter provides.

**Key points**
- Applications run; starters supply dependencies and integration.
- Dependency version management and feature installation are separate choices.
- Explicit imports keep library registration independent of the consumer's package layout.

## Putting It All Together

Start from the consumer's question: “What do I add, and what can I change?” Checkout adds one dependency and sets `prefix: ORD`. The starter supplies a default; a typed application bean replaces it; an opt-out removes the starter's contribution without pretending checkout no longer needs references.

```mermaid
flowchart LR
    A["Checkout dependency"] --> B["Boot discovers configuration"]
    B --> C["Resolve runner formatter"]
    C -->|Default or override| D["Runner prints reference"]
    C -->|Missing or ambiguous| E["Startup fails"]
```
1. **Checkout dependency** brings in the starter and the integration JAR.
2. **Boot discovers configuration** through the imports resource, then applies exclusions and conditions before registering defaults.
3. **Resolve runner formatter** uses the definitions that remain, including any application overrides.
4. With **Default or override**, Spring can resolve one candidate and **Runner prints reference** after refresh.
5. With **Missing or ambiguous**, Spring cannot create the runner, so **Startup fails** before the callback executes.

Before publishing, install both modules and run checkout with only the base files. Change the prefix and confirm the output changes. Add a typed override and confirm the default backs off. Then remove the override and disable the integration: the small context should start without a formatter, but checkout should fail because its runner requires one. That difference is the contract worth preserving.

**Key points**
- Make the common case one dependency and a small set of application-owned settings.
- Treat replacing the default, disabling it, and choosing among multiple beans as separate decisions.
- Verify the installed consumer as well as the library's registration rules.
