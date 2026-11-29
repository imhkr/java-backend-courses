# Conditional Annotations Deep Dive

A notification feature starts with one implementation: email. You add SMS later, but only some deployments have the vendor library or want to use it. An `if` statement in a configuration method seems simple until it mixes deployment settings, optional classes, and bean creation.

You could read a property and choose an implementation yourself. But then the configuration code has to handle every combination, and an optional library can still cause trouble if a class that refers to it gets loaded too soon.

Instead, you can describe the conditions under which Spring should register each bean. A property can select SMS, and a default can provide email when the property is absent. A user-supplied bean can take precedence over both.

These rules are evaluated as Spring builds the application context. They do not keep watching configuration after startup, and they do not switch beans in response to a request.

**A conditional annotation tells Spring whether to register a bean or configuration class based on a check made while the application context is being built.**

## Core Idea: Conditions and Common Checks

Spring Framework provides `@Conditional`. It takes one or more classes that implement `org.springframework.context.annotation.Condition`. A condition’s `matches` method returns `true` when the element should be included and `false` when it should be skipped. It receives a `ConditionContext` and `AnnotatedTypeMetadata`, which provide access to the environment, bean factory, class loader, and annotation metadata.

Spring Boot builds on this mechanism with annotations in `org.springframework.boot.autoconfigure.condition`. They let you express common checks without writing a condition class yourself.

| Annotation | What it checks | Typical use |
|---|---|---|
| `@ConditionalOnClass` | Whether a class is available | Enable support for an optional library |
| `@ConditionalOnProperty` | Whether an environment property matches | Let a deployment enable or select a feature |
| `@ConditionalOnBean` | Whether a matching bean is present | Configure something that depends on another bean |
| `@ConditionalOnMissingBean` | Whether a matching bean is absent | Supply a default that user configuration can replace |
| `@ConditionalOnWebApplication` | Whether the application is a web application | Register web-specific infrastructure |

For a starter or auto-configuration, these checks answer different questions: Is a library available? Did the user enable this feature? Has the user already provided a bean?

Conditions on the same bean or configuration element are combined: every applicable condition must match for that element to be included. A class-level condition applies to the configuration class and therefore prevents its bean methods from being processed when the class is skipped. A method-level condition controls just that bean.

## How Evaluation Works Internally

Conditions run during startup, not when a method is called or an HTTP request arrives. Spring evaluates them while it processes configuration and registers bean definitions. The exact phase depends on the condition. A condition can implement `ConfigurationCondition` to specify whether it is checked while configuration is being parsed or while bean definitions are being registered.

The distinction matters for bean conditions. `@ConditionalOnMissingBean` must make its decision using bean definitions that have already been registered. That is why Spring Boot recommends using it mainly in auto-configuration, which is processed after application configuration. Do not rely on the same ordering when arranging competing conditions in ordinary user configuration.

```mermaid
flowchart TD
  A["Application startup"] --> B["Spring processes configuration"]
  B --> C["Conditions are evaluated at their processing points"]
  C --> D["Matching bean definitions are registered"]
  C --> E["Non-matching definitions are skipped"]
  D --> F["Spring creates required beans"]
```

This flow shows that conditions decide which bean definitions enter the context before Spring creates the beans.

Spring Boot records outcomes for its auto-configuration conditions in a `ConditionEvaluationReport`. When a bean is absent, the report can show which check did not match. You can enable diagnostic logging with `--debug` or `debug: true` in configuration.

```mermaid
sequenceDiagram
  participant App as "Application"
  participant Spring as "Spring context"
  participant Condition as "Boot condition"
  participant Report as "Condition report"
  App->>Spring: Start application
  Spring->>Condition: Evaluate configuration condition
  Condition-->>Spring: Match or no match
  Condition-->>Report: Record outcome
  Spring-->>App: Build context from matching definitions
```

The sequence shows a condition reporting its decision during startup rather than acting as a runtime feature switch.

A classpath condition deserves care. `@ConditionalOnClass` supports both a class reference and a class name. Spring can read annotation metadata without loading the referenced class in many configuration cases, so a class literal is not automatically unsafe. However, other parts of the configuration—such as a method signature that exposes an optional library type—can still cause class-loading problems when that library is absent. For optional dependencies, keep references to vendor types inside a separately guarded configuration, or use the `name` attribute where appropriate.

## Building a Notification Fallback

Suppose the application should use SMS only when `app.notification.channel` is `sms`. Email should be selected when the property is `email` or missing. Both defaults should step aside if the application provides its own `NotificationService`.

Start with an interface and two simple implementations. The implementations do not need Spring annotations because the configuration class creates them as beans.

```java
package com.example.notify;

public interface NotificationService {
    void send(String message);
}
```

```java
package com.example.notify;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class SmsNotificationService implements NotificationService {

    private static final Logger log =
            LoggerFactory.getLogger(SmsNotificationService.class);

    @Override
    public void send(String message) {
        log.info("SMS: {}", message);
    }
}
```

```java
package com.example.notify;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public class EmailNotificationService implements NotificationService {

    private static final Logger log =
            LoggerFactory.getLogger(EmailNotificationService.class);

    @Override
    public void send(String message) {
        log.info("Email: {}", message);
    }
}
```

The auto-configuration declares the alternatives. `matchIfMissing = true` makes email the default when the property is absent; it does not make email the default for an unrecognized value such as `push`.

```java
package com.example.notify;

import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;

@AutoConfiguration
public class NotificationAutoConfiguration {

    @Bean
    @ConditionalOnProperty(
            prefix = "app.notification",
            name = "channel",
            havingValue = "sms")
    @ConditionalOnMissingBean(NotificationService.class)
    public NotificationService smsNotificationService() {
        return new SmsNotificationService();
    }

    @Bean
    @ConditionalOnProperty(
            prefix = "app.notification",
            name = "channel",
            havingValue = "email",
            matchIfMissing = true)
    @ConditionalOnMissingBean(NotificationService.class)
    public NotificationService emailNotificationService() {
        return new EmailNotificationService();
    }
}
```

For Boot to discover this auto-configuration, register it in the library’s resources. The file below is named `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` and contains the fully qualified class name:

```text
com.example.notify.NotificationAutoConfiguration
```

A user can choose SMS in `application.yml`:

```yaml
app:
  notification:
    channel: sms

debug: true
```

The `debug` setting is useful while investigating startup decisions; it is not required for the notification feature itself. With no `app.notification.channel` property, the email condition matches.

A user can replace the defaults by defining a bean of the same interface type:

```java
package com.example.app;

import com.example.notify.NotificationService;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AppNotificationConfig {

    @Bean
    public NotificationService notificationService() {
        return message -> System.out.println("Custom: " + message);
    }
}
```

Because Boot processes auto-configuration after application configuration, the missing-bean checks can see this user bean and skip the defaults. The check is by type, not by bean name.

```mermaid
classDiagram
  class NotificationService {
    <<interface>>
    +send(message String)
  }
  class SmsNotificationService
  class EmailNotificationService
  NotificationService <|.. SmsNotificationService
  NotificationService <|.. EmailNotificationService
```

The class diagram shows the shared interface that lets both defaults and a user replacement satisfy the same injection point.

## Production Concerns and Pitfalls

- **Make property choices explicit.** `matchIfMissing` only handles absence; it does not validate every possible value. If users set an unsupported channel, neither implementation matches, and an injection point requiring `NotificationService` may prevent startup. Document the allowed values and consider validating configuration.
- **Use missing-bean conditions mainly in auto-configuration.** Their result depends on which bean definitions have already been registered. Boot’s auto-configuration ordering makes the common “user bean replaces default” pattern predictable.
- **Keep optional library references isolated.** A condition cannot protect code that must be loaded before Spring can evaluate it. Avoid exposing optional vendor types in unguarded method signatures or configuration classes.
- **Read the report before changing conditions.** Run with `--debug` and inspect the condition evaluation report to see positive and negative matches. With Spring Boot Actuator available and the conditions endpoint exposed, the report is also available at `/actuator/conditions`.

## What Conditional Annotations Are NOT

### They are not runtime switches

Spring evaluates conditions while building the context. Changing a property later does not add, remove, or replace a bean. For a value that can change while the application is running, use an appropriate runtime configuration approach instead.

### They are not a replacement for ordinary code

Conditions are useful when the presence of a bean depends on a clear choice, such as an optional library or a user-provided override. Stacking many conditions across many beans can make startup behavior difficult to follow. Keep the rules few and inspectable.

### They are not the same as profiles

`@Profile` selects configuration according to active profile names such as `dev` or `prod`. `@ConditionalOnProperty` checks a particular environment property and value. Use profiles to distinguish environments and property conditions to express specific feature choices.

## Putting It All Together

Conditional annotations describe which bean definitions belong in the context. Spring evaluates them during startup, and Spring Boot’s condition report helps explain the decisions. Classpath conditions, property conditions, and bean-presence conditions answer different questions; they are not interchangeable.

In the notification example, the SMS bean requires the `sms` property value, email matches when the property is absent or set to `email`, and either default backs off when the application supplies its own `NotificationService`. Keep optional dependencies isolated, use missing-bean conditions where ordering is predictable, and check the report when the context does not contain the bean you expected.
