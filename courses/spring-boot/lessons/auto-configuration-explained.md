# Auto-Configuration Explained

A team starts a small HTTP service and spends its first day wiring a server, request handling, and JSON support. The code works, but most of that configuration is the same as in several other services.

On the next project, the team adds Spring Boot’s `spring-boot-starter-webmvc` and starts the application. Boot supplies the usual web infrastructure, so the team can focus on the endpoints rather than recreating the setup.

Then a service needs a different behavior from the default. The team defines its own bean, and Boot’s corresponding default is skipped instead of creating a competing bean.

That change is not a hidden trick. Boot checks which libraries and beans are present, then applies configuration that matches those facts. You can inspect the checks when the result is not what you expect.

**Auto-configuration is Spring Boot’s conditional setup of common application infrastructure, with defaults that can back off when your application supplies its own beans.**

## The Problem Auto-Configuration Solves

Spring gives you building blocks for application infrastructure. For a web application, those blocks can include a server, request mapping, and message conversion. For a database-backed application, they can include a connection pool and transaction support. Without Boot, you may need to configure these pieces yourself.

That flexibility is useful, but repeated setup costs time and creates opportunities for drift. A copied configuration can fall out of date, or it can include settings that do not apply to the current application.

Boot packages common configuration as auto-configuration. It is conditional: a web-related configuration should not apply when its required classes are absent, and a default bean should generally not be created when your application already provides a suitable bean.

A starter often brings in libraries that make an auto-configuration applicable. The starter is not the auto-configuration itself; it is a convenient dependency that helps put the expected libraries on the classpath.

## How Auto-Configuration Works Internally

`@SpringBootApplication` includes `@EnableAutoConfiguration`. During startup, Boot uses an import selector to find auto-configuration candidates. In current Boot versions, candidate class names are listed in `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` files supplied by auto-configuration libraries.

Candidates are not all applied automatically. Boot processes their ordering metadata and evaluates their conditions. Conditions can apply to a whole configuration class or to an individual bean method. When the conditions match, Spring registers bean definitions; the actual bean instances are generally created later as the application context is refreshed.

```mermaid
flowchart TD
  A["@SpringBootApplication"] --> B["Find auto-configuration candidates"]
  B --> C["Apply exclusions and ordering"]
  C --> D["Evaluate conditions"]
  D -->|"conditions match"| E["Register bean definitions"]
  D -->|"conditions do not match"| F["Skip configuration or bean"]
  E --> G["Create beans during context refresh"]
```

The diagram separates deciding which bean definitions to register from creating the corresponding bean instances.

Three condition types are especially useful to recognize:

- `@ConditionalOnClass` checks whether specified classes are available.
- `@ConditionalOnMissingBean` checks whether a suitable bean definition has already been registered.
- `@ConditionalOnProperty` checks a property value. Whether a missing property counts as a match depends on the condition’s settings, including `matchIfMissing`.

These conditions are only a first introduction; the next lesson covers conditional annotations in depth. One important detail is that `@ConditionalOnMissingBean` works in the context of definitions processed so far. Boot’s auto-configurations are designed so application configuration can usually be considered first, allowing a user bean to make a default back off.

## Code: A Default and an Override

The following small example mirrors the pattern used by auto-configuration: a library provides a default service, and the application can supply its own. The project needs `spring-boot-starter-webmvc`. Put the auto-configuration class in the imports file shown below; do not rely on component scanning to discover it.

The application class lives in an `app` package. Its component scan finds application components there, while the auto-configuration lives in a separate package.

```java
package com.example.autoconfig.app;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class AutoConfigDemoApplication {

    public static void main(String[] args) {
        SpringApplication.run(AutoConfigDemoApplication.class, args);
    }
}
```

The application and the auto-configuration share this service contract:

```java
package com.example.autoconfig.app;

public interface CustomMessageService {

    String greet(String name);
}
```

The auto-configuration’s default implementation is deliberately simple:

```java
package com.example.autoconfig.autoconfigure;

import com.example.autoconfig.app.CustomMessageService;

public class DefaultMessageService implements CustomMessageService {

    private final String prefix;

    public DefaultMessageService(String prefix) {
        this.prefix = prefix;
    }

    @Override
    public String greet(String name) {
        return prefix + ", " + name;
    }
}
```

Here is the auto-configuration class. Its bean method is considered only when no `CustomMessageService` bean has already been registered.

```java
package com.example.autoconfig.autoconfigure;

import com.example.autoconfig.app.CustomMessageService;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
public class MessageServiceAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean
    CustomMessageService customMessageService() {
        return new DefaultMessageService("Hello");
    }
}
```

Register the class as an auto-configuration candidate with this resource file:

```text
src/main/resources/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports
```

Its contents are the fully qualified class name, on its own line:

```text
com.example.autoconfig.autoconfigure.MessageServiceAutoConfiguration
```

The example application supplies an override. Remove this configuration to see the auto-configured default instead.

```java
package com.example.autoconfig.app;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AppConfig {

    @Bean
    CustomMessageService customMessageService() {
        return name -> "Welcome, " + name;
    }
}
```

A controller can use the contract without knowing which implementation was selected:

```java
package com.example.autoconfig.app;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class GreetingController {

    private final CustomMessageService messages;

    public GreetingController(CustomMessageService messages) {
        this.messages = messages;
    }

    @GetMapping("/greet")
    public String greet(@RequestParam(defaultValue = "world") String name) {
        return messages.greet(name);
    }
}
```

With `AppConfig` present, `/greet` returns `Welcome, world` by default. Without it, the default bean returns `Hello, world`. This is a small demonstration of the back-off pattern; Boot’s own auto-configurations use many different conditions and may create more than one related bean.

```mermaid
flowchart TD
  A["Process the default bean method"] --> B{"Is a CustomMessageService already defined?"}
  B -->|"yes"| C["Skip the default bean definition"]
  B -->|"no"| D["Register the default bean definition"]
```

This diagram shows why defining an application bean can replace a conditional default without requiring the application to delete Boot’s configuration.

## Production Concerns and Troubleshooting

When a bean is missing or unexpected, start with the Conditions Evaluation Report rather than adding another bean immediately. Start the application with `--debug`, or temporarily set `debug: true` in `application.yml`:

```yaml
debug: true
```

The report lists condition outcomes and provides reasons for many matches and non-matches. Search for the configuration or feature you expected. A missing class, an existing bean, or a property that does not match may explain the result.

```mermaid
sequenceDiagram
  participant App as Application
  participant Boot as Boot auto-configuration
  participant Report as Conditions report
  App->>Boot: Start with --debug
  Boot->>Boot: Evaluate candidate conditions
  Boot-->>Report: Record condition outcomes
  Report-->>App: Show matches and reasons
```

This sequence shows how enabling debug output helps you trace the decisions Boot made during startup.

Keep these pitfalls in mind:

- **Classpath changes can change configuration.** A transitive dependency may make a condition match. Check the report after dependency changes, especially when an application’s behavior changes without an obvious code change.
- **A property condition is not automatically enabled by omission.** Its behavior for an absent property depends on the condition’s configuration. Check both the property name and the condition’s default behavior before assuming a feature is active.
- **Ordering is not a dependency-management strategy.** Auto-configuration ordering helps Boot process configurations in a useful order. It does not replace constructor injection or guarantee that every bean is initialized in the order you expect.
- **Exclusions can remove more than the troublesome bean.** If you need to exclude an auto-configuration, identify the specific class in the report and exclude it deliberately. Prefer a property or an application-provided bean when that is the narrower fix.

## What Auto-Configuration Is NOT

### It is not component scanning

Component scanning finds application classes in scanned packages, usually because they carry annotations such as `@Component` or `@RestController`. Auto-configuration candidates are discovered through Boot’s imports mechanism. An auto-configuration class in a dependency does not need to be inside your application’s component-scan package.

### It is not a guarantee that every default will fit

Boot can supply common infrastructure, but it cannot know every application-specific choice. You still provide the settings your service needs, such as a database connection URL or credentials. When the default behavior does not fit, use the appropriate property or define the bean you intend the application to use.

### It is not a reason to guess when debugging

A bean that is absent may have failed a condition; a bean that is present may have been enabled by a dependency or property. The report gives evidence about those decisions. Read it before adding configuration that could create a conflict or hide the original cause.

## Putting It All Together

Boot finds auto-configuration candidates, evaluates their conditions, and registers the bean definitions whose conditions match. Classpath contents and application properties affect those decisions, while an application-provided bean can make a conditional default back off.

In practice, add starters deliberately, provide application-specific settings, and define your own beans when you need to replace a default. When startup does not match your expectations, run with `--debug` and use the Conditions Evaluation Report to find the condition that explains it. The next lesson looks more closely at the conditional annotations that make these decisions.
