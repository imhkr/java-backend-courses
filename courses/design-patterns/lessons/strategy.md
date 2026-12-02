# Strategy

At checkout, a customer chooses standard delivery, express delivery, or pickup. The checkout service calculates the price and returns it with the order total. When standard delivery is the only option, a few lines of arithmetic in the service are enough.

Then express delivery adds a weight surcharge, and standard delivery becomes free for baskets worth at least $75. Pickup still costs nothing. The service now has three sets of pricing rules mixed into the code that coordinates checkout. A change to one rule means reading the others to make sure you have not changed when they run.

A `switch` makes the three choices visible, but it does not have to contain the calculations. The checkout service can select a pricing rule, give it the basket facts, and use the amount it returns. Each rule can then be tested without constructing a checkout service or starting Spring.

After that change, checkout still owns the decision about which delivery option to honor. Standard delivery owns its free-shipping threshold, express owns its weight surcharge, and pickup owns its zero price. The customer sees the same quote; the developer has a smaller place to look when that quote is wrong.

**Strategy is a design pattern that puts interchangeable algorithms behind one contract so a caller can choose a behavior without owning its implementation.**

## Separate Selection From Calculation

An algorithm is a procedure that turns inputs into a result. Here, each algorithm receives the same basket facts and returns a delivery fee. A contract is the agreement that makes those algorithms interchangeable: the input is a nonnegative basket subtotal and a positive total weight, and the output is a nonnegative fee. The subtotal and fee are both expressed in US cents.

There are two decisions, and they change for different reasons. **Selection** answers, “Which delivery option did the customer choose?” **Calculation** answers, “What does that option cost for this basket?” Adding a surcharge changes a calculation. Deciding that pickup is unavailable for a particular store changes which choices checkout may accept. Putting both decisions in the same conditional makes it harder to tell which kind of change you are making.

```mermaid
flowchart LR
    Choice["Delivery choice"] --> Selector["Selector"]
    Facts["Basket facts"] --> FeeRule["Selected fee rule"]
    Selector --> FeeRule
    FeeRule --> Amount["Fee in cents"]
```

1. **Delivery choice** supplies the requested option to the **Selector**. It does not supply the rules or an amount.
2. **Basket facts** supply the subtotal and weight to the **Selected fee rule**. Those facts are the same regardless of the chosen option.
3. The **Selector** identifies the **Selected fee rule**. A request runs one rule; it does not ask every rule to calculate a price.
4. The **Selected fee rule** returns a **Fee in cents**. Checkout can display or combine that amount without knowing how the rule calculated it.

A conditional is not a design error. If all three options are fixed prices and unlikely to change independently, a short `switch` is easier to follow than three separate classes. Here is a less useful boundary once the pricing policies start to grow: the `switch` both selects and calculates.

```java
package com.example.delivery;

public final class InlineDeliveryQuotes {

    public long quote(DeliveryMethod method, DeliveryQuoteInput input) {
        return switch (method) {
            // Each case both selects a policy and implements it.
            case STANDARD -> input.basketSubtotalCents() >= 7_500 ? 0 : 599;
            case EXPRESS -> 1_299L
                    + 200L * ((input.totalWeightGrams() - 1L) / 1_000);
            case PICKUP -> 0;
        };
    }
}
```

There is a useful intermediate step: keep the `switch` and move its expressions into named methods. Stop there if one class still tells the whole story clearly. Use separate strategy objects when the rules develop independently, need different collaborators, or must be selected by more than one caller. The benefit comes from the boundary, not from removing the word `switch`.

Keep the input focused on what the algorithms need. Giving every delivery rule an entire checkout request invites one rule to consult customer preferences, another to inspect payment data, and a third to depend on request-specific state. With subtotal and weight as the complete input, a reader can explain a price using two numbers and the selected method.

**Key points**
- Selection chooses an algorithm; calculation applies it to the input.
- Interchangeable rules need a shared meaning for their inputs and output, not just matching Java types.
- Keep a small conditional when it is clearer than a set of strategy objects.

## Build a Delivery Quote Service

The example uses three kinds of types: values that describe the quote, rules that calculate fees, and a service that selects a rule. Treat each public top-level type as its own Java source file. The pricing code is ordinary Java; Spring is used only to assemble it.

```mermaid
flowchart LR
    Config["DeliveryPricingConfiguration"] --> Rules["Three fee rules"]
    Config --> Service["DeliveryQuoteService"]
    Rules -->|"Passed to constructor"| Service
    Service -->|"Builds and owns"| Index["EnumMap index"]
```

1. `DeliveryPricingConfiguration` constructs **Three fee rules**. Their constructors take no arguments because these particular formulas have no external collaborators.
2. `DeliveryPricingConfiguration` creates `DeliveryQuoteService`, passing the rules into its constructor rather than making the service look them up from Spring.
3. **Three fee rules** each contribute a delivery method and a rule instance to the **EnumMap index**. An index is a lookup structure; this one uses enum constants as keys.
4. `DeliveryQuoteService` owns the **EnumMap index** and uses it to select a rule. It checks the index during construction, before the first quote can arrive.

Start with the vocabulary checkout accepts. An enum is a Java type with a fixed set of named values. Here the enum is a deliberate product boundary: adding a fourth delivery method is a change to the product, not something an arbitrary bean can do at runtime.

```java
package com.example.delivery;

public enum DeliveryMethod {
    STANDARD,
    EXPRESS,
    PICKUP
}
```

A record is a Java type that declares its data components in its header. These components are primitive values, so the input cannot change after construction. The constructor rejects invalid facts once instead of asking every rule to repeat the same checks. Even pickup receives a positive basket weight: this input describes a physical basket, not how far it ships.

```java
package com.example.delivery;

public record DeliveryQuoteInput(long basketSubtotalCents, int totalWeightGrams) {

    public DeliveryQuoteInput {
        if (basketSubtotalCents < 0) {
            throw new IllegalArgumentException("Basket subtotal must not be negative");
        }
        if (totalWeightGrams <= 0) {
            throw new IllegalArgumentException("Basket weight must be positive");
        }
    }
}
```

The strategy interface separates registration from calculation. `method()` identifies the option a rule serves; `feeInCents()` calculates the fee. The service calls `method()` when it builds the index, not on each quote. An implementation must report a stable method and must not modify the input.

```java
package com.example.delivery;

public interface DeliveryFeeStrategy {

    DeliveryMethod method();

    long feeInCents(DeliveryQuoteInput input);
}
```

Standard delivery costs $5.99 below a $75.00 subtotal and is free starting at exactly $75.00. The number is a pricing rule, not a detail checkout needs to know.

```java
package com.example.delivery;

public final class StandardDeliveryFee implements DeliveryFeeStrategy {

    private static final long FREE_DELIVERY_THRESHOLD_CENTS = 7_500;
    private static final long BASE_FEE_CENTS = 599;

    @Override
    public DeliveryMethod method() {
        return DeliveryMethod.STANDARD;
    }

    @Override
    public long feeInCents(DeliveryQuoteInput input) {
        return input.basketSubtotalCents() >= FREE_DELIVERY_THRESHOLD_CENTS
                ? 0 : BASE_FEE_CENTS;
    }
}
```

Express costs $12.99 for the first kilogram and $2.00 for each additional kilogram or part of one. With a positive weight, subtracting one gram before integer division puts 1,000 grams in the first band and 1,001 grams in the second. A 2,400-gram basket occupies three bands, of which two incur a surcharge: `1_299 + 2 * 200 = 1_699` cents.

```java
package com.example.delivery;

public final class ExpressDeliveryFee implements DeliveryFeeStrategy {

    private static final long BASE_FEE_CENTS = 1_299;
    private static final long EXTRA_KILOGRAM_FEE_CENTS = 200;

    @Override
    public DeliveryMethod method() {
        return DeliveryMethod.EXPRESS;
    }

    @Override
    public long feeInCents(DeliveryQuoteInput input) {
        // Subtract one gram so exact kilograms stay in their current band.
        long additionalBands = (input.totalWeightGrams() - 1L) / 1_000;
        return BASE_FEE_CENTS + additionalBands * EXTRA_KILOGRAM_FEE_CENTS;
    }
}
```

Pickup is a rule in its own right. Returning zero here avoids an exception in the checkout flow such as “if pickup, skip calculating the fee.” Free pickup and free standard delivery produce the same amount, but they reach it for different reasons.

```java
package com.example.delivery;

public final class PickupDeliveryFee implements DeliveryFeeStrategy {

    @Override
    public DeliveryMethod method() {
        return DeliveryMethod.PICKUP;
    }

    @Override
    public long feeInCents(DeliveryQuoteInput input) {
        return 0;
    }
}
```

The service uses constructor injection: callers supply its dependencies when they create it. It copies those dependencies into its own `EnumMap`, rejects duplicate registrations, then checks that every delivery method has a rule. The field is private and the service never modifies the map after construction. It does not retain the caller’s list.

```java
package com.example.delivery;

import java.util.EnumMap;
import java.util.List;
import java.util.Objects;

public final class DeliveryQuoteService {

    private final EnumMap<DeliveryMethod, DeliveryFeeStrategy> strategiesByMethod;

    public DeliveryQuoteService(List<DeliveryFeeStrategy> strategies) {
        var index = new EnumMap<DeliveryMethod, DeliveryFeeStrategy>(DeliveryMethod.class);

        for (DeliveryFeeStrategy strategy : strategies) {
            DeliveryMethod method = Objects.requireNonNull(strategy.method(), "strategy method");
            if (index.putIfAbsent(method, strategy) != null) {
                throw new IllegalArgumentException("Duplicate delivery strategy: " + method);
            }
        }

        for (DeliveryMethod method : DeliveryMethod.values()) {
            if (!index.containsKey(method)) {
                throw new IllegalArgumentException("Missing delivery strategy: " + method);
            }
        }

        this.strategiesByMethod = index;
    }

    public long quote(DeliveryMethod method, DeliveryQuoteInput input) {
        DeliveryFeeStrategy strategy =
                strategiesByMethod.get(Objects.requireNonNull(method, "delivery method"));
        return strategy.feeInCents(Objects.requireNonNull(input, "quote input"));
    }
}
```

This service intentionally assumes every declared method is supported by the deployment. A method can still be unavailable to an individual customer; the caller must check eligibility before requesting a fee. Deployments that intentionally support different sets of methods need a different completeness check, against the configured supported set rather than the entire enum.

In Spring, a bean is an object managed by the container. Register one service bean and construct the rules inside that bean definition. Spring does not need to manage each rule separately: these three have neither injected dependencies nor a container-managed lifecycle. Place the configuration under the application’s component-scan root, or import it explicitly.

```java
package com.example.delivery;

import java.util.List;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration(proxyBeanMethods = false)
public class DeliveryPricingConfiguration {

    @Bean
    public DeliveryQuoteService deliveryQuoteService() {
        return new DeliveryQuoteService(List.of(
                new StandardDeliveryFee(),
                new ExpressDeliveryFee(),
                new PickupDeliveryFee()));
    }
}
```

If a rule later needs an injected collaborator, such as a locally loaded rate catalog, you can register that rule as its own bean and pass it into the service at assembly time. The strategy pattern does not prescribe whether rules are beans. Make that decision based on how each object gets its dependencies and who owns its lifecycle.

**Key points**
- Use a narrow strategy interface and put units in names such as `feeInCents`.
- Reject duplicates and missing required rules when the service is constructed.
- Assemble rules at the application boundary; keep calculation independent of Spring.

## Under the Hood

There are three moments worth distinguishing: compilation, application startup, and the quote call itself. Compilation checks that each concrete rule implements the interface. Startup builds the lookup once. At runtime, the selected receiver object determines which implementation runs. None of these steps requires Spring to decide what express delivery costs.

### What Gets Built at Startup

Spring processes `DeliveryPricingConfiguration` and registers a bean definition for the `@Bean` method. A bean definition is a recipe for creating an object, not the object itself. During normal non-lazy singleton initialization, the bean factory invokes `deliveryQuoteService()`. The method constructs three rule objects, groups them in a list, and calls the service constructor. A singleton here means one managed service instance for that bean definition in its container, not one service instance across every server.

The constructor creates an `EnumMap`. In Java 25, that map uses an array for values, indexed by the enum constant’s ordinal, its position in the enum declaration. A lookup by `EXPRESS` resolves to the array slot for that constant. That position is an internal storage detail: do not put enum ordinals into a database or send them over an API as product identifiers.

Only after the constructor checks every registration does the factory method return the service for Spring to manage. If two rules register `EXPRESS`, the constructor throws. Under normal eager initialization, Spring bean creation fails and the application does not start with an ambiguous pricing configuration. If you enable lazy initialization, bean creation and this check can move to the first use; do not count on a startup check in that configuration without arranging eager creation.

### What Runs for a Quote

```mermaid
sequenceDiagram
    participant Caller as Checkout
    participant Service as Quote service
    participant Index as EnumMap
    participant Express as Express rule
    Caller->>Service: Quote EXPRESS at 2400 g
    Service->>Index: Get EXPRESS
    Index-->>Service: Express rule reference
    Service->>Express: Calculate fee
    Express-->>Service: 1699 cents
    Service-->>Caller: 1699 cents
```

1. **Checkout** calls **Quote service** with `EXPRESS` and a `DeliveryQuoteInput` for a 2,400-gram basket. The call uses a Java enum and record, not the original text from an HTTP request.
2. **Quote service** rejects a null method argument, then asks **EnumMap** for the entry keyed by `EXPRESS`. The constructor already verified that every delivery method has an entry. Neither check validates customer eligibility.
3. **EnumMap** returns the **Express rule** reference already stored at construction. It does not create a rule or ask the Spring container for one.
4. **Quote service** checks the input for null and calls `feeInCents` on the **Express rule** through the `DeliveryFeeStrategy` interface.
5. **Express rule** calculates two additional weight bands and returns **1,699 cents** to **Quote service**. Standard and pickup do not execute.
6. **Quote service** returns **1,699 cents** to **Checkout** without adjusting it. Checkout can use that amount without knowing which fee formula produced it.

The compiler knows the variable `strategy` has type `DeliveryFeeStrategy`. A normal Java 25 `javac` build emits the JVM instruction `invokeinterface` for `strategy.feeInCents(...)`. The instruction references the interface method; the JVM runs the implementation for the actual receiver, which is an `ExpressDeliveryFee` object in this example. Checkout chooses which delivery method to honor. The map retrieves the rule object registered for that method, and interface dispatch selects the implementation to execute on that object.

The runtime compiler may inline an interface call, meaning it can put a target method’s work directly into the compiled caller when runtime evidence supports that optimization. Inlining is not guaranteed. It does not change the contract or make a database call or a network request inside a rule any cheaper.

All six calls and returns in the diagram happen synchronously on the calling thread. There is no new thread, task queue, transaction, or proxy in this example. Multiple checkout threads can use the same service because the map is only read after construction and the rules do not keep mutable per-request data. Each invocation gets its own inputs and local calculation variables.

### See It Yourself

Set breakpoints in the `DeliveryQuoteService` constructor and in `ExpressDeliveryFee.feeInCents`. Start the application and look at the three entries in `strategiesByMethod` when construction finishes. Then call `quote(EXPRESS, ...)` for a 2,400-gram basket and step into the chosen rule. The service constructor does not run again, and the rule returns `1699`. You can also follow that request path by running the focused test in the final section.

For a Maven build, inspect the compiled class after compiling. `javap` is the JDK’s class-file disassembler: it displays the instructions written into the class file, not the optimized machine code generated while the application runs. Look for the call to `EnumMap.get` followed later by `invokeinterface` for `DeliveryFeeStrategy.feeInCents`.

```bash
mvn compile
javap -c -classpath target/classes com.example.delivery.DeliveryQuoteService
```

**Key points**
- Bean creation builds the index once; quote calls reuse its stored references.
- The enum lookup selects an object; JVM interface dispatch selects its concrete method.
- The strategy call runs on the caller’s thread unless you explicitly introduce a different execution model.

## Keep Quotes Correct Under Load

The main concurrency risk is not two threads looking up the same key. It is two threads calling the same rule object while that object writes fields that hold request data. A field that looks convenient during development can leak one customer’s facts into another customer’s quote.

```mermaid
sequenceDiagram
    participant First as Request A
    participant Rule as Shared rule
    participant Second as Request B
    First->>Rule: feeInCents with subtotal 7499 cents
    Note over Rule: A writes 7499 to the shared field
    Second->>Rule: feeInCents with subtotal 7500 cents
    Note over Rule: B overwrites the shared field with 7500
    Note over Rule: A reads 7500 from the shared field
    Rule-->>First: Returns 0 cents
```

1. **Request A** calls the **Shared rule**, which stores A’s `7499`-cent subtotal in a field.
2. **Request B** calls the same **Shared rule** before A finishes and overwrites the field with `7500` cents.
3. **Request A** resumes and reaches the subtotal read in the **Shared rule**. It needs its original subtotal to decide whether delivery is free.
4. In this possible interleaving, the **Shared rule** reads `7500` cents while handling **Request A**. The read is part of A’s invocation, but the value came from B.
5. The **Shared rule** returns `0` cents to **Request A**, whose fee should have been `599` cents. The diagram shows one possible result of the race, not a guaranteed execution order.

Here is the mistake in code. Registering this rule *instead of* `StandardDeliveryFee` passes the service’s registration checks. Those checks establish which rule is selected, not whether the implementation is safe to share.

```java
package com.example.delivery;

public final class SharedSubtotalDeliveryFee implements DeliveryFeeStrategy {

    private long lastSubtotalCents;

    @Override
    public DeliveryMethod method() {
        return DeliveryMethod.STANDARD;
    }

    @Override
    public long feeInCents(DeliveryQuoteInput input) {
        lastSubtotalCents = input.basketSubtotalCents(); // Another request can overwrite it.
        return lastSubtotalCents >= 7_500 ? 0 : 599;
    }
}
```

The fix is to remove the shared request state. A local variable or a direct read from the immutable input is enough. Making the field `volatile` would improve visibility of writes, but it would not tie the write and the read to the same request. Synchronizing the entire method would prevent the interleaving by serializing quotes through the rule. Neither is needed when the value can stay local.

```java
package com.example.delivery;

public final class LocalSubtotalDeliveryFee implements DeliveryFeeStrategy {

    @Override
    public DeliveryMethod method() {
        return DeliveryMethod.STANDARD;
    }

    @Override
    public long feeInCents(DeliveryQuoteInput input) {
        long subtotalCents = input.basketSubtotalCents(); // Local to this invocation.
        return subtotalCents >= 7_500 ? 0 : 599;
    }
}
```

Another failure mode is a silent fallback. If checkout cannot parse a delivery choice, it should not quote standard delivery just because standard is easy to calculate. An unrecognized request value, a recognized method unavailable for this basket, and a missing registration are three different failures. At the HTTP boundary, the first is invalid input, the second is a business rejection, and the third is an application configuration error for this service. Returning a plausible price hides the difference and can quote a service the customer never selected.

The current rules only do arithmetic. If an express rule begins calling a carrier over the network, the interface still returns a `long`, but the call now has a very different operational cost. A synchronous remote call keeps the checkout request waiting. When the carrier slows down, more requests can remain in flight, consuming connections and other resources even if the application uses virtual threads. Adding retries without a total time budget can make the backlog worse.

Keep that change visible. If checkout can work from a rate snapshot, a snapshot is a fixed set of rates for a particular version or time; load it separately and pass the relevant facts into the calculation. If an authoritative live quote is required, make the dependency and failure behavior explicit. Give it a time budget and a bound on concurrent calls, record latency and failures by delivery method, and define what the customer sees when a quote cannot be obtained. Do not convert a timeout to a zero fee.

**Key points**
- Keep request data in method arguments and local variables, not fields on shared rules.
- Distinguish invalid input, unavailable options, and missing configuration.
- If a strategy starts doing remote I/O, revisit the call’s time budget and failure contract.

## What Strategy Is NOT

```mermaid
flowchart TD
    Need["What must vary"]
    Need -->|"Calculation"| Strategy["Strategy encapsulates a rule"]
    Need -->|"Construction"| Factory["Factory creates an object"]
    Need -->|"Lifecycle behavior"| State["State follows lifecycle"]
    Need -->|"One fixed formula"| Method["Method performs the calculation"]
```

1. **What must vary** is the diagnostic question. Start with the change you expect, not the class structure you want.
2. If the **Calculation** varies, **Strategy encapsulates a rule**, and the caller's selection mechanism picks which rule runs: the same kind of input is evaluated with one of several alternative algorithms.
3. If **Construction** varies, a **Factory creates an object**. The question is how to obtain an instance, not how to calculate a fee with it.
4. If **Lifecycle behavior** varies, **State follows lifecycle**. An object’s current condition determines what it can do and which transitions are allowed.
5. If there is **One fixed formula**, a **Method performs the calculation**. There is no choice worth representing as a set of interchangeable objects.

### Not a Factory

A factory encapsulates object creation. In this example, `deliveryQuoteService()` creates the service and its rules; on a quote call, the service selects an instance that already exists. You could use a factory to construct strategies if construction became complicated, but that is a separate decision. Creating three new rules for each request would not make their algorithms any more interchangeable.

### Not State

State describes behavior that changes as an object progresses through a lifecycle. An order might allow cancellation while awaiting fulfillment but reject it after dispatch. The order’s current condition governs that behavior. `EXPRESS`, by contrast, does not describe where the order is in its lifecycle. It chooses a pricing formula. Calling the express rule does not advance the order to another state.

### Not an Interface for Every Formula

If one fee applies everywhere, a named method is enough. If the only differences are fixed numeric values, a lookup table of prices may express the design better than one class per value. Introduce interchangeable strategies when the behavior varies, not merely because the inputs or configuration values differ. Extra classes cost navigation time, registration code, and tests for how the pieces fit together.

**Key points**
- A factory answers how an object is created; a strategy answers which algorithm runs.
- State follows an object’s lifecycle; this strategy follows the requested delivery method.
- Use fewer abstractions when a method or data table expresses the variation directly.

## Putting It All Together

Start with a test that answers a product question: does the same basket get the right price for all three choices? Then test the exact points where a rule changes behavior. Finally, test assembly failures, because a correct express formula does not help if it is registered under the wrong key or never wired into checkout.

```mermaid
flowchart LR
    Basket["7499 cents and 2400 g"] --> Standard["STANDARD costs 599 cents"]
    Basket --> Express["EXPRESS costs 1699 cents"]
    Basket --> Pickup["PICKUP costs 0 cents"]
    Standard --> Verify["Assert each quote"]
    Express --> Verify
    Pickup --> Verify
```

1. **7499 cents and 2400 g** is one basket passed to the service in three separate calls. Only the delivery method changes.
2. **STANDARD costs 599 cents** because the subtotal is one cent below the free-delivery threshold.
3. **EXPRESS costs 1699 cents** because the basket occupies two weight bands beyond the first kilogram, adding 400 cents to the 1,299-cent base fee.
4. **PICKUP costs 0 cents** because pickup charges no delivery fee, independent of subtotal and weight.
5. **Assert each quote** checks the three results separately. The test verifies selection as well as the fee returned for the selected option.

These JUnit tests run without a Spring application context. The first calls the actual configuration method directly, so it exercises the example’s rule list and selection together. It does not prove that component scanning finds the configuration in your application. The remaining tests isolate a formula’s boundary conditions and the service’s assembly checks.

```java
package com.example.delivery;

import java.util.List;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class DeliveryQuoteServiceTest {

    @Test
    void selectsTheRequestedRuleForTheSameBasket() {
        var service = new DeliveryPricingConfiguration().deliveryQuoteService();
        var input = new DeliveryQuoteInput(7_499, 2_400);

        assertEquals(599L, service.quote(DeliveryMethod.STANDARD, input));
        assertEquals(1_699L, service.quote(DeliveryMethod.EXPRESS, input));
        assertEquals(0L, service.quote(DeliveryMethod.PICKUP, input));
    }

    @Test
    void standardDeliveryIsFreeStartingAtTheThreshold() {
        var rule = new StandardDeliveryFee();

        assertEquals(599L, rule.feeInCents(new DeliveryQuoteInput(7_499, 1_000)));
        assertEquals(0L, rule.feeInCents(new DeliveryQuoteInput(7_500, 1_000)));
    }

    @Test
    void expressChargesForEachStartedKilogramAfterTheFirst() {
        var rule = new ExpressDeliveryFee();

        assertEquals(1_299L, rule.feeInCents(new DeliveryQuoteInput(7_499, 1_000)));
        assertEquals(1_499L, rule.feeInCents(new DeliveryQuoteInput(7_499, 1_001)));
        assertEquals(1_499L, rule.feeInCents(new DeliveryQuoteInput(7_499, 2_000)));
        assertEquals(1_699L, rule.feeInCents(new DeliveryQuoteInput(7_499, 2_001)));
    }

    @Test
    void rejectsDuplicateRegistrations() {
        var strategies = List.<DeliveryFeeStrategy>of(
                new StandardDeliveryFee(),
                new StandardDeliveryFee(),
                new ExpressDeliveryFee(),
                new PickupDeliveryFee());

        var failure = assertThrows(
                IllegalArgumentException.class, () -> new DeliveryQuoteService(strategies));

        assertEquals("Duplicate delivery strategy: STANDARD", failure.getMessage());
    }

    @Test
    void rejectsIncompleteRegistrations() {
        var strategies = List.<DeliveryFeeStrategy>of(
                new StandardDeliveryFee(), new PickupDeliveryFee());

        var failure = assertThrows(
                IllegalArgumentException.class, () -> new DeliveryQuoteService(strategies));

        assertEquals("Missing delivery strategy: EXPRESS", failure.getMessage());
    }
}
```

In a Maven project configured to run JUnit Jupiter tests, run the focused class with:

```bash
mvn -Dtest=DeliveryQuoteServiceTest test
```

When you add a new delivery method, add its enum constant, implement its rule, register it, and test the calculation boundaries. The quote service does not need a new conditional, but the product still needs to decide when the option is available and how clients request it. Strategy removes the need to edit existing algorithms; it does not remove the need to integrate a new product choice.

A good stopping point is when you can trace a quote in one sentence: checkout validates the requested option, the service looks up one rule, and that rule calculates a fee from the basket facts. If changing a surcharge requires reading shipping eligibility, Spring configuration, and other fee formulas, separate those decisions before adding more classes.

**Key points**
- Test rule arithmetic at boundaries, selection with the same basket, and invalid registrations at construction.
- Adding a strategy avoids editing existing formulas, not updating the product’s supported choices.
- Keep the call path short enough to explain where any quoted amount came from.
