# Profiles for Each Environment

On Monday, you run a billing service on your laptop. When you preview an invoice for `billing@example.com`, the service logs the recipient instead of sending mail. Your automated tests need something different: they need to record the recipient in memory so they can assert who would have received the invoice.

On Tuesday, the same service goes to staging, the environment where your team rehearses a release. Its mail destination should be a sandbox, a service that captures messages without delivering them to customers. Production needs a different destination: the live mail gateway, a service that accepts messages for delivery.

One solution is to edit `application.yml` before every build. That gives you four JARs and an awkward question at release time: did you test the exact JAR you are about to deploy? It also makes a stale setting in the build workspace enough to ship a staging destination to production.

Instead, build one JAR. Give it settings for `dev`, `test`, `staging`, and `prod`, and let the process that starts it choose the environment. Use ordinary settings for differences such as a URL; choose different Java components only when the behavior itself must change.

**A Spring profile is a named startup choice that can select configuration values and determine which bean definitions, the recipes Spring uses to create managed objects, are registered.**

## One JAR, Four Environments

Start by separating values from behavior. An invoice sender that calls `https://mail-sandbox.example.net` in staging and `https://mail.example.net` in production can use the same Java class in both places. That difference belongs in configuration. A development sender that never makes a network call behaves differently. That can justify a separate bean, an object that Spring creates and manages.

```mermaid
flowchart LR
    Jar["Billing JAR"] --> Dev["dev: log the preview"]
    Jar --> Test["test: record the preview"]
    Jar --> Stage["staging: use sandbox gateway"]
    Jar --> Prod["prod: use live gateway"]
```
1. `Billing JAR` contains the same classes and packaged configuration in every environment. Build it once.
2. `dev: log the preview` chooses a local sender so developers can work without a mail service.
3. `test: record the preview` chooses an in-memory sender so a test can assert on an observable result.
4. `staging: use sandbox gateway` chooses the HTTP sender and points it at a destination that does not deliver customer mail.
5. `prod: use live gateway` chooses the same HTTP sender class and points it at the live destination. The deployment, not the build, makes that choice.

Use `spring-boot-starter-restclient` for the HTTP client in this non-web example and `spring-boot-starter-test` in test scope. Put the following five files in `src/main/resources`. The base `application.yml` holds values shared across environments. An `application-{profile}.yml` file holds differences for the named profile.

`application.yml`:

```yaml
spring:
  application:
    name: billing

billing:
  mail:
    sender-address: billing@example.com
```

`application-dev.yml`:

```yaml
billing:
  mail:
    sender-address: billing-dev@example.com
```

`application-test.yml`:

```yaml
billing:
  mail:
    sender-address: billing-test@example.com
```

`application-staging.yml`:

```yaml
billing:
  mail:
    gateway-url: https://mail-sandbox.example.net
```

`application-prod.yml`:

```yaml
billing:
  mail:
    gateway-url: https://mail.example.net
```

These are example addresses and hosts. Before using the staging or production sender, supply a gateway that implements the request contract shown in the code. The gateway URLs are not credentials. If a gateway requires authentication, supply its credentials separately through the deployment environment rather than putting them in these files.

When `staging` is active, the application gets the shared `sender-address` and the staging `gateway-url`. A profile-specific file does not replace the base file wholesale. At the same configuration location, an overlapping key in the profile-specific file takes precedence over the base key. Nonoverlapping keys still come from the base file.

A **property source** is a named collection of configuration values, such as a YAML document, environment variables, or command-line arguments. Profile-specific files participate in the normal order of those sources. For example, `BILLING_MAIL_GATEWAY_URL` in the process environment can override the URL packaged in `application-staging.yml`. Selecting a profile does not make its packaged values immune to overrides.

### Activate outside the JAR

For a one-off local run, pass an application argument. To give a process a setting through its environment, set `SPRING_PROFILES_ACTIVE`. To pass the value as a Java system property, put `-D` before `-jar`. These are alternatives, not three commands to run for one launch:

```bash
java -jar target/billing.jar --spring.profiles.active=dev

SPRING_PROFILES_ACTIVE=staging java -jar target/billing.jar

java -Dspring.profiles.active=prod -jar target/billing.jar
```

The examples assume your build produces `target/billing.jar`. The first command is convenient on a laptop. The second illustrates the form a deployment can supply without changing the JAR or the Java command. The third sets a property on the Java process itself. If conflicting values are set in the same launch, command-line application arguments take precedence over Java system properties, which take precedence over OS environment variables. The winning `spring.profiles.active` value replaces the lower-priority value; the lists are not automatically merged.

A Spring integration test can declare `@ActiveProfiles("test")`. That annotation tells the Spring TestContext Framework which profile to activate for the test's application context, the container that owns its Spring beans. A plain JUnit test that constructs an object with `new` does not need an active profile.

**Key points**
- Put shared values in `application.yml` and environment differences in `application-{profile}.yml`.
- Use configuration for different values and alternate beans for genuinely different behavior.
- Select the environment at launch so you can promote the same JAR.

## Select Behavior Only When It Changes

All four environments need an operation called `sendPreview`. The application can depend on that operation without knowing how the message gets handled. An interface expresses the contract. Three implementations satisfy it: one writes a log entry, one records an address, and one makes an HTTP request.

```mermaid
flowchart LR
    Service["InvoicePreviewService"] --> Contract["InvoiceMailer"]
    Dev["dev"] --> Log["Logging mailer"]
    Test["test"] --> Record["Recording mailer"]
    Shared["staging or prod"] --> Http["HTTP mailer"]
    Contract --> Log
    Contract --> Record
    Contract --> Http
```
1. `InvoicePreviewService` asks for an `InvoiceMailer` in its constructor. It does not read the active profile or route the call itself.
2. `dev` permits registration of the `Logging mailer`; the `InvoiceMailer` dependency resolves to that implementation on a development launch.
3. `test` permits registration of the `Recording mailer`; the same dependency resolves to the recorder in a test context.
4. `staging or prod` permits registration of the `HTTP mailer`; the same dependency resolves to the HTTP implementation in either deployed environment.
5. The three arrows leaving `InvoiceMailer` show alternatives across separate starts, not three calls for one preview. The chosen bean is already in place when the service runs.

Start with the application and the contract. `CommandLineRunner` is a Boot callback invoked after the application context has been refreshed. Here it gives you an explicit way to exercise the service without writing an HTTP controller or sending anything just because the process started.

```java
package com.example.billing;

import java.util.Arrays;

import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class BillingApplication {

    public static void main(String[] args) {
        SpringApplication.run(BillingApplication.class, args);
    }

    @Bean
    CommandLineRunner previewCommand(InvoicePreviewService service) {
        return args -> {
            if (Arrays.asList(args).contains("--preview")) {
                service.previewFor("billing@example.com");
            }
        };
    }
}
```

```java
package com.example.billing;

public interface InvoiceMailer {

    void sendPreview(String recipient);
}
```

```java
package com.example.billing;

import org.springframework.stereotype.Service;

@Service
public class InvoicePreviewService {

    private final InvoiceMailer mailer;

    public InvoicePreviewService(InvoiceMailer mailer) {
        this.mailer = mailer;
    }

    public void previewFor(String recipient) {
        mailer.sendPreview(recipient);
    }
}
```

Keep the bean recipes together so you can see which profiles admit which implementation. `@Profile` is a condition on registration. An array such as `{"staging", "prod"}` means **either** name may match; it does not require both. `@Value` asks Spring to resolve a property for a factory method parameter. The example uses it for two strings rather than introducing a configuration binding class.

```java
package com.example.billing;

import java.net.URI;
import java.util.Map;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.web.client.RestClient;

@Configuration(proxyBeanMethods = false)
public class MailConfiguration {

    private static final Logger LOGGER =
            LoggerFactory.getLogger(MailConfiguration.class);

    @Bean
    @Profile("dev")
    InvoiceMailer loggingMailer(
            @Value("${billing.mail.sender-address}") String senderAddress) {
        return recipient -> LOGGER.info(
                "Preview only: from {} to {}", senderAddress, recipient);
    }

    @Bean
    @Profile("test")
    RecordingInvoiceMailer recordingMailer() {
        return new RecordingInvoiceMailer();
    }

    @Bean
    @Profile({"staging", "prod"})
    InvoiceMailer gatewayMailer(
            RestClient.Builder builder,
            @Value("${billing.mail.gateway-url}") URI gatewayUrl,
            @Value("${billing.mail.sender-address}") String senderAddress) {
        RestClient client = builder.baseUrl(gatewayUrl.toString()).build();

        return recipient -> client.post()
                .uri("/previews")
                .body(Map.of("from", senderAddress, "to", recipient))
                .retrieve()
                .toBodilessEntity();
    }
}
```

```java
package com.example.billing;

import java.util.List;
import java.util.Queue;
import java.util.concurrent.ConcurrentLinkedQueue;

public class RecordingInvoiceMailer implements InvoiceMailer {

    private final Queue<String> recipients = new ConcurrentLinkedQueue<>();

    @Override
    public void sendPreview(String recipient) {
        recipients.add(recipient);
    }

    public List<String> recipients() {
        return List.copyOf(recipients);
    }
}
```

On the development path, the following command logs the text `Preview only: from billing-dev@example.com to billing@example.com`, with the usual logging prefix. It makes no HTTP call. Do not add `--preview` to a production startup command: each process started with that flag would make a request once.

```bash
java -jar target/billing.jar --spring.profiles.active=dev --preview
```

The test uses a real Spring context because it is checking both the wiring and the effect of a call. A `RecordingInvoiceMailer` parameter in the test constructor is also a useful signal: the context cannot satisfy that dependency if the test bean was not registered.

```java
package com.example.billing;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest
@ActiveProfiles("test")
class InvoicePreviewServiceTest {

    private final InvoicePreviewService service;
    private final RecordingInvoiceMailer mailer;

    @Autowired
    InvoicePreviewServiceTest(
            InvoicePreviewService service, RecordingInvoiceMailer mailer) {
        this.service = service;
        this.mailer = mailer;
    }

    @Test
    void recordsThePreviewRecipientWithoutCallingAGateway() {
        service.previewFor("billing@example.com");

        assertThat(mailer.recipients()).containsExactly("billing@example.com");
    }
}
```

The recorder retains its entries for the life of the bean. If you add tests that share the same cached application context, do not assume each test sees an empty recorder. For a unit test of service behavior alone, construct a fresh recorder and pass it to the service. Keep the Spring test when you need proof of profile selection.

**Key points**
- `@Profile` decides whether a bean recipe is registered, not how each invocation is routed.
- Staging and production share one HTTP implementation; only the destination changes.
- `@ActiveProfiles("test")` selects the test profile when Spring builds the test context.

## Under the Hood

Follow the staging command. It contains no `--preview`, so the interesting work is startup, not an outbound HTTP call. Two decisions happen before the service can handle a request: Boot loads configuration for the selected profiles, and Spring evaluates the bean registration conditions against the resulting environment.

```mermaid
sequenceDiagram
    participant Main as Main
    participant Boot as Boot
    participant Config as Config
    participant Context as Application context
    participant Parser as Parser (configuration processing)
    participant Factory as Bean factory
    Main->>Boot: Run with launch settings
    Boot->>Config: Trigger config-data processing during environment preparation
    Config-->>Boot: Environment updated
    Boot->>Context: Refresh context
    Context->>Parser: Invoke configuration registry post-processor
    Parser->>Factory: Scanner registers discovered components
    Parser->>Parser: Reader checks profile conditions on mailer bean methods
    Parser->>Factory: Reader registers gatewayMailer definition
    Parser-->>Context: Configuration processing complete
    Context->>Factory: Pre-instantiate eager singletons
    Factory-->>Context: Singleton initialization complete
    Context-->>Boot: Refresh complete
```
1. `Main` calls `Boot`, represented by `SpringApplication`, on the thread that invoked `main`. The process environment already contains `SPRING_PROFILES_ACTIVE=staging`.
2. While preparing the environment, `Boot` publishes the environment-prepared event that triggers `Config`, represented by `ConfigDataEnvironmentPostProcessor`. `Config` considers non-profile-specific configuration before determining which profile-specific configuration to load.
3. `Config` updates the environment that `Boot` will give the application context. It contributes ordered property sources and establishes the active profiles; it does not create mailer objects.
4. `Boot` refreshes the application context. As part of refresh, the context invokes `ConfigurationClassPostProcessor`, which leads the configuration processing grouped under `Parser`.
5. During configuration parsing, the component scanner registers discovered components directly with `Factory`, the context's `DefaultListableBeanFactory`.
6. The configuration class reader checks the mailer methods' conditions through `ProfileCondition`. It skips `loggingMailer` and `recordingMailer` and registers the `gatewayMailer` definition with the factory. A definition is a recipe, not an object.
7. Later in refresh, the context asks the factory to pre-instantiate eager singletons. When wiring the service, the factory supplies the gateway mailer, creating it first if needed.
8. The factory returns to the context, which completes refresh and returns control to `Boot`. Building the HTTP client does not send a preview. The runner executes after refresh and requests a preview only if you supply `--preview`.

### Configuration comes before bean registration

`SpringApplication` prepares a Spring `Environment`. The environment exposes active and default profile names and a prioritized view of configuration. Its `MutablePropertySources` collection holds `PropertySource` objects in order. A lookup looks through the sources for a key rather than treating every source as if it were one large YAML document. Spring's system environment property source supports the environment variable spelling `SPRING_PROFILES_ACTIVE` for `spring.profiles.active`.

During environment preparation, `ConfigDataEnvironmentPostProcessor` processes Boot's config data, the configuration loaded from files and other supported locations. Boot first needs configuration that does not depend on a profile to establish which profiles apply. It can then consider profile-specific resources such as `application-staging.yml`. This order explains an important restriction: you cannot put `spring.profiles.active` in `application-staging.yml` to make that file activate itself. Boot restricts that key to non-profile-specific documents.

When no profile has been explicitly activated, Spring uses its default profile names, normally the single name `default`. That does not mean `dev`. In this lesson, none of the mailer conditions match `default`. The base YAML still loads, but it cannot supply a missing implementation.

### Conditions decide which recipes survive

The application uses an `AnnotationConfigApplicationContext` because it is a non-web application. Its `GenericApplicationContext` superclass creates the `DefaultListableBeanFactory` when the context is constructed. Refresh obtains that existing factory; it does not allocate a replacement for each profile.

During refresh, `ConfigurationClassPostProcessor` processes configuration classes. Component scanning registers the discovered service and configuration class as bean definitions. `ConfigurationClassBeanDefinitionReader` handles bean definitions from configuration classes and their `@Bean` methods. The diagram groups these jobs under `Parser` because they happen in the same phase, but the scanner and the configuration reader do not do the same registration work.

`@Profile` is backed by `ProfileCondition`. As Spring considers the `@Bean` methods, the condition checks the declared profile names or expressions against the environment. For staging, `loggingMailer` and `recordingMailer` fail their conditions. Spring does not call those factory methods and then discard the objects. It skips their bean definitions. `gatewayMailer` passes because one of its declared names matches.

That distinction matters for the URL. The missing `billing.mail.gateway-url` in `dev` is not an error: there is no gateway bean definition asking for it. In staging, the bean definition exists. Spring must resolve the factory method's arguments, so a missing required URL is a startup error in this application.

### Objects are created after recipes are registered

`DefaultListableBeanFactory` holds bean definitions by name and resolves dependencies by type and other selection rules. On the ordinary eager singleton path, actual object creation goes through creation methods such as `createBean` and `doCreateBean` in `AbstractAutowireCapableBeanFactory`. A **singleton** here is one shared instance per bean definition in the application context, not one instance across every running process.

When the factory creates `InvoicePreviewService`, Spring resolves its constructor's `InvoiceMailer` dependency. In the staging context there is one candidate. If it has not already been created, Spring creates it using `gatewayMailer`, resolves the URL and sender address from the effective configuration, and stores the resulting singleton so it can be reused. In this example those steps occur on the startup thread. No separate thread waits for a profile switch.

At run time, `previewFor` invokes an ordinary Java interface method on the injected object. With the gateway implementation, that call makes a synchronous HTTP request on the caller's path: the caller waits for completion or failure. Spring does not reread `application-staging.yml` or reevaluate `@Profile` for the invocation. The startup choice has already become an object reference.

### See It Yourself

Enable trace logging for Boot's config-data package on the local run. Look for which configuration resources Boot considers and loads, then find the preview log from the chosen mailer. The trace is about config loading; it does not show every bean condition check.

```bash
java -jar target/billing.jar \
  --spring.profiles.active=dev \
  --logging.level.org.springframework.boot.context.config=TRACE \
  --preview
```

For the registration decision, run the application in a debugger with the same arguments. Break at `ProfileCondition.matches` and inspect the condition metadata and active profiles. Then break inside `loggingMailer` and `gatewayMailer`. The first factory method is reached in `dev`; the second is not. On a staging launch without `--preview`, you can watch the gateway factory method execute without issuing a preview request.

**Key points**
- Boot establishes profiles and loads config data before Spring registers ordinary bean recipes.
- `@Profile` excludes definitions; excluded beans are not instantiated.
- After construction, the service calls its injected mailer without checking profiles again.

## Make Deployment Choices Explicit

There are two failures to design for: a deployment chooses the wrong profile, or it chooses more profiles than you intended. Both can occur before the service receives traffic. The more dangerous case is a process that starts successfully with a configuration nobody planned to run.

```mermaid
flowchart TD
    Launch["Launch settings"] --> Resolve["Resolve active profiles and effective settings"]
    Resolve --> Check["Compare active environment profiles with the intended environment"]
    Check -->|None| Missing["Reject missing choice"]
    Check -->|More than one| Conflict["Reject conflicting choices"]
    Check -->|One, but wrong| Wrong["Reject wrong environment"]
    Check -->|Only the intended environment| Verify["Verify the effective gateway URL"]
    Verify -->|Approved destination| Release["Allow the release"]
    Verify -->|Unapproved destination| Stop["Stop the release"]
```
1. Resolve the active profiles and effective settings from the inputs the deployment actually supplies.
2. Filter the active profiles to `dev`, `test`, `staging`, and `prod`. Compare that set with the single environment the deployment is intended for. Supply that expectation independently of the profile list.
3. Reject a missing choice, multiple environment profiles, or a single profile for the wrong environment. An unrelated profile such as `metrics` does not count as an environment choice.
4. If the profile check passes, verify the effective gateway URL independently. Staging must point to an approved sandbox and production to an approved live gateway.
5. Allow the release only if both checks pass. If the URL is wrong, correct the input that supplied it rather than editing the packaged YAML.

### Do not package an active environment

The following is valid YAML in base `application.yml`, but it is the wrong release default for this application:

```yaml
spring:
  profiles:
    active: dev # Wrong: an unset deployment now starts in dev.
```

An environment variable could override it. That is not a defense: the failure you want to catch is the variable being absent. The service can start with a logging sender, accept work in a larger application, and produce no mail while looking alive.

Do not move the same key into `application-prod.yml`, either. Boot disallows `spring.profiles.active` in profile-specific files and in documents activated by `spring.config.activate.on-profile`. A document can be selected by a profile; it cannot nominate the active profile from inside that selection.

Keep the packaged base neutral, as in the example, and require an explicit choice in the production launch configuration. For a production-only launch script, a simple check makes the contract executable:

```bash
#!/usr/bin/env bash
set -euo pipefail

if [[ "${SPRING_PROFILES_ACTIVE:-}" != "prod" ]]; then
  printf '%s\n' 'Expected SPRING_PROFILES_ACTIVE=prod' >&2
  exit 1
fi

exec java -jar /opt/billing/billing.jar
```

The script checks its prescribed input; it is not a substitute for validating the effective configuration. For example, a Java system property injected through `JAVA_TOOL_OPTIONS` can outrank the environment variable. Keep one source of profile selection in the deployment and check the actual environment profile and approved gateway destination before directing work to the process. Never log credentials when doing that check.

### Multiple profiles do not elect a winner

This launch is not a safe way to “let prod win”:

```bash
SPRING_PROFILES_ACTIVE=dev,prod java -jar target/billing.jar
```

Within the same configuration location, when both profile-specific files define the same key, the later profile's value takes precedence. That only resolves overlapping **values**. It does not turn off the earlier profile, and a key missing from the later file does not erase the earlier value. In this example the development sender address is still available, and both `loggingMailer` and `gatewayMailer` pass their conditions. With two `InvoiceMailer` candidates and no selection rule to choose one, service creation fails.

There is a subtler case. With `staging,prod`, the single `gatewayMailer` recipe passes once, and the packaged production URL takes precedence over the packaged staging URL. A process intended for staging can therefore start with the live URL. Do not use `@Primary`, an annotation that gives one candidate priority during injection, to cover up conflicting environment profiles. Check the profile set at deployment, and enforce the destination independently with environment-specific credentials or network access rules.

### Expect different failures under load

The recording mailer proves that the service calls the interface. It does not show what happens when the gateway slows down. The HTTP mailer occupies the caller while waiting for a response. In a web or job-processing service, enough slow calls can occupy the available request threads or workers and delay unrelated work. If a caller retries after the gateway accepted a request but before the caller received the response, a preview can be submitted twice.

Use staging to exercise the HTTP path with the sandbox endpoint and settings representative of production. Set bounded connection and response timeouts for the chosen HTTP client, and do not add retries until you know how the gateway handles duplicates. A profile can select the destination; it cannot prove the destination is healthy or give you a safe retry policy.

**Key points**
- A packaged `dev` activation can hide a missing deployment setting.
- Profile ordering resolves overlapping property values, not competing bean definitions.
- Verify the effective destination and exercise the real HTTP path before promoting the JAR.

## What Profiles Are NOT

```mermaid
flowchart TD
    Need["What needs to change?"] -->|Customer rollout| Flag["Use a runtime flag"]
    Need -->|Access to live mail| Access["Enforce access at the gateway"]
    Need -->|One ordinary value| Value["Override the property"]
    Need -->|Startup configuration set| Profile["Choose a profile"]
```
1. `What needs to change?` separates a startup choice from changes that need a different control.
2. `Customer rollout` goes to `Use a runtime flag` because the decision may differ by customer or change while a process is running.
3. `Access to live mail` goes to `Enforce access at the gateway` because authorization must hold even when an application is misconfigured.
4. `One ordinary value` goes to `Override the property` because a new URL alone does not need another named configuration set.
5. `Startup configuration set` goes to `Choose a profile` because the process should load a coordinated set of values or register a different set of bean recipes when it starts.

### Not a runtime feature flag

A **feature flag** is a setting a running application checks to decide whether a feature is available. If you must enable previews for one customer and disable them for another, check that decision at the operation that sends the preview. A single Spring context does not activate `prod` for one customer and `staging` for the next. Editing a launch variable does not rewire objects in an already running process.

### Not a permission check

`@Profile("prod")` does not prove that a caller is entitled to send mail. It admits a bean based on a process setting. If staging must never send live mail, give staging credentials that cannot use the live gateway and, where possible, deny the network path to that gateway. Those controls still work if someone starts staging with the wrong profile.

### Not a label for every override

Do not create `staging-alternate-gateway` just to try a different sandbox URL. Keep the staging behavior and override the one value in the process environment:

```bash
SPRING_PROFILES_ACTIVE=staging \
BILLING_MAIL_GATEWAY_URL=https://mail-sandbox-canary.example.net \
java -jar target/billing.jar
```

Here `staging` still selects the HTTP bean and the staging configuration file. The process variable wins for the gateway URL only. Keep such an override visible in the deployment configuration and subject to the same destination checks as the ordinary staging URL.

**Key points**
- Use runtime decisions for behavior that changes without a restart.
- Use credentials and network rules to enforce access independently of profiles.
- Override a property when only one value needs to change.

## Putting It All Together

A release should answer three questions: Did we test the behavior? Are we promoting the same artifact? Do we know what the next process will connect to? Profiles help with the third question and support the first two only if you keep activation out of the build.

```mermaid
flowchart LR
    Tests["Run test profile checks"] --> Jar["Package one JAR"]
    Jar --> Stage["Start with staging"]
    Stage --> Verify["Verify sandbox behavior"]
    Verify --> Prod["Promote same JAR with prod"]
    Prod --> Confirm["Confirm live destination"]
```
1. `Run test profile checks` starts the Spring test context with `test` and verifies that a preview reaches the recorder without network access.
2. `Package one JAR` bundles the classes and the five YAML files without a packaged `spring.profiles.active` value.
3. `Start with staging` supplies `SPRING_PROFILES_ACTIVE=staging` to a process running that artifact.
4. `Verify sandbox behavior` checks the resolved destination and exercises a deliberate preview against the sandbox. The recorder test alone cannot establish that the gateway accepts the request.
5. `Promote same JAR with prod` reuses the verified artifact and changes the deployment input to `prod`. Do not repackage it with a different YAML file.
6. `Confirm live destination` checks the production profile and resolved gateway before accepting work. That check does not require sending mail to a real customer.

With a Maven build configured to package the executable as `target/billing.jar`, `verify` runs the build through its verification phase. Record the artifact digest if you need to confirm that staging and production received identical bytes:

```bash
mvn verify
sha256sum target/billing.jar
```

For local diagnosis, start with the lowest-cost question: which profile is active? Then ask which property source supplied the destination, and finally which bean was registered. These are separate questions. A correct profile does not rule out a property override; a correct URL does not prove the HTTP sender was chosen. Keeping those decisions separate makes startup failures easier to explain and release mistakes easier to catch.

**Key points**
- Build once, test the intended paths, and change launch settings rather than JAR contents.
- Verify profile selection, effective values, and bean selection as separate decisions.
- Use staging to prove the HTTP path and production controls to prevent unintended delivery.
