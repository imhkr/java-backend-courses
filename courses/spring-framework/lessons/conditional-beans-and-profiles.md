# Conditional Beans and Profiles

A developer starts checkout on a laptop, places a test order, and sends a real customer an email. The order was a test. The email sender was not.

The first fix is an `if` in `CheckoutService`: send real email only in production. Then a second caller sends receipts and forgets the check. The team has taught two callers a deployment rule that neither should own.

The team moves the decision to startup. A *bean* is an object managed by Spring. Checkout asks for one `ReceiptSender` bean. On a laptop, it gets a sender that logs the order number. In production, it gets a sender that hands the receipt to an email gateway, a service that accepts delivery requests. If neither sender is available, checkout must not start.

A *condition* is a rule Spring checks while processing configuration. A *profile* is a name you activate to select a set of configuration. Use a profile for the local or production setup and a *property*, a named setting, for the separate decision to allow real email.

**A conditional bean is a Spring-managed object whose definition is available for creation only if its applicable startup conditions, such as a profile expression or a property value, match.**

## Choose the Sender at Startup

A *bean definition* is Spring’s recipe for creating an object. *Registration* adds the recipe to the container; *instantiation* creates the object. For these sender factory methods, Spring checks each method’s conditions before registering its recipe. It does not create both senders and discard one.

Checkout requires one sender. The local sender is eligible only when `local` is active and `prod` is not. The gateway sender requires the reverse plus `checkout.email.enabled=true`. Spring lets several profiles be active at once; the exclusions are our rule, not Spring’s.

```mermaid
flowchart TD
    Settings["Effective profiles and email setting"] --> Match{"Which sender's requirements match?"}
    Match -->|"local without prod"| Log["Register log sender definition"]
    Match -->|"prod without local; enabled matches true, ignoring case"| Gateway["Register gateway sender definition"]
    Match -->|"neither sender matches"| Missing["No sender definition"]
    Log --> Create["Create selected sender"]
    Gateway --> Create
    Create -->|"succeeds"| Checkout["Inject sender into checkout"]
    Create -->|"fails"| Fail["Startup fails"]
    Missing --> Fail
```
1. The branches show which inputs match, not the order in which Spring calls the conditions.
2. With `local` but not `prod`, Spring registers the log sender definition. Unrelated profiles do not change this decision.
3. Spring registers the gateway sender definition only when `prod` matches, `local` does not, and the effective email setting matches `true` ignoring case. If neither sender’s requirements match, no sender definition is registered.
4. Checkout gets the selected sender only if Spring creates it successfully. Startup fails if the required sender is absent or cannot be created.

### Where the Settings Come From

The Spring *environment* is the view of active profiles and properties that conditions read. A *property source* is one place to look up values. In a normal Boot launch, among the three sources used here, command-line arguments override OS environment variables, which override `application.yml`. Other sources exist; this is not the full precedence list. For example, `--checkout.email.enabled=false` wins over `CHECKOUT_EMAIL_ENABLED=true`.

An `application.yml` file can have multiple documents separated by `---`. Boot loads the second document below only when `prod` matches `spring.config.activate.on-profile`. That key selects a document; it does not activate `prod`. A *profile group* gives several profiles a common launch name: activating `production` here also activates `prod` and `metrics`. The example does not define any metrics beans.

```yaml
spring:
  profiles:
    group:
      production:
        - prod
        - metrics
checkout:
  email:
    enabled: false
---
spring:
  config:
    activate:
      on-profile: prod
checkout:
  email:
    endpoint: https://gateway.example.test/receipts
```

Save this as `src/main/resources/application.yml`. The `.test` endpoint is a placeholder for checking wiring without sending. Replace it in a real deployment. Keep `spring.profiles.active` and group declarations in non-profile-specific configuration, not in the activated document. If no active profiles are supplied, Spring normally matches against the `default` profile; in this example that selects neither sender.

**Key points**
- A condition decides whether a definition exists, not how an existing bean behaves.
- Profiles select sets of configuration; properties express individual settings.
- Reason from the effective environment, not from the contents of one file.

## Build the Checkout Configuration

Put this `pom.xml` at the project root. The parent manages dependency and plugin versions, the starter supplies the core Boot application dependencies, and the test starter supplies Spring’s test support, JUnit, and AssertJ assertions. The Boot Maven plugin provides `spring-boot:run`.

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
    <artifactId>checkout-conditions</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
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
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
```

Use `mvn -v` to check that Maven 3.9+ is running on Java 25. This project targets Boot `4.2.0`; the profile, condition, and test patterns also exist on Boot 3.x. In a 3.x project, keep the Boot-managed dependencies and use a JDK supported by your exact release rather than copying this parent or assuming every 3.x release supports Java 25.

Save each public application type in its own file under `src/main/java/com/example/checkout`. The sender interface defines what checkout can request, not how a receipt travels.

```java
package com.example.checkout;

public interface ReceiptSender {

    void send(String orderNumber, String recipient);
}
```

`@Service` marks `CheckoutService` for *component scanning*, Spring’s search for classes to register as beans. Spring uses the single constructor without `@Autowired`. The constructor states what checkout needs; it does not say where checkout is running.

```java
package com.example.checkout;

import org.springframework.stereotype.Service;

@Service
public class CheckoutService {

    private final ReceiptSender sender;

    public CheckoutService(ReceiptSender sender) {
        this.sender = sender;
    }

    public void confirm(String orderNumber, String recipient) {
        sender.send(orderNumber, recipient);
    }
}
```

A `@Configuration` class contributes definitions. Each `@Bean` method is a factory: if Spring registers its definition, it can call the method to create the object. `proxyBeanMethods = false` fits here because no factory method calls another. `@Profile` is a Spring Framework annotation; it can gate a whole configuration class or individual factory methods. In a profile expression, `&` means “and” and `!` means “not.”

Boot’s `@ConditionalOnProperty` adds a second check to the gateway method. `havingValue = "true"` matters: without it, a present value other than `false` can match, including a typo like `ture`. `matchIfMissing = false` is the default, spelled out here to show that silence is not consent.

```java
package com.example.checkout;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;

@Configuration(proxyBeanMethods = false)
public class ReceiptConfiguration {

    private static final Logger log =
            LoggerFactory.getLogger(ReceiptConfiguration.class);

    @Bean
    @Profile("local & !prod") // Both profiles active is an error.
    ReceiptSender logReceiptSender() {
        return (orderNumber, recipient) ->
                log.info("Would send receipt for order {}", orderNumber);
    }

    @Bean
    @Profile("prod & !local")
    @ConditionalOnProperty(prefix = "checkout.email", name = "enabled",
            havingValue = "true", matchIfMissing = false)
    ReceiptSender gatewayReceiptSender(
            @Value("${checkout.email.endpoint}") URI endpoint) {
        if (!"https".equalsIgnoreCase(endpoint.getScheme())
                || endpoint.getHost() == null) {
            throw new IllegalArgumentException(
                    "checkout.email.endpoint must be an absolute HTTPS URI");
        }

        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(2)).build();

        return (orderNumber, recipient) -> {
            String form = "orderNumber=" + encode(orderNumber)
                    + "&recipient=" + encode(recipient);
            HttpRequest request = HttpRequest.newBuilder(endpoint)
                    .timeout(Duration.ofSeconds(3))
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString(form))
                    .build();
            try {
                int status = client.send(request,
                        HttpResponse.BodyHandlers.discarding()).statusCode();
                if (status < 200 || status >= 300) {
                    throw new IllegalStateException("Gateway returned HTTP " + status);
                }
            } catch (InterruptedException exception) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Receipt interrupted", exception);
            } catch (IOException exception) {
                throw new IllegalStateException("Receipt request failed", exception);
            }
        };
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }
}
```

The gateway accepts an HTTPS `POST` with two form fields; a `2xx` response means acceptance, not delivery to an inbox. The example reuses one client and omits provider authentication. Creating the client does not send a request.

An `ApplicationRunner` is a Boot callback invoked after the context has been initialized, a step called *refresh*. This command-line app sends only when you pass `--demo-receipt`. It closes the context when the run finishes.

```java
package com.example.checkout;

import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class CheckoutApplication {

    public static void main(String[] args) {
        SpringApplication.run(CheckoutApplication.class, args).close();
    }

    @Bean
    ApplicationRunner receiptDemo(CheckoutService checkoutService) {
        return arguments -> {
            if (arguments.containsOption("demo-receipt")) {
                checkoutService.confirm("ORD-1042", "buyer@example.test");
            }
        };
    }
}
```

```bash
mvn spring-boot:run \
  -Dspring-boot.run.arguments="--spring.profiles.active=local --demo-receipt"
```

```mermaid
flowchart LR
    Args["Local launch"] --> Sender["Log sender"]
    Sender --> Checkout["CheckoutService"]
    Checkout --> Runner["Demo runner"]
    Runner -->|"demo requested"| Log["Order number in log"]
```
1. Local launch activates `local`, so Spring registers and creates Log sender.
2. Spring injects Log sender into CheckoutService; checkout does not look up the profile.
3. Spring supplies CheckoutService to Demo runner.
4. With `--demo-receipt`, Demo runner calls checkout and the result is Order number in log: `Would send receipt for order ORD-1042`. Without the switch, there is no confirmation call.

**Key points**
- A single required constructor exposes missing wiring without deployment logic in the caller.
- Check for the intended property value, not just the presence of the property.
- A successful production wiring check need not contact the gateway.

## Under the Hood

Follow two mechanisms: Spring registers definitions, then resolves and creates beans from those definitions. The following trace uses Spring Framework 7.1 and Boot 4.2.0. Internal class names help when debugging this version; the distinction between registration and creation is the part to carry to another release.

```mermaid
sequenceDiagram
    participant Boot as Boot
    participant Ctx as Context
    participant Config as Config processing
    participant Rules as Conditions
    participant Factory as Bean factory
    Boot->>Boot: Prepare environment
    Boot->>Ctx: Register app and refresh
    Ctx->>Config: Process configuration
    Config->>Rules: Check configuration class
    Rules-->>Config: Continue parsing
    loop For each sender factory method
        Config->>Rules: Check this method for registration
        alt Conditions match for the log sender
            Rules-->>Config: Do not skip
            Config->>Factory: Register log sender definition
        else Conditions do not match for the gateway sender
            Rules-->>Config: Skip
        end
    end
    Ctx->>Factory: Create eager singletons
    Factory->>Factory: Resolve sender and build checkout
    Ctx-->>Boot: Refresh complete
```
1. Boot prepares the environment, including the launch arguments and application documents, before asking Context to register the application class and refresh.
2. Context starts Config processing. Conditions checks whether configuration classes should be processed. Continue parsing means the configuration has not been excluded at that point.
3. After discovering the sender methods, Config processing considers each method separately. It checks the applicable conditions before registering that method’s definition.
4. In this local launch, Config processing registers the log sender definition without invoking the factory method. It skips the gateway sender definition.
5. Context asks Bean factory to create eager singletons. A *singleton* here is one shared object per bean definition in the container; *eager* means it is normally created during refresh.
6. Bean factory resolves the checkout constructor against the registered definitions and builds checkout with the sender. Context returns to Boot after refresh; Boot can then invoke the runner.

### Registration: What a Condition Can See

`ConfigurationClassPostProcessor` drives configuration processing. `ConfigurationClassParser` inspects classes, including imports and `@Bean` methods. Component scanning happens during this processing, but `ClassPathBeanDefinitionScanner` registers the components it finds itself. `ConfigurationClassBeanDefinitionReader` registers imported configuration classes that need a definition and registers eligible factory-method definitions. In this app, the scanner has already registered `ReceiptConfiguration` itself.

`ConditionEvaluator` checks `@Conditional` rules using annotation *metadata*, a description of the class or method that does not require calling the method. `@Profile` is itself built on `@Conditional`; its `ProfileCondition` asks the environment whether the expression matches. Boot’s `@ConditionalOnProperty` uses `OnPropertyCondition` to compare the effective property value.

The public extension point is `Condition.matches(ConditionContext, AnnotatedTypeMetadata)`. `ConditionContext` gives you inputs such as the environment and definition registry. `AnnotatedTypeMetadata` describes the annotated item. This alternative implements the production opt-in directly. To try it, replace `@ConditionalOnProperty` on `gatewayReceiptSender` with `@Conditional(ReceiptEmailOptIn.class)` and import `org.springframework.context.annotation.Conditional`. Leave `@Profile` in place. Prefer the built-in property annotation for this simple rule.

```java
package com.example.checkout;

import org.springframework.context.annotation.Condition;
import org.springframework.context.annotation.ConditionContext;
import org.springframework.core.type.AnnotatedTypeMetadata;

public class ReceiptEmailOptIn implements Condition {

    @Override
    public boolean matches(ConditionContext context, AnnotatedTypeMetadata metadata) {
        return "true".equalsIgnoreCase(
                context.getEnvironment().getProperty("checkout.email.enabled"));
    }
}
```

During *configuration parsing*, a condition on a configuration class can stop Spring from processing that class, including its imports and factory methods. During *bean registration*, a condition can stop a definition from entering the registry. A `@Bean` method is checked at registration. Its plain conditions and conditions that request `REGISTER_BEAN` can veto the definition; a condition that requests only `PARSE_CONFIGURATION` does not run on that method. A plain class-level `Condition` can be evaluated at more than one stage, so do not assume it runs just once. To request a particular phase, implement `ConfigurationCondition` and return `PARSE_CONFIGURATION` or `REGISTER_BEAN` from `getConfigurationPhase()`. Use registration for rules that need to inspect definitions registered so far. Keep conditions cheap and free of side effects; do not look up bean instances or call remote services from `matches`.

### Creation: Why a Match Is Not Enough

`AbstractApplicationContext.finishBeanFactoryInitialization()` brings the factory to eager singleton creation. `DefaultListableBeanFactory` resolves constructor dependencies against the definitions. The named definition registry is separate from the cache of created singletons. The factory may create the sender earlier in this step or when it needs it to construct checkout.

A skipped method never has its arguments resolved. That is why local startup does not need a gateway endpoint. When the gateway definition matches, `@Value` asks Spring to resolve and convert the endpoint as it prepares to call the factory method. A missing or invalid endpoint can therefore fail *creation* even though selection was correct. For this app, these checks and normal eager creation happen on the startup thread. Later callers use the injected object without evaluating the conditions again.

### See It Yourself

```bash
mvn spring-boot:run \
  -Dspring-boot.run.arguments="--spring.profiles.active=prod --checkout.email.enabled=false --debug"
```

Boot’s condition evaluation report shows why the property condition on `ReceiptConfiguration#gatewayReceiptSender` did not match. Do not expect it to list every Framework profile decision. To see both, break in `ConditionEvaluator.shouldSkip()` and inspect the sender methods’ metadata. Then break in the `CheckoutService` constructor: a local launch reaches it with a sender; the command above fails dependency resolution before entering it.

**Key points**
- A class can be excluded during parsing; a factory method is gated at registration.
- Conditions inspect configuration or definitions, not live bean instances.
- A missing candidate and a failed factory method are different startup failures.

## Fail Safely in Production

The wrong shortcut is to give the two factory methods independent profile names and assume they cannot overlap. This comparison class is not scanned by the application. If you register it *instead of* `ReceiptConfiguration`, both definitions match with `local,prod`, leaving checkout with two candidates and no unique choice.

```java
package com.example.checkout;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Profile;

public class OverlappingReceiptConfiguration {

    @Bean
    @Profile("local") // Wrong: still matches with prod active.
    ReceiptSender developerReceiptSender() {
        return (orderNumber, recipient) -> { };
    }

    @Bean
    @Profile("prod")
    ReceiptSender deploymentReceiptSender() {
        return (orderNumber, recipient) -> {
            throw new UnsupportedOperationException("Comparison only");
        };
    }
}
```

The fix is `local & !prod` and `prod & !local`, not `@Primary`. Preferring one bean would hide conflicting deployment inputs. Using `!prod` for the log sender is also unsafe: a typo like `prd` would accidentally select log-only delivery.

### Defaults That Back Off

*Auto-configuration* is Boot configuration that supplies infrastructure or defaults when its conditions match. A shared starter might offer an optional receipt sender. Boot’s `@ConditionalOnMissingBean` lets that default *back off*: if an eligible `ReceiptSender` is already visible to the condition, Boot skips the default definition. The type check ignores beans that are not autowire candidates or not default candidates. The following is an optional starter example, not a fallback to add to this strict checkout app. To package it independently, move the `com.example.checkout.ReceiptSender` interface into a plain API library and have both the application and the starter’s auto-configuration depend on that library.

```java
package com.example.receiptdefaults;

import com.example.checkout.ReceiptSender;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
public class ReceiptDefaultsAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(ReceiptSender.class) // See definitions registered so far.
    ReceiptSender defaultReceiptSender() {
        return (orderNumber, recipient) ->
                LoggerFactory.getLogger(ReceiptDefaultsAutoConfiguration.class)
                        .info("Receipt recorded for order {}", orderNumber);
    }
}
```

A starter lists that class in its own `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`:

```text
com.example.receiptdefaults.ReceiptDefaultsAutoConfiguration
```

```mermaid
flowchart TD
    User["Application definitions processed so far"] --> Check{"Eligible ReceiptSender visible to the condition?"}
    Check -->|"yes"| BackOff["Skip starter default"]
    Check -->|"no"| Default["Register starter default"]
```
1. Boot processes ordinary user configuration before deferred auto-configuration. The check uses the candidates visible when the fallback is considered.
2. If an eligible `ReceiptSender` is visible, Skip starter default leaves the existing sender in place.
3. Otherwise, Register starter default adds the fallback. The condition does not revisit that decision if another sender arrives later.

Order matters because the check sees definitions processed **so far**, not a forecast of the finished registry. If you scatter missing-bean checks across ordinary configuration classes, an early fallback can register before the intended replacement. Use this condition on auto-configuration. If one auto-configuration must see another’s beans, order it after the provider with `@AutoConfiguration(after = ...)`. This orders definition processing, not object creation. Declare a factory method’s return type precisely enough for Spring to recognize the service it supplies.

### Keep Startup Validation Eager

*Lazy initialization* postpones bean creation until the bean is requested. With Boot’s `spring.main.lazy-initialization=true`, do not assume a required constructor is exercised during refresh. For this app, put `@Lazy(false)` on `CheckoutService` to keep it eager. Its required dependency forces Spring to resolve and create the sender, including endpoint validation if the gateway is selected.

To validate the sender during refresh without constructing checkout, use an eager startup validator. In this demo app, also remove the demo runner or change `receiptDemo` to take an `ObjectProvider<CheckoutService>` and call `getObject()` only inside the demo branch. Otherwise Boot resolves checkout when it obtains the runner after refresh, even without `--demo-receipt`. The validator below requires Spring to resolve and construct the sender; it does not call `send`.

```java
package com.example.checkout;

import org.springframework.context.annotation.Lazy;
import org.springframework.stereotype.Component;

@Component
@Lazy(false) // Validate sender wiring even when other beans are lazy.
public class ReceiptStartupValidation {

    public ReceiptStartupValidation(ReceiptSender requiredSender) {
    }
}
```

Validate the supported profile combinations, required sender resolution, and local configuration such as the endpoint format. Do not test delivery by sending email during startup. Under load, each synchronous gateway call ties up a caller until the operation completes or fails. Timeouts limit waiting, not the number of callers. A timeout also does not tell you whether the gateway accepted the request; a retry may duplicate it. If orders must continue during gateway outages, store pending delivery with the order and let a separate worker send it.

**Key points**
- Reject conflicting inputs; do not turn an unknown deployment into local mode.
- Boot defaults can back off only for eligible beans visible at the time of the check.
- Keep required wiring eager, and verify remote delivery separately.

## What Conditional Beans Are NOT

```mermaid
flowchart TD
    Need["Decision you need"] -->|"startup composition"| Definition["Conditional definition"]
    Need -->|"live behavior"| Flag["Runtime flag"]
    Need -->|"which existing bean"| Qualifier["Qualifier"]
    Need -->|"dependency working now"| Health["Health check"]
```
1. Start at Decision you need. For startup composition, use Conditional definition to decide whether a bean recipe belongs in the container.
2. For live behavior, use Runtime flag to choose what running code does.
3. For which existing bean to inject, use Qualifier to narrow the candidates.
4. To find out whether a dependency is working now, use Health check rather than trying to alter wiring.

### Not a Runtime Feature Flag

A runtime flag is a value running code consults as it handles work. Changing `application.yml` on disk does not swap the `ReceiptSender` already held by checkout. Start a new process to apply new conditional wiring. If an operator must pause delivery immediately, define what the running worker does with pending receipts while paused.

### Not a Qualifier

A qualifier narrows the set of registered beans at a particular injection point. It does not remove another definition or stop an eager singleton from being created. Use qualifiers if two senders should coexist and callers need different ones. Use a condition if a laptop must not create gateway infrastructure at all.

### Not a Health Check

A health check assesses whether a dependency can do its job now. Opt-in says the operator wants email; a well-formed HTTPS URL says the input has the expected shape. Neither proves the gateway is reachable or that credentials work. Keep remote checks outside conditions so a network outage cannot change what Spring registers.

**Key points**
- Conditions select startup wiring; runtime flags select live behavior.
- Qualifiers pick among existing candidates.
- Eligibility, successful construction, and operational health are separate facts.

## Putting It All Together

Automate the startup cases. `ApplicationContextRunner` is a Boot test utility that creates and closes a fresh, small context for each `run`. Supply only the configuration you want to test. It does not launch the application through `SpringApplication` or load your `application.yml` by default, so set profiles and endpoint values explicitly. Use it to assert the selected bean by name and type, or inspect the startup failure rather than counting a failed context as a pass.

```mermaid
flowchart LR
    Matrix["Startup inputs"] --> Small["Context runner"]
    Small -->|"valid"| Bean["Assert selected sender"]
    Small -->|"invalid"| Failure["Assert failure cause"]
    Matrix --> Full["Full Boot test"]
    Full --> Config["Assert file and profile wiring"]
```
1. Startup inputs captures valid and invalid deployments. Context runner tries each set in a fresh context.
2. On a valid run, Assert selected sender checks uniqueness and the intended bean name.
3. On an invalid run, Assert failure cause distinguishes no sender from a sender that cannot be created.
4. Full Boot test uses actual configuration loading. Assert file and profile wiring checks that the group and activated YAML document work with the override.

Put the tests under `src/test/java/com/example/checkout`. The two missing-sender cases test different inputs with the same immediate cause. The invalid-URL case reaches the gateway factory and fails for a different reason.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.NoSuchBeanDefinitionException;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import static org.assertj.core.api.Assertions.assertThat;

class ReceiptWiringTest {

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withUserConfiguration(ReceiptConfiguration.class, CheckoutService.class);

    @Test
    void localSelectsLogSender() {
        runner.withInitializer(context ->
                context.getEnvironment().setActiveProfiles("local"))
                .run(context -> assertThat(context.getBeansOfType(ReceiptSender.class))
                        .containsOnlyKeys("logReceiptSender"));
    }

    @Test
    void optedInProdSelectsGatewayWithoutSending() {
        runner.withInitializer(context ->
                context.getEnvironment().setActiveProfiles("prod"))
                .withPropertyValues("checkout.email.enabled=true",
                        "checkout.email.endpoint=https://gateway.example.test/receipts")
                .run(context -> assertThat(context.getBeansOfType(ReceiptSender.class))
                        .containsOnlyKeys("gatewayReceiptSender"));
    }

    @Test
    void conflictingProfilesAndDisabledProdHaveNoSender() {
        runner.withInitializer(context ->
                context.getEnvironment().setActiveProfiles("local", "prod"))
                .withPropertyValues("checkout.email.enabled=true",
                        "checkout.email.endpoint=https://gateway.example.test/receipts")
                .run(context -> assertThat(context.getStartupFailure())
                        .hasRootCauseExactlyInstanceOf(NoSuchBeanDefinitionException.class));
        assertNoSender("prod");
    }

    @Test
    void selectedGatewayRejectsInvalidEndpoint() {
        runner.withInitializer(context ->
                context.getEnvironment().setActiveProfiles("prod"))
                .withPropertyValues("checkout.email.enabled=true",
                        "checkout.email.endpoint=http://gateway.example.test/receipts")
                .run(context -> assertThat(context.getStartupFailure())
                        .hasRootCauseInstanceOf(IllegalArgumentException.class)
                        .hasStackTraceContaining("must be an absolute HTTPS URI"));
    }

    private void assertNoSender(String... profiles) {
        runner.withInitializer(context ->
                context.getEnvironment().setActiveProfiles(profiles))
                .withPropertyValues("checkout.email.enabled=false")
                .run(context -> assertThat(context.getStartupFailure())
                        .hasRootCauseExactlyInstanceOf(NoSuchBeanDefinitionException.class));
    }
}
```

Use `@SpringBootTest` when the question is whether Boot assembles the actual application. `@ActiveProfiles` declares the profiles for a test context. `@SpringBootTest(properties = …)` supplies test property overrides. Here the override enables email but deliberately does not provide the endpoint: the test relies on the `production` group activating `prod` and the `prod` document providing the URL. It passes no demo option.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.ApplicationContext;
import org.springframework.test.context.ActiveProfiles;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(classes = CheckoutApplication.class,
        properties = "checkout.email.enabled=true")
@ActiveProfiles("production")
class ProductionProfileTest {

    private final ApplicationContext context;

    @Autowired
    ProductionProfileTest(ApplicationContext context) {
        this.context = context;
    }

    @Test
    void productionGroupLoadsGatewayConfiguration() {
        assertThat(context.getBeansOfType(ReceiptSender.class))
                .containsOnlyKeys("gatewayReceiptSender");
        assertThat(context.getEnvironment().getRequiredProperty("checkout.email.endpoint"))
                .isEqualTo("https://gateway.example.test/receipts");
    }
}
```

Run `mvn test`. Spring’s *TestContext cache* can reuse a loaded test context in the same JVM when its configuration key matches. Active profiles and declared test property overrides contribute to that key. A different profile or override can mean another full startup, which is why the small runner is a better place for most matrix rows. Use the full test for loading and precedence questions that the isolated runner does not answer. To test a starter’s back-off, add two runner cases using `AutoConfigurations.of(ReceiptDefaultsAutoConfiguration.class)` with `withConfiguration(...)`: one without a user sender and one with an explicit user bean. Assert that the default is present only in the first.

**Key points**
- Assert both which bean wins and why invalid configurations fail.
- Use a small context runner for the wiring matrix and a full Boot test for actual configuration loading.
- Distinct test profiles and overrides can prevent context reuse; vary them where they prove something.
