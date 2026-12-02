# SpEL: Spring Expression Language

Your order service publishes an event every time it accepts an order. An event is a notification that something happened. This one carries an `OrderPlaced` object with an order ID, a paid flag, and a region.

The EU warehouse listens for those events. A listener is a method Spring calls when a matching event arrives. The warehouse only wants paid EU orders, so the first version of the method checks both fields and returns early for everything else.

When you review the method, you have to read past the eligibility checks to find out what it actually does. And when you put a breakpoint on its first line, it stops for unpaid orders and orders in other regions. Spring knows which kind of event to deliver, but the method body still decides whether to do any work.

You move the two checks into the listener annotation. Spring still receives all three orders, but it calls the warehouse method only for the paid EU order. The condition says when to call the method; the body says what to do when called.

**Spring Expression Language (SpEL) is a language that evaluates text against Java objects and variables to produce a value, such as a Boolean decision about whether to call a listener.**

## Start With the Decision

The warehouse needs a yes-or-no answer: is the order paid, and is its region `EU`? That is a good fit for a *predicate*, an expression whose result is true or false. The decision needs two values already present on the event. It does not need a database lookup, an HTTP request, or a change to the order.

```mermaid
flowchart TD
    Order["OrderPlaced"]
    Paid{"Paid?"}
    Region{"Region is EU?"}
    Call["Call warehouse listener"]
    Skip["Skip warehouse listener"]
    Order --> Paid
    Paid -->|"No"| Skip
    Paid -->|"Yes"| Region
    Region -->|"No"| Skip
    Region -->|"Yes"| Call
```
1. `OrderPlaced` supplies the facts for `Paid?`; Spring does not need to fetch another object.
2. `Paid?` sends an unpaid order to `Skip warehouse listener`. There is no reason to read the region.
3. `Paid?` sends a paid order to `Region is EU?`, because payment alone does not make the order eligible.
4. `Region is EU?` sends orders in other regions to `Skip warehouse listener`.
5. `Region is EU?` sends a paid EU order to `Call warehouse listener`. Both checks passed.

Give the event ordinary Java getters. In SpEL, `paid` is a property name, not a method call you have to spell out as `isPaid()`. Likewise, `region` can be read through `getRegion()`.

```java
package com.example.orders;

import java.util.Objects;

public final class OrderPlaced {
    private final String orderId;
    private final boolean paid;
    private final String region;

    public OrderPlaced(String orderId, boolean paid, String region) {
        this.orderId = Objects.requireNonNull(orderId, "orderId");
        this.paid = paid;
        this.region = Objects.requireNonNull(region, "region");
    }

    public String getOrderId() {
        return orderId;
    }

    public boolean isPaid() {
        return paid;
    }

    public String getRegion() {
        return region;
    }
}
```

If the order itself is the starting object, the expression is `paid && region == 'EU'`. Single quotes delimit the string literal. `==` compares the two string values, and `&&` short-circuits: if the left side is false, SpEL does not evaluate the right side. Neither comparison normalizes case or strips spaces. If your input accepts `eu` or `EU `, decide where to normalize it instead of expecting the expression to do so.

The starting object is called the *root object*. An unqualified property such as `paid` is read from that root at the start of the expression. An *evaluation context* supplies the rules and names available during evaluation: how SpEL reads a property, what a named variable means, and which other operations are allowed. The expression text alone does not tell you what the root is. The API or annotation that evaluates it makes that choice.

Parsing and evaluation are separate. Parsing turns the text into a tree of operations. Evaluation walks that tree against actual data. The same tree can return true for one order and false for the next. That separation explains both why Spring can reuse a parsed condition and why a spelling error in a property can survive parsing.

**Key points**
- Use a predicate for a small decision based on facts you already have.
- Unqualified property names start at the root object, which the caller chooses.
- Parsing checks expression syntax; evaluation reads values and produces a result.

## Filter an Order Event

`@EventListener` has a `condition` attribute that takes a raw SpEL expression. Spring supplies the method arguments as variables. `#a0` means argument zero, the first argument; the `#` marks it as a variable reference. In this method, `#a0` is the `OrderPlaced` object, so `#a0.paid` means “read the `paid` property from the order.”

```java
package com.example.orders;

import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

@Component
public class WarehouseListener {
    @EventListener(condition = "#a0.paid && #a0.region == 'EU'") // #a0 is the order argument.
    public void onOrderPlaced(OrderPlaced order) {
        System.out.println("warehouse received " + order.getOrderId());
    }
}
```

The method parameter and the condition do different jobs. `OrderPlaced` identifies the kind of event this method accepts. The expression narrows that set to events with the right values. Do not put a type test in the condition just to repeat what the method signature already says.

You can also refer to the first argument as `#p0` or `#root.args[0]`. A name such as `#order` is more readable, but it works only when Spring can discover the parameter name. For Java reflection to expose parameter names, compile with `-parameters`. The positional aliases work without that metadata, which is why this example uses `#a0`.

Use a Spring Boot `ApplicationRunner` to publish the samples. A runner is a callback Boot invokes after the application context has refreshed. By then the event listener methods have been registered, so the example does not depend on which bean happened to initialize first.

```java
package com.example.orders;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.ApplicationEventPublisher;

@SpringBootApplication
public class OrderApplication implements ApplicationRunner {
    private final ApplicationEventPublisher events;

    public OrderApplication(ApplicationEventPublisher events) {
        this.events = events;
    }

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }

    @Override
    public void run(ApplicationArguments arguments) {
        events.publishEvent(new OrderPlaced("ORD-101", true, "EU"));
        events.publishEvent(new OrderPlaced("ORD-102", false, "EU"));
        events.publishEvent(new OrderPlaced("ORD-103", true, "NA"));
    }
}
```

```mermaid
flowchart TD
    Runner["OrderApplication runner"]
    First["ORD-101 paid EU"]
    Second["ORD-102 unpaid EU"]
    Third["ORD-103 paid NA"]
    Warehouse["WarehouseListener"]
    Skip["No warehouse call"]
    Runner --> First
    Runner --> Second
    Runner --> Third
    First --> Warehouse
    Second --> Skip
    Third --> Skip
```
1. The `OrderApplication runner` publishes `ORD-101 paid EU`. Both checks pass, so Spring calls `WarehouseListener`.
2. The `OrderApplication runner` next publishes `ORD-102 unpaid EU`. The payment check fails, so there is `No warehouse call` even though the order is in the EU.
3. The `OrderApplication runner` then publishes `ORD-103 paid NA`. The payment check passes, but the region check fails, so there is `No warehouse call`.

The runner publishes an ordinary Java object. You do not have to make the domain event extend a Spring class. That keeps `OrderPlaced` usable in tests and in code that does not know how the event is delivered.

**Key points**
- The parameter type selects candidate events; the condition decides whether to invoke the method.
- `#a0` refers to the first listener argument without relying on parameter names in the class file.
- Pass raw expression text to `@EventListener(condition = ...)`, without `#{...}`.

## Under the Hood

There are two paths to follow. During startup, Spring turns the annotated method into a registered listener. During publication, that listener resolves the method arguments and evaluates the condition. The first path discovers *what could be called*. The second decides *whether to call it for this event*.

### Startup: Register a Listener for the Method

The annotation does not intercept calls to `onOrderPlaced`. Instead, `EventListenerMethodProcessor` finds the method and registers an adapter. An adapter is an object that presents the method through Spring’s event listener interface, so the event multicaster can deliver an event without knowing the warehouse method’s signature.

```mermaid
sequenceDiagram
    participant BF as Bean factory
    participant Proc as Event processor
    participant LF as Listener factory
    participant Ctx as Context
    BF->>Proc: afterSingletonsInstantiated
    Proc->>Proc: Find annotated methods
    Proc->>LF: createApplicationListener
    LF-->>Proc: Return method adapter
    Proc->>Ctx: Register method adapter
```
1. The `Bean factory` calls `afterSingletonsInstantiated` on the `Event processor` at the end of regular singleton pre-instantiation.
2. The `Event processor` finds the `@EventListener` method on `WarehouseListener` and identifies the invocable method. It does not call it or evaluate its condition.
3. The `Event processor` asks the applicable `Listener factory` to create a listener for that method.
4. The `Listener factory` returns a method adapter. For this plain `@EventListener`, `DefaultEventListenerFactory` creates an `ApplicationListenerMethodAdapter`.
5. The `Event processor` initializes the adapter with the context and expression evaluator, then registers it with the `Context`. It is now available for event delivery.

The adapter retains metadata such as the bean name, method, declared event type, and condition text. It does not hold an order. Nor does registration prove the condition works: expression parsing for this condition occurs when an eligible event first reaches it. A typo can therefore leave startup looking healthy and fail only when an order arrives.

### Publication: Resolve the Argument, Then Evaluate

`ApplicationEventPublisher` is the interface used by the runner. In this application, `AbstractApplicationContext` implements publication. Since `OrderPlaced` is not an `ApplicationEvent`, the context puts it inside a `PayloadApplicationEvent`. The wrapper lets Spring use its event infrastructure while preserving your Java object as the payload.

A *multicaster* delivers an event to matching listeners in the context. This application uses the default `SimpleApplicationEventMulticaster`.

```mermaid
sequenceDiagram
    participant Ctx as Context
    participant Bus as Multicaster
    participant Ad as Adapter
    participant Eval as Evaluator
    participant WH as Warehouse
    Note over Ctx: Caller publishes OrderPlaced
    Ctx->>Ctx: Wrap OrderPlaced payload
    Ctx->>Bus: Multicast event
    Bus->>Ad: Deliver matching type
    Ad->>Ad: Resolve method arguments
    Ad->>Eval: Evaluate condition
    Eval-->>Ad: Boolean decision
    alt Condition is true
        Ad->>WH: Call onOrderPlaced
    else Condition is false
        Ad->>Ad: Skip method call
    end
```
1. The caller publishes `OrderPlaced` to the `Context`, which wraps it in a `PayloadApplicationEvent`.
2. The `Context` passes that event to the `Multicaster` for delivery.
3. The `Multicaster` delivers the event to the `Adapter` because the event’s payload type matches the declared listener type. This match does not read `paid` or `region`.
4. The `Adapter` resolves the method arguments. For this signature, it unwraps the payload and builds an argument array containing the `OrderPlaced` object.
5. The `Adapter` passes the condition, event, method information, and arguments to the `Evaluator`.
6. The `Evaluator` returns a `Boolean decision` based on this order. An evaluation error is not a false result; it interrupts this path.
7. If `Condition is true`, the `Adapter` obtains the bean from the context and invokes `onOrderPlaced` on `Warehouse`, passing the resolved order.
8. If `Condition is false`, the `Adapter` skips the method call. Nothing in the warehouse method body runs.

With the default multicaster and no task executor configured, all those calls happen on the thread that published the order. The publisher waits for both evaluation and any listener body that runs. The publication interface itself does not promise that every application uses synchronous delivery; this is the behavior of the configuration shown here.

### Inside the Evaluator: A Shared Tree, Per-Call Data

`ApplicationListenerMethodAdapter` processes the delivery in `processEvent`. For a nonblank condition, it delegates to `EventExpressionEvaluator`. The evaluator creates an `EventExpressionRootObject` containing the Spring event and the resolved argument array. In this example, `#root.event` is the `PayloadApplicationEvent` wrapper, while `#root.args[0]` is the order. This is why bare `paid` is wrong here even though it works when you explicitly use an order as the root.

The evaluator uses `MethodBasedEvaluationContext` to expose method arguments. The context can populate `#a0` and `#p0` from the argument array when a variable lookup needs them. It can also expose discoverable parameter names. The arguments belong to this delivery, not to the bean at startup and not to the last event processed by another thread.

`EventExpressionEvaluator` uses `CachedExpressionEvaluator` to look up the expression in a concurrent map. The key combines the annotated element’s identity with the expression text. On a cache miss, `SpelExpressionParser` parses the text into a `SpelExpression`. On a hit, the evaluator reuses that expression. The cache stores neither a previous `OrderPlaced` object as the input for the next call nor a previous Boolean decision.

For the condition in this lesson, the tree contains an `OpAnd` node with a property read on the left and an equality comparison on the right. To evaluate the left side, SpEL resolves `#a0` and uses property access machinery such as `ReflectivePropertyAccessor` to read `isPaid()`. An unpaid order stops evaluation there. For a paid order, SpEL reads `getRegion()` and compares the string with `'EU'`.

The evaluator requests a `Boolean` result from the expression and treats only `Boolean.TRUE` as a match. When it gets true, the adapter’s `doInvoke` path invokes the listener method. The `System.out.println` is therefore evidence of a method call, not evidence that the first condition was parsed afresh.

### See It Yourself

Set a breakpoint in `EventListenerMethodProcessor.afterSingletonsInstantiated` and another in `ApplicationListenerMethodAdapter.processEvent`. Run the application in a debugger. First watch the method adapter get registered, then inspect the wrapper event and resolved argument when `ORD-101` is delivered. The order is a separate object from the wrapper.

Set a breakpoint in `SpelExpressionParser.doParseExpression` and look for the warehouse condition text. Watch it parse on the first delivery that needs the condition. Then stop in `EventExpressionEvaluator.condition` for `ORD-102` and `ORD-103`: their conditions are evaluated, but the same text does not need to be parsed again. A breakpoint in `OrderPlaced.getRegion` is not hit for `ORD-102`; a breakpoint in `WarehouseListener.onOrderPlaced` is hit only for `ORD-101`.

**Key points**
- Startup registers a method adapter; the first eligible delivery can do the parsing.
- The event root contains the wrapper and the arguments. It is not the domain object.
- Spring reuses the parsed expression but evaluates it against fresh arguments.
- In this application, the publisher’s thread pays for evaluation and listener work.

## Keep Evaluation Predictable

Sometimes you need the same decision outside an annotation. Suppose a warehouse preview lets an operator select a region and check whether an order would be accepted. The comparison is the same, but the region is now an input value rather than a literal written by the developer.

Do not build an expression by inserting that value into source text. Even a normal value such as `Côte d'Ivoire` contains an apostrophe that changes how the parser reads the string. Parsing per call also repeats work even though the decision has not changed.

```java
package com.example.orders;

import org.springframework.expression.spel.standard.SpelExpressionParser;
import org.springframework.expression.spel.support.SimpleEvaluationContext;

public final class ConcatenatingRegionRule {
    public boolean matches(OrderPlaced order, String expectedRegion) {
        String source = "paid && region == '" + expectedRegion + "'"; // Input becomes syntax.
        var context = SimpleEvaluationContext.forReadOnlyDataBinding().build();
        return Boolean.TRUE.equals(new SpelExpressionParser()
                .parseExpression(source)
                .getValue(context, order, Boolean.class));
    }
}
```

Parse fixed text once and pass the changing value as a variable. The programmatic example supplies `order` explicitly as the root, so it uses bare `paid` and `region`. There is no listener adapter here to supply `#a0`.

```java
package com.example.orders;

import java.util.Objects;

import org.springframework.expression.Expression;
import org.springframework.expression.spel.standard.SpelExpressionParser;
import org.springframework.expression.spel.support.SimpleEvaluationContext;

public final class RegionRule {
    private static final Expression MATCH_REGION = new SpelExpressionParser()
            .parseExpression("paid && region == #expectedRegion");

    public boolean matches(OrderPlaced order, String expectedRegion) {
        Objects.requireNonNull(order, "order");
        Objects.requireNonNull(expectedRegion, "expectedRegion");

        var context = SimpleEvaluationContext.forReadOnlyDataBinding().build();
        context.setVariable("expectedRegion", expectedRegion); // Bind data, not source text.
        return Boolean.TRUE.equals(MATCH_REGION.getValue(context, order, Boolean.class));
    }
}
```

```mermaid
flowchart LR
    Text["Fixed rule text"]
    Tree["Parsed expression"]
    Input["Selected region"]
    Bind["Per-call variable"]
    Eval["Evaluate against order"]
    Result["Boolean result"]
    Text --> Tree
    Input --> Bind
    Tree --> Eval
    Bind --> Eval
    Eval --> Result
```
1. `Fixed rule text` is parsed into a `Parsed expression` once. It contains a reference to a variable, not a copy of the selected region.
2. Each `Selected region` becomes a `Per-call variable`. An apostrophe remains a character in the value.
3. The `Parsed expression` supplies the operations to `Evaluate against order`. The order is the root, so the evaluator reads its getters.
4. The `Per-call variable` supplies the comparison value to `Evaluate against order`. Setting it for one call does not change another call’s context.
5. `Evaluate against order` produces a `Boolean result` for the current order and selected region.

`SimpleEvaluationContext.forReadOnlyDataBinding()` is enough for these property reads. It does not provide the full expression features of `StandardEvaluationContext`, such as Java type references, constructors, or bean references. Use the narrower context when it fits, but keep expression text under developer control either way. Read-only property access does not make a getter cheap or free of side effects. If a user only needs to select a region, accept a region value, not a rule.

Under load, the difference between a cached parse and a cheap evaluation matters. A condition that reads an in-memory boolean and string does little work. A getter that performs a database query can still make a query for every event that reaches it, even when Spring never calls the listener body. Carry facts on the event when they are already known; if the decision truly needs another lookup, make that dependency and its failure handling visible in Java.

Treat `false` and failure differently. `false` means a valid order did not qualify. An unreadable property or invalid expression means the rule could not make a decision. With the default synchronous multicaster and no error handler, a listener exception can propagate to the publisher and prevent later listeners from running for that publication. Test a paid order as well as an unpaid one: short-circuiting can hide an error on the right side until the first paid order arrives.

**Key points**
- Parse trusted, fixed expressions and bind changing values as data.
- Reuse the parsed expression, not a mutable context containing per-call variables.
- Keep getters cheap and distinguish a false result from a failed evaluation.

## What SpEL Is NOT

### Not a Property Placeholder

A property placeholder asks Spring for a configuration value by key. In `@Value`, `${dispatch.region:EU}` means “read `dispatch.region`, or use `EU` if the key is absent.” An expression embedded in `@Value` uses `#{...}`. For example, `#{2 * 15}` asks Spring to calculate `30` when supplying the constructor argument. The event condition uses neither wrapper because that attribute already expects expression text.

```mermaid
flowchart TD
    Key["Property placeholder"]
    Lookup["Resolve configuration key"]
    Value["Value expression"]
    Compute["Evaluate during injection"]
    Condition["Event condition"]
    Decide["Evaluate for matching event"]
    Key --> Lookup
    Value --> Compute
    Condition --> Decide
```
1. A `Property placeholder` goes to `Resolve configuration key`. Its purpose is lookup, possibly with a default.
2. A `Value expression` goes to `Evaluate during injection`. Its result supplies a value to the bean being created.
3. An `Event condition` goes to `Evaluate for matching event`. Its result governs a method call for one delivery.

For comparison, this separate component takes a configured region and a computed batch size. It is in a different package from the order application and does not change the warehouse condition.

```yaml
dispatch:
  region: "EU"
```

```java
package com.example.dispatch;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public final class DispatchSettings {
    private final String region;
    private final int batchSize;

    public DispatchSettings(
            @Value("${dispatch.region:EU}") String region, // Lookup in configuration.
            @Value("#{2 * 15}") int batchSize) { // Evaluate an expression.
        this.region = region;
        this.batchSize = batchSize;
    }

    public String region() {
        return region;
    }

    public int batchSize() {
        return batchSize;
    }
}
```

Use a property for a value operators should set. Do not make them read an expression to find a batch size that could simply be written as `30`. The calculation here illustrates the syntax difference, not a reason to use SpEL for constants.

### Not Checked by the Java Compiler

The Java compiler sees the condition as a string. It checks that the annotation can take a string, not that the root has a `paid` property. The following class compiles. If you register it as a bean in place of `WarehouseListener`, it fails when an order reaches the condition.

```java
package com.example.orders;

import org.springframework.context.event.EventListener;

public class WrongWarehouseListener {
    @EventListener(condition = "paid && region == 'EU'") // The event root is not the order.
    public void onOrderPlaced(OrderPlaced order) {
        System.out.println("warehouse received " + order.getOrderId());
    }
}
```

The fix is the argument-qualified expression on `WarehouseListener`: `#a0.paid && #a0.region == 'EU'`. In the wrong version, parsing can succeed because `paid` is a valid property name syntactically. Evaluation throws `SpelEvaluationException` because the event root does not expose that property. The same kind of failure can happen if you rename `getRegion()` and forget to update a string expression. Exercise the annotation in a running context, not just in a direct call to the method.

### Not a Workflow Engine

A listener condition makes one decision. It does not reserve inventory, record a rejection reason, or retry a failed reservation. When requirements grow beyond a short gate, put the policy in Java. For example, if each warehouse serves a set of regions, express that decision directly:

```java
package com.example.orders;

import java.util.Set;

public final class WarehousePolicy {
    public boolean accepts(OrderPlaced order, Set<String> servedRegions) {
        return order.isPaid() && servedRegions.contains(order.getRegion());
    }
}
```

An ordinary listener can call this policy, then keep reservation and error handling visible in its method body. You give up filtering before the method call, but the compiler can now follow the getter references, and a test can call the policy without constructing an expression context. That trade is worthwhile when the policy needs multiple branches or must explain why it declined an order.

**Key points**
- `${...}` looks up configuration; `#{...}` embeds an expression where the consumer supports it.
- A Java build does not prove an expression can resolve its variables or properties at runtime.
- Keep workflow and side effects in Java; use SpEL for the small decision at the boundary.

## Putting It All Together

Verify the two uses of SpEL separately. Running the Boot application shows that Spring registers the listener and supplies the right argument to the annotation. A unit test for `RegionRule` shows that the programmatic rule binds an input as data. Passing one check does not imply passing the other: they use different roots and contexts.

```mermaid
flowchart TD
    Run["mvn spring-boot:run"]
    Events["Three order publications"]
    Output["One warehouse line"]
    Test["mvn test"]
    Rule["RegionRuleTest"]
    Match["Payment and region checks"]
    Run --> Events
    Events --> Output
    Test --> Rule
    Rule --> Match
```
1. `mvn spring-boot:run` starts the context and runs the callback that makes `Three order publications`.
2. `Three order publications` produce `One warehouse line`. The other two orders exercise different false branches of the annotation.
3. `mvn test` runs `RegionRuleTest` without starting the Boot context.
4. `RegionRuleTest` verifies `Payment and region checks`: an exact match with an apostrophe in the value, an unpaid order, and a paid order in the wrong region.

Use this `pom.xml` for the example. The base Boot starter is enough; there is no web server, database, or separate expression engine to configure.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>order-expressions</artifactId>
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

Put the order application classes under `src/main/java` in their declared package. Put the following test under `src/test/java` in the same package.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class RegionRuleTest {
    private final RegionRule rule = new RegionRule();

    @Test
    void treatsApostropheAsPartOfTheBoundValue() {
        var order = new OrderPlaced("ORD-104", true, "Côte d'Ivoire");

        assertTrue(rule.matches(order, "Côte d'Ivoire"));
    }

    @Test
    void declinesAnUnpaidOrderEvenWhenTheRegionMatches() {
        assertFalse(rule.matches(new OrderPlaced("ORD-102", false, "EU"), "EU"));
    }

    @Test
    void declinesAPaidOrderInADifferentRegion() {
        assertFalse(rule.matches(new OrderPlaced("ORD-103", true, "NA"), "EU"));
    }
}
```

With Java 25 and Maven 3.9 or later, run:

```bash
mvn test
mvn spring-boot:run
```

Among Boot’s startup logs, the runner produces exactly one warehouse receipt:

```text
warehouse received ORD-101
```

When you review a new condition, ask three questions: What is the root? Where do the other values come from? What work does each property read perform? For this listener, the answers are the event wrapper and argument array, the `#a0` argument, and two in-memory getter calls. If you cannot make the answers that concrete, a named Java policy is usually easier to reason about and test.

**Key points**
- Verify annotation binding in a running context and programmatic binding with focused tests.
- Exercise the true branch and each reason to return false.
- Use SpEL when the root, input values, and cost of evaluation are easy to explain.
