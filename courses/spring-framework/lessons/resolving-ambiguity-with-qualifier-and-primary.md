# Resolving Ambiguity with @Qualifier and @Primary

Your order service sends receipts through a `ReceiptSender` interface. Spring creates an `EmailReceiptSender` and passes it to the service’s constructor. A Spring-managed object is called a *bean*. With one `ReceiptSender` bean, the constructor tells Spring enough to make the choice.

Then you add a `SmsReceiptSender` for customers who opt in to text messages. The order service hasn’t changed, but it now fails to start. Both beans implement `ReceiptSender`, and neither the interface nor the constructor says which one should send ordinary receipts.

You want ordinary checkout to keep using email, while a separate text-receipt flow must always use SMS. Teaching checkout about the email class would solve the immediate error, but it would also make checkout depend on a delivery choice that belongs in configuration.

Instead, mark email as the preferred choice for a single `ReceiptSender` with `@Primary`. On the text-receipt constructor, use `@Qualifier` to require the SMS choice. Both services can still depend on the interface, and a missing SMS sender won’t quietly turn a text receipt into an email.

**Autowiring is how Spring supplies a dependency from beans of the required type, using qualifiers to restrict the choices and a primary bean to prefer one eligible choice when a single bean is needed.**

## Start With the Type

A *dependency* is an object another object needs to do its job. An *injection point* is where Spring supplies it: in this lesson, a constructor parameter. A *candidate* is a bean Spring can consider for that injection point. Start with the parameter’s declared type. A parameter of type `ReceiptSender` can accept an email sender or an SMS sender, but not an unrelated bean whose name happens to be `smsReceiptSender`.

The two annotations answer different questions. `@Qualifier` answers, “Which beans are eligible here?” Put it on the constructor parameter to state the requirement, and on a bean definition to give a bean a matching label. `@Primary` answers, “Which eligible bean should Spring prefer when this dependency needs one?” Put it on the bean definition, not on the consumer.

A *bean definition* is Spring’s metadata for a bean: how to create it, what type it exposes, and whether it is primary, among other things. A `@Bean` method contributes a definition; unless you specify another name, the method name is the bean name. In this example, `emailReceiptSender` is a bean name and `email` is a qualifier. Keep the distinction in mind when reading the decision path.

```mermaid
flowchart TD
    A["Required type"] --> B["Eligible beans"]
    B -->|"One match"| C["Inject the match"]
    B -->|"Several matches"| D["Unique primary?"]
    D -->|"Yes"| E["Inject the primary"]
    D -->|"No primary in this example"| F["Matching dependency name?"]
    F -->|"Yes"| G["Inject the named match"]
    F -->|"No"| H["Report ambiguity"]
    B -->|"No matches"| I["Report missing dependency"]
```

1. **Required type** starts the search. For a `ReceiptSender` parameter, Spring considers beans that can supply a `ReceiptSender`.
2. **Eligible beans** applies the injection point’s restrictions. `@Qualifier("sms")` excludes the email bean, even when email is primary.
3. With **One match**, **Inject the match** supplies that bean directly. Spring doesn’t need a preference to choose from one option.
4. With **Several matches**, **Unique primary?** asks whether one eligible bean has the primary preference. If so, **Inject the primary** supplies it.
5. With **No primary in this example**, **Matching dependency name?** checks whether the parameter or field name matches an eligible bean’s name or alias. **Inject the named match** supplies that bean if it matches. Otherwise, **Report ambiguity** signals that Spring has no winner in this example.
6. With **No matches**, **Report missing dependency** signals that Spring can’t supply the required object. An excluded bean does not come back into consideration just because it is primary.

This is the decision path for the ordinary single-bean cases in this lesson, not a list of every tie-breaker Spring supports. One important detail isn’t shown as a branch: two primary beans in the same application context do not cancel out and send Spring looking for a matching parameter name. If both remain eligible, the primary selection itself is ambiguous.

The name convention is real, but “Spring injects by name first” is the wrong rule for constructor autowiring. A compatible type is required even when Spring can use a name to speed up the search. A unique primary also wins over an ordinary matching parameter name. Use a qualifier when the requirement must survive a rename.

**Key points**
- The declared dependency type establishes which beans can satisfy the injection point.
- A qualifier restricts eligibility; a primary preference does not override that restriction.
- A matching parameter or field name is a convention, not a substitute for an explicit requirement.

## Wire Email and SMS Receipts

Create a plain Spring project with `org.springframework:spring-context` from Spring Framework 7.1 on the classpath. Put each public type in its own file under `src/main/java/com/example/receipts/`, with the filename matching the type name. No web server or external delivery service is needed. The sender implementations return strings so you can observe which bean Spring selected without sending real messages.

```java
package com.example.receipts;

public interface ReceiptSender {
    String send(String orderId);
}
```

```java
package com.example.receipts;

public final class EmailReceiptSender implements ReceiptSender {

    @Override
    public String send(String orderId) {
        return "EMAIL " + orderId;
    }
}
```

```java
package com.example.receipts;

public final class SmsReceiptSender implements ReceiptSender {

    @Override
    public String send(String orderId) {
        return "SMS " + orderId;
    }
}
```

Start with the failing configuration. `CheckoutReceipts` depends only on the interface. With a single constructor, it doesn’t need an `@Autowired` annotation. The constructor is the same one you’ll keep after fixing the configuration.

```java
package com.example.receipts;

public final class CheckoutReceipts {

    private final ReceiptSender sender;

    public CheckoutReceipts(ReceiptSender sender) {
        this.sender = sender;
    }

    public String send(String orderId) {
        return sender.send(orderId);
    }
}
```

```java
package com.example.receipts;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;

@Configuration(proxyBeanMethods = false)
@Import(CheckoutReceipts.class)
public class AmbiguousReceiptConfiguration {

    @Bean
    ReceiptSender emailReceiptSender() {
        return new EmailReceiptSender();
    }

    @Bean
    ReceiptSender smsReceiptSender() {
        return new SmsReceiptSender(); // Both beans qualify for the same parameter.
    }
}
```

`@Import` registers `CheckoutReceipts` with Spring without scanning the package. `@Bean` tells Spring to call the annotated method to create the named bean. When Spring tries to build checkout, it finds two `ReceiptSender` beans. The parameter is named `sender`, which doesn’t match either bean name, and no preference is declared. Context initialization fails with an `UnsatisfiedDependencyException` whose cause is a `NoUniqueBeanDefinitionException`.

Fix the default in configuration and state the exception where it matters. In the working configuration, email remains eligible for any unqualified `ReceiptSender` dependency, but it is preferred. SMS stays available and is marked with the `sms` label.

```java
package com.example.receipts;

import org.springframework.beans.factory.annotation.Qualifier;

public final class TextReceiptService {

    private final ReceiptSender sender;

    public TextReceiptService(@Qualifier("sms") ReceiptSender sender) {
        this.sender = sender; // This service receives only an SMS-qualified sender.
    }

    public String send(String orderId) {
        return sender.send(orderId);
    }
}
```

```java
package com.example.receipts;

import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;

@Configuration(proxyBeanMethods = false)
@Import({CheckoutReceipts.class, TextReceiptService.class})
public class ReceiptConfiguration {

    @Bean
    @Primary
    ReceiptSender emailReceiptSender() {
        return new EmailReceiptSender(); // The default for an unqualified single sender.
    }

    @Bean
    @Qualifier("sms")
    ReceiptSender smsReceiptSender() {
        return new SmsReceiptSender();
    }
}
```

```mermaid
flowchart TD
    A["ReceiptConfiguration"] --> B["emailReceiptSender"]
    A --> C["smsReceiptSender"]
    B -->|"Primary wins"| D["CheckoutReceipts"]
    C -->|"sms qualifier matches"| E["TextReceiptService"]
```

1. **ReceiptConfiguration** declares how to create both sender beans and imports the two consumers so Spring constructs them.
2. **emailReceiptSender** has the primary preference. **Primary wins** for **CheckoutReceipts** because its unqualified constructor accepts either sender and only email is primary.
3. **smsReceiptSender** has the `sms` qualifier. **sms qualifier matches** for **TextReceiptService**, so only SMS remains eligible at that constructor. Email’s primary preference never enters that decision.

Use this entry point to try both configurations. The `ambiguous` argument selects the failing configuration. With no argument, the constructor of `AnnotationConfigApplicationContext` initializes the working context before either receipt is sent. The context owns the beans; the entry point asks it for the two top-level services rather than constructing their dependencies by hand.

```java
package com.example.receipts;

import org.springframework.context.annotation.AnnotationConfigApplicationContext;

public final class ReceiptDemo {

    public static void main(String[] args) {
        if (args.length == 1 && "ambiguous".equals(args[0])) {
            try (var context = new AnnotationConfigApplicationContext(
                    AmbiguousReceiptConfiguration.class)) {
                context.getBean(CheckoutReceipts.class);
            }
            return;
        }

        try (var context = new AnnotationConfigApplicationContext(
                ReceiptConfiguration.class)) {
            var checkout = context.getBean(CheckoutReceipts.class);
            var textReceipts = context.getBean(TextReceiptService.class);

            System.out.println(checkout.send("ORD-1042"));
            System.out.println(textReceipts.send("ORD-1042"));
        }
    }
}
```

With the working configuration, the program prints:

```text
EMAIL ORD-1042
SMS ORD-1042
```

The failure is not a reason to mark every bean primary or qualify every parameter. Make the default a deliberate application policy. Here, checkout can accept that policy, but text receipts have a narrower requirement and say so. If you later replace the SMS implementation, the replacement can keep the `sms` label without requiring a change to `TextReceiptService`.

**Key points**
- Use `@Primary` when an unqualified single dependency should have a consistent default.
- Use `@Qualifier` on a constructor parameter when that consumer requires a specific role.
- A qualifier label can remain stable when a bean method or implementation class is renamed.

## Under the Hood

The example uses a *singleton* scope: one shared instance per bean definition in this context. These beans are also *eager*: Spring builds them during initialization rather than waiting for the first application call that needs them. The important distinction is between storing a definition, creating an object from that definition, and calling a method on the finished object.

`AnnotationConfigApplicationContext` extends `GenericApplicationContext`, which constructs and holds a `DefaultListableBeanFactory`. The factory holds definitions by bean name and participates in creating and caching singleton instances. When the context refreshes, `ConfigurationClassPostProcessor` processes the configuration, and `ConfigurationClassBeanDefinitionReader` registers the definitions for the `@Bean` methods. The definition for `emailReceiptSender` records that it is primary. The `@Qualifier` on the SMS factory method remains available as annotation metadata for candidate checks.

This registration happens before Spring creates these application singletons. At that stage the factory can reason about bean names, declared factory-method return types and primary status without treating calls to `send` as part of the process. Declaring both return types as `ReceiptSender` gives Spring enough type information for both constructors.

```mermaid
sequenceDiagram
    participant C as Context
    participant P as Config processor
    participant F as Bean factory
    participant R as Ctor resolver
    participant Q as Candidate resolver
    C->>P: Process configuration
    P->>F: Register definitions
    C->>F: Build eager singletons
    F->>R: Resolve constructor
    R->>F: Resolve sender descriptor
    F->>Q: Check candidate eligibility
    Q-->>F: Report eligibility
    F->>F: Select and obtain sender
    F-->>R: Return sender
    R-->>F: Return constructed service
    F-->>C: Finish singleton creation
```

1. **Context** calls **Config processor** during refresh. `ConfigurationClassPostProcessor` handles the configuration and uses the definition reader to register the bean methods and imported classes with **Bean factory**. Spring now has the recipes it needs before it builds the objects.
2. **Context** tells **Bean factory** to build eager singletons through `preInstantiateSingletons()`. If a consumer is reached before its selected sender has been created, the factory can obtain that sender as part of building the consumer.
3. **Bean factory** reaches a consumer through `createBean()` and `doCreateBean()` in `AbstractAutowireCapableBeanFactory`. For these single-constructor classes, `AutowiredAnnotationBeanPostProcessor` identifies the constructor, and **Ctor resolver**, `ConstructorResolver`, resolves its arguments.
4. **Ctor resolver** sends **Bean factory** a `DependencyDescriptor` for the sender parameter via `resolveDependency()`. The descriptor represents the injection point, including its type and annotations, and makes the parameter name available when it was retained at compilation.
5. **Bean factory** looks for type-compatible bean names and asks **Candidate resolver** whether each bean is eligible. The annotation-aware resolver installed by this context is `ContextAnnotationAutowireCandidateResolver`; its qualifier checks come from `QualifierAnnotationAutowireCandidateResolver`. It reports eligibility back to the factory. For the text service, the `sms` qualifier accepts the SMS definition and rejects the email definition.
6. **Bean factory** selects and obtains the sender. In this example, the factory has a map of eligible candidates keyed by bean name at selection time. `DefaultListableBeanFactory` uses `determineAutowireCandidate()` when several candidates remain; for checkout, the primary entry wins. For the text service, only one eligible entry remains, so no primary tie-break is needed.
7. **Bean factory** returns the selected sender instance to **Ctor resolver**. If it was already created as a singleton, the factory reuses the cached instance; otherwise it obtains it through normal bean creation. **Ctor resolver** invokes the consumer’s constructor with that instance and returns the constructed service to the factory.
8. **Bean factory** finishes initialization and makes the singleton available to **Context**. In this plain Java example, the `main` thread starts the refresh and does this work. Later, `CheckoutReceipts.send()` calls `sender.send()` on its stored reference. It doesn’t ask the factory to resolve an annotation again.

There is one nuance to “type first.” `DefaultListableBeanFactory` can use a fast path when it has a candidate name from the injection point or a name suggested by a qualifier. It doesn’t need to build a full candidate map if that lookup settles the dependency. But it still checks type compatibility and eligibility, and checks for a conflicting primary before taking that shortcut. “Type first” describes the contract, not a promise that the container enumerates all beans before consulting a name.

There is also a difference between a qualifier label and a unique identity. If you write `@Qualifier("smsReceiptSender")`, a compatible bean’s name can satisfy that qualifier even without an explicit same-valued label. Conversely, several beans can share the label `sms`. With a single-valued dependency, that label restricts the candidate set but does not guarantee that the restricted set contains exactly one bean. A primary can still decide among the beans that survive the restriction.

### See It Yourself

Run `ReceiptDemo` in a debugger with Spring Framework sources attached. Set a breakpoint in `DefaultListableBeanFactory.doResolveDependency()` and stop when the descriptor’s dependency type is `ReceiptSender`. At the start of checkout resolution, the descriptor has no qualifier. Continue to `determineAutowireCandidate()` and inspect the candidate names and the primary decision. Both sender names are present.

On the text-service call, inspect the descriptor’s annotations and step into candidate eligibility. Only `smsReceiptSender` survives. Then run again with `ambiguous` and use a breakpoint for `NoUniqueBeanDefinitionException`. The two beans still match by type, but there is no primary and no matching dependency name.

Finally, set a breakpoint in `CheckoutReceipts.send()` and run the working configuration. Inspect the `sender` field and step into `EmailReceiptSender.send()`. The call stack contains your application’s receipt calls, not a second round of dependency selection.

**Key points**
- Configuration processing registers definitions before this example creates its eager singletons.
- The dependency descriptor carries the injection point’s type, annotations and available name into resolution.
- Spring chooses the sender while constructing the service; a later receipt call uses the stored instance.

## Make Wiring Safe to Change

The wrong dependency can be more costly than a failed startup. If an environment loads only the email sender and a text-receipt consumer is unqualified, Spring sees one compatible bean and injects it. Nothing about `ReceiptSender` tells the compiler or Spring that sending email is wrong for that flow. A startup failure from an explicit, unsatisfied SMS requirement is easier to diagnose than an application that starts and uses the wrong delivery channel.

Name matching works, but it’s a weak way to express that requirement. This alternative deliberately relies on the constructor parameter name. It may pick SMS if both senders are present, email is not primary, and the Java compiler retained the name. With the working `ReceiptConfiguration`, it would get email instead.

```java
package com.example.receipts;

public final class NameBasedTextReceipts {

    private final ReceiptSender sender;

    public NameBasedTextReceipts(ReceiptSender smsReceiptSender) {
        this.sender = smsReceiptSender; // A primary can beat this name match.
    }

    public String send(String orderId) {
        return sender.send(orderId);
    }
}
```

For Java constructor parameter names to be available for this convention, compile with `javac -parameters`. A field already has a name available by reflection, so this compiler option is not needed just to discover a field name. Adding the option makes the convention available; it doesn’t turn the convention into a requirement. The better choice for this text flow is the `@Qualifier("sms")` on `TextReceiptService`: it still means SMS if you rename the parameter or add another unqualified sender.

```mermaid
flowchart TD
    A["Text receipt dependency"] -->|"No qualifier"| B["Email remains eligible"]
    B -->|"Only match or primary"| C["Starts with email"]
    A -->|"Requires sms"| D["Check for SMS match"]
    D -->|"SMS present"| E["Starts with SMS"]
    D -->|"SMS missing"| F["Startup fails"]
```

1. **Text receipt dependency** has two possible declarations. With **No qualifier**, **Email remains eligible** because it implements `ReceiptSender`.
2. With **Only match or primary**, the unqualified service **Starts with email**. Spring has found a valid object for the declared type, even though it is wrong for the text flow.
3. With **Requires sms**, Spring goes to **Check for SMS match** instead. It excludes email from consideration for that dependency.
4. With **SMS present**, the service **Starts with SMS** in this two-sender example. With **SMS missing**, **Startup fails** because the eager service has a required constructor dependency that cannot be satisfied.

If you add a second SMS provider and give it the same `sms` label, decide whether the two providers are interchangeable for text receipts. If they are, one can be preferred among the eligible SMS beans. Be careful: marking the second provider primary also affects unqualified dependencies, and leaving both it and email primary makes the unqualified checkout dependency ambiguous. If they are not interchangeable, use distinct role labels or give the narrower behavior its own interface. Don’t treat a qualifier as if it gave Spring a provider-selection policy.

The performance boundary is straightforward. For these singletons, candidate resolution is startup work, not work repeated for every order. Under traffic, delivery cost comes from what the sender does. If the default changes from one provider to another, every unqualified consumer can start sending to a different downstream system. It can then hit that system’s rate limit or wait on slow calls even though the application started normally. A qualifier can prevent an unintended wiring change; it cannot enforce a timeout, cap concurrency, or make the chosen sender thread-safe.

Check wiring in the same configuration combinations you deploy. Exercise the unqualified checkout path and the explicitly qualified SMS path, not just the fact that the context starts. Also check the configuration that deliberately omits SMS: if text receipts are enabled there, the context should fail rather than substitute email. Read the nested cause on a startup error: multiple eligible beans point to ambiguity; no eligible bean points to a missing or mismatched definition.

**Key points**
- Parameter names are useful conventions, but a unique primary can beat them.
- Make a required delivery channel explicit so a missing dependency fails instead of changing behavior.
- Review changes to `@Primary` as application-wide wiring changes within the context.
- Test which implementation runs, not just whether the context starts.

## What @Qualifier and @Primary Are NOT

### Not a Priority for Lists

A `List<ReceiptSender>` asks for multiple beans, not one winner. Spring injects the eligible senders into the list. `@Primary` doesn’t remove the SMS sender or put email first. A qualifier on a collection injection point can restrict membership, but it still expresses a filter, not a request to pick one element. Don’t inject a list and take its first item as a substitute for a declared default.

```java
package com.example.receipts;

import java.util.List;

public final class ReceiptSenderInventory {

    private final List<ReceiptSender> senders;

    public ReceiptSenderInventory(List<ReceiptSender> senders) {
        this.senders = List.copyOf(senders);
    }

    public int size() {
        return senders.size(); // Both senders count if this bean is registered.
    }
}
```

### Not a Per-Order Routing Rule

A qualifier describes the dependency when Spring constructs the object. It doesn’t inspect an order, read customer preferences, or reevaluate the delivery channel on every call. If each order carries its own choice, inject both intended senders and write the decision as ordinary Java. That makes the reason for an SMS send visible in the call path and lets you test it without starting Spring.

```java
package com.example.receipts;

import org.springframework.beans.factory.annotation.Qualifier;

public final class ReceiptRouter {

    private final ReceiptSender emailSender;
    private final ReceiptSender smsSender;

    public ReceiptRouter(
            @Qualifier("emailReceiptSender") ReceiptSender emailSender,
            @Qualifier("sms") ReceiptSender smsSender) {
        this.emailSender = emailSender;
        this.smsSender = smsSender;
    }

    public String send(String orderId, boolean smsRequested) {
        return (smsRequested ? smsSender : emailSender).send(orderId);
    }
}
```

The email qualifier here illustrates matching by bean name. The router explicitly requires email; it doesn’t want whichever sender happens to be primary. If the email bean name is likely to change, give that bean a stable `email` qualifier and use it instead.

### Not A Way to Enable or Disable Beans

`@Primary` doesn’t disable the other senders, and `@Qualifier` doesn’t register a missing sender. A defined, eager singleton can still be built during startup even if no consumer selects it. If a deployment must not create the SMS sender, use configuration that does not register it. Don’t register a sender with invalid credentials and assume that making email primary will prevent the SMS bean from initializing.

```mermaid
flowchart TD
    A["Registered and eligible senders"] -->|"Single dependency"| B["Spring selects one sender"]
    A -->|"List dependency"| C["Spring supplies all matches"]
    B -->|"Router receives two dependencies"| D["Router chooses per order"]
```

1. **Registered and eligible senders** are the beans already defined and allowed at a given injection point. Neither selection annotation makes an unregistered sender appear.
2. For a **Single dependency**, **Spring selects one sender**, using the injection point’s restrictions and applicable preferences.
3. For a **List dependency**, **Spring supplies all matches**. Choosing one primary for another consumer does not remove a sender from this list.
4. When **Router receives two dependencies**, Spring resolves each constructor parameter separately. Once constructed, **Router chooses per order** using application logic, not an annotation lookup.

**Key points**
- `@Primary` is a preference for a single dependency, not a rule for ordering a collection.
- Use application logic for decisions that depend on each receipt.
- Decide which beans exist separately from deciding which eligible bean a consumer receives.

## Putting It All Together

Start with what the consumer promises. Checkout promises to use the application’s default receipt channel. The text-receipt service promises to use SMS. Both need a `ReceiptSender`, but agreeing on the Java type does not mean they have the same delivery requirement.

```mermaid
flowchart TD
    A["Consumer needs a ReceiptSender"] --> B["State the consumer requirement"]
    B -->|"Accept the application default"| C["Leave the parameter unqualified"]
    C --> D["Prefer email with Primary"]
    B -->|"Require the SMS channel"| E["Qualify the parameter as sms"]
    E --> F["Match the SMS bean or fail"]
```

1. **Consumer needs a ReceiptSender** establishes the type shared by both use cases. **State the consumer requirement** asks whether this consumer accepts the application default or requires a particular channel.
2. For **Accept the application default**, **Leave the parameter unqualified**. **Prefer email with Primary** records the default once in bean configuration, so checkout does not depend on the email implementation.
3. For **Require the SMS channel**, **Qualify the parameter as sms**. **Match the SMS bean or fail** makes the dependency explicit: with this configuration, Spring either supplies the matching SMS sender or reports the missing requirement during startup.

When you encounter an ambiguity error, find the constructor named in the failure and write down its declared type. List the bean names that can supply it. Check the constructor’s qualifier, then look for a primary among the remaining candidates. If the wiring works only because a parameter or field name happens to match, decide whether the convention is sufficient or whether the consumer actually has a requirement worth naming.

When you add a second implementation, don’t automatically make it primary just to get the application running. If only one service needs the new implementation, qualify that service’s dependency. If the application has a genuine default, declare it once with `@Primary`. And if every caller needs to choose per order, keep the choice in a router and use qualifiers only to wire its inputs.

**Key points**
- Read injection from the type outward: required type, qualifier restrictions, then selection among eligible beans.
- Use `@Primary` for a shared default and `@Qualifier` for an explicit consumer requirement.
- Don’t let a parameter rename or a newly added sender silently decide a delivery policy.
