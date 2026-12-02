# Lambdas and Functional Interfaces

Your checkout service offers free shipping on US orders with a subtotal of at least 5,000 cents. At first, the rule fits in an `if` statement next to the code that calculates the shipping price.

Then support asks you to exclude accounts blocked from the promotion. A second checkout flow needs the same rule. You can copy the `if` statement, but now one policy change has two places to land, and the two flows can disagree without either one crashing.

Instead, give checkout a rule it can call. Checkout still decides what to charge and when to record the quote. The rule answers one question: given this order, does it qualify? A test can supply a different rule without changing the checkout code.

That separation introduces an important distinction: creating a rule is not the same as running it. If the minimum changes while work is waiting, does the rule use the old minimum or the new one? The answer depends on what you store when you create the rule and what you read when you call it.

**A lambda is an expression that supplies the implementation of the single abstract operation required by a functional interface.**

## One Contract, Many Rules

Start with the smallest contract checkout could ask for. It needs an `Order` as input and a `boolean` as output. It doesn't need to know whether the answer comes from a subtotal check, a promotion flag, or a fixed result in a test.

```mermaid
flowchart LR
    A["Checkout"] --> B["ShippingRule"]
    C["Subtotal lambda"] --> B
    B --> D["Eligibility result"]
```

1. **Checkout** calls **ShippingRule** with an order. Checkout knows what question to ask, not how the rule answers it.
2. **Subtotal lambda** supplies the implementation of **ShippingRule**. A different implementation can use a different policy without changing the caller.
3. **ShippingRule** returns the **Eligibility result**, a `boolean` that checkout can turn into a shipping price.

Use integer cents so the examples stay focused on rule evaluation. Here, `blocked` means blocked from this promotion, not blocked from submitting an order.

```java
package com.example.shipping;

public record Order(int subtotalCents, String countryCode, boolean blocked) {
}
```

```java
package com.example.shipping;

@FunctionalInterface
public interface ShippingRule {
    boolean qualifies(Order order);

    default ShippingRule negate() {
        return order -> !qualifies(order);
    }
}
```

`qualifies` is abstract: the interface declares it without providing a body. `negate` is a default method, which has a body and therefore doesn't add another abstract operation. Static methods don't count either. Inherited declarations can describe the same abstract operation, and a redeclaration of a public `Object` method such as `equals(Object)` doesn't count toward the total.

`@FunctionalInterface` asks the compiler to check that the declaration meets Java’s functional-interface rules. A functional interface whose abstract operation declares its own type parameters can pass that check but cannot be implemented with a lambda. The annotation isn't what makes it functional. Its value is that adding a second unrelated abstract method fails at the interface declaration, rather than surfacing later at the places that supply lambdas.

```java
package com.example.shipping;

public final class ShippingRuleDemo {
    public static void main(String[] args) {
        ShippingRule subtotalRule = order -> order.subtotalCents() >= 5_000;
        Order order = new Order(4_999, "US", false);

        System.out.println(subtotalRule.qualifies(order));
        System.out.println(subtotalRule.negate().qualifies(order));
    }
}
```

This prints `false`, then `true`. In `order -> order.subtotalCents() >= 5_000`, the left side names the input and the right side computes the result. `(Order order) -> order.subtotalCents() >= 5_000` is the explicitly typed form. The shorter form works because the compiler knows the **target type**: the interface the expression must implement. Here the assignment supplies `ShippingRule`, so `order` must be an `Order` and the body must produce a `boolean`.

A lambda doesn't have a standalone type that the compiler can infer from its body alone. `var rule = order -> order.subtotalCents() >= 5_000;` doesn't compile because there's no target interface. A method argument can supply that target just as an assignment can, but the compiler must still be able to tell which interface is intended.

**Key points**
- A functional interface describes one abstract operation; it can also provide implemented methods.
- The target type tells the compiler what inputs and result a lambda must support.
- `@FunctionalInterface` makes the compiler protect the contract where it is declared.

## Choose the Shape of the Work

The JDK already has a contract for a yes-or-no rule: `Predicate<T>`, with a `test(T)` method that returns `boolean`. Use it for local rules you want to combine. A domain interface such as `ShippingRule` earns its place when its name or documentation gives callers a contract that `Predicate<Order>` doesn't convey. You don't need both in the same checkout API.

```mermaid
flowchart TD
    A["Not blocked?"] -->|No| D["Standard shipping"]
    A -->|Yes| B["US destination?"]
    B -->|No| D
    B -->|Yes| C["Subtotal at least 5000?"]
    C -->|No| D
    C -->|Yes| E["Free shipping"]
```

1. **Not blocked?** runs first. A **No** means **Standard shipping** without checking the destination; a **Yes** proceeds to **US destination?**.
2. **US destination?** limits the offer to US orders. A **No** means **Standard shipping**; a **Yes** proceeds to **Subtotal at least 5000?**.
3. **Subtotal at least 5000?** uses an inclusive boundary. A **No** means **Standard shipping**; a **Yes** means **Free shipping**.

```java
package com.example.shipping;

import java.util.function.Predicate;

public final class ShippingRules {
    private ShippingRules() {
    }

    public static Predicate<Order> atLeast(int minimumCents) {
        return order -> order.subtotalCents() >= minimumCents;
    }

    public static Predicate<Order> eligibleAt(int minimumCents) {
        Predicate<Order> notBlocked = order -> !order.blocked();
        Predicate<Order> domestic = order -> "US".equals(order.countryCode());

        return notBlocked.and(domestic).and(atLeast(minimumCents));
    }
}
```

`and` returns a new predicate that calls its left rule first and calls its right rule only if the left returns `true`. Skipping work once the answer is known is called **short-circuiting**. `or` short-circuits in the other direction: it skips the right rule when the left returns `true`. The chain above builds rules immediately, including the call to `atLeast`. It does not check an order until someone calls `test`.

Not all behavior is a decision. A `Function<T, R>` takes an input and returns a result. A `ToIntFunction<T>` returns a primitive `int` instead of a boxed `Integer`. A `Supplier<T>` takes no input and returns a value. A `Consumer<T>` takes an input and returns nothing; you'll use one later to record a shipping quote.

```java
package com.example.shipping;

import java.util.function.Function;
import java.util.function.Supplier;
import java.util.function.ToIntFunction;

public final class RuleShapesDemo {
    public static void main(String[] args) {
        Supplier<Order> sampleOrder = () -> new Order(6_000, "US", false);
        Function<Order, Integer> boxedSubtotal = Order::subtotalCents;
        ToIntFunction<Order> primitiveSubtotal = Order::subtotalCents;

        Order order = sampleOrder.get();
        System.out.println(boxedSubtotal.apply(order));
        System.out.println(primitiveSubtotal.applyAsInt(order));
    }
}
```

`Order::subtotalCents` is a **method reference**: it names an existing method rather than spelling out a lambda body. It doesn't select an order yet. The order supplied when calling `apply` or `applyAsInt` becomes the receiver, the object on which `subtotalCents()` runs. Both calls print `6000`, but only the first contract requires converting the primitive result to an `Integer`. That conversion, called **boxing**, doesn't guarantee a fresh allocation. Pick the primitive contract when the rest of the calculation also works with primitives.

### When Two Targets Fit

Two functional interfaces can ask for the same input and result without being the same type. Exposing both as overloads, methods with the same name but different parameter types, can leave a caller's lambda with no unique target.

```java
package com.example.shipping;

import java.util.function.Predicate;

public final class RuleOverloads {
    private RuleOverloads() {
    }

    static boolean evaluate(Order order, Predicate<Order> rule) {
        return rule.test(order);
    }

    static boolean evaluate(Order order, ShippingRule rule) {
        return rule.qualifies(order);
    }

    public static boolean qualifiesForExample(Order order) {
        // return evaluate(order, item -> item.subtotalCents() >= 5_000); // Ambiguous.
        Predicate<Order> rule = item -> item.subtotalCents() >= 5_000; // Names the target.
        return evaluate(order, rule);
    }
}
```

A typed local variable fixes the call. If you own the API, fix the design by choosing one contract, or give the methods distinct names if they really do different things. Otherwise, callers passing an ambiguous inline lambda must supply its target type explicitly.

**Key points**
- Use `Predicate<T>` for a yes-or-no decision and select other interfaces by their inputs and results.
- Combining predicates builds a rule; calling `test` runs it in short-circuit order.
- Prefer one clear functional target over overloads that accept the same lambda shape.

## Under the Hood

Follow `ShippingRules.atLeast(5_000)` from source to execution. There are two operations to keep separate: evaluating the lambda expression produces a reference to a `Predicate`; calling `test` on that reference checks an order. The lambda **captures** `minimumCents`, meaning it takes the value from its enclosing scope so the body can use that value later.

```java
package com.example.shipping;

import java.util.function.Predicate;

public final class ShippingBytecodeDemo {
    public static void main(String[] args) {
        Predicate<Order> rule = ShippingRules.atLeast(5_000);
        boolean eligible = rule.test(new Order(6_000, "US", false));
        System.out.println(eligible);
    }
}
```

The diagram shows the first trip through the lambda expression in `atLeast`. **Metafactory** is `java.lang.invoke.LambdaMetafactory`, the JDK class that links this kind of lambda. **Body** is the compiled subtotal comparison.

```mermaid
sequenceDiagram
    participant D as Demo
    participant J as JVM
    participant M as Metafactory
    participant P as Predicate
    participant B as Body
    D->>J: Call atLeast with 5000
    J->>M: Link factory on first use
    M-->>J: Return linked call site
    J->>P: Create with captured int
    J-->>D: Return predicate reference
    D->>P: Test the order
    P->>B: Pass int and order
    B-->>P: Return true
    P-->>D: Return true
```

1. **Demo** calls `atLeast(5_000)`. The **JVM** begins executing the compiled instructions for that factory method.
2. The **JVM** asks **Metafactory** to link the lambda's factory when the instruction first needs linkage. It supplies the method types and a reference to **Body**, not an order.
3. **Metafactory** returns a linked call site to the **JVM**. A call site holds the target the JVM will invoke at that instruction.
4. The **JVM** invokes that target with `5_000` to obtain a **Predicate** implementation that carries the captured minimum.
5. The **JVM** returns the **Predicate** reference to **Demo**. No subtotal has been checked yet.
6. **Demo** calls `test` on **Predicate**, this time supplying the `Order` with a subtotal of `6_000`.
7. **Predicate** adapts the interface call and passes the captured minimum and the order to **Body**.
8. **Body** reads `subtotalCents()` and returns `true` to **Predicate** because `6_000` is at least `5_000`.
9. **Predicate** returns the same `true` to **Demo**, which prints it. These calls all run on the thread executing `main`.

### What `javac` Writes

`javac` checks that the lambda fits `Predicate<Order>`. For this example it puts the comparison into a private static synthetic method in `ShippingRules`. *Synthetic* means the compiler generated it; it isn't a method you declared in source. The generated method takes both the captured `int` and the `Order` that `test` will receive later.

The factory method itself contains an `invokedynamic` instruction. This is a JVM instruction whose call target is linked using a **bootstrap method**, a method that supplies the target. For this lambda, the class file's `BootstrapMethods` attribute points to `LambdaMetafactory.metafactory` and describes the interface method, the implementation method, and the types that have to fit together.

The `invokedynamic` descriptor for `atLeast` is `(I)Ljava/util/function/Predicate;`: consume an `int`, return a `Predicate`. Notice what's missing: there is no `Order` in that descriptor. The minimum is available when the expression is evaluated, but the order is only available when `test` runs. The actual value `5_000` comes from the executing method, not from the bootstrap metadata. The same instruction can produce a rule for `7_500` on a later call.

### What the JVM Links and Runs

The JVM associates the linked call site with that particular `invokedynamic` instruction. It doesn't need to link a fresh call site for each minimum or for each order. If you build the rule during application initialization, you exercise the factory then; if you first build it on a request, that request can pay the linkage cost.

In a typical OpenJDK 25 execution, the lambda machinery uses a hidden implementation class, which ordinary class-name lookup doesn't find. For this capturing lambda, an implementation instance can hold the `int` in a field. That is an implementation strategy, not a promise about identity or allocation. In particular, a lambda that captures nothing can reuse an instance. Even for a capturing lambda, the just-in-time compiler, which compiles frequently executed code to machine code, can sometimes eliminate allocations it proves aren't needed.

The call `rule.test(order)` is a separate instruction, `invokeinterface`. The interface method in the bytecode is `Predicate.test(Object)`: **type erasure** removes the `Order` type argument from that method's runtime descriptor. The implementation adapts the argument to `Order` and calls the generated body with that order and the captured minimum. This is ordinary method execution, not a reflective search for the subtotal comparison on every call.

The composed rule from `eligibleAt` adds another layer. Each `and` call makes a predicate that holds its two operand predicates. When you call the combined rule, the outer predicate calls its left operand first. That left operand checks whether the order is blocked and checks the destination only if the order is not blocked. Only when both pass does the outer predicate call the subtotal rule. The construction order and the evaluation order are distinct, and neither one creates a worker thread.

### See It Yourself

Put each public top-level type in its own file under `src/com/example/shipping`. Compile just the three classes involved in the trace, then inspect their bytecode with `javap`:

```bash
javac -d out \
  src/com/example/shipping/Order.java \
  src/com/example/shipping/ShippingRules.java \
  src/com/example/shipping/ShippingBytecodeDemo.java

javap -classpath out -p -c -v com.example.shipping.ShippingRules
javap -classpath out -c com.example.shipping.ShippingBytecodeDemo
java -cp out com.example.shipping.ShippingBytecodeDemo
```

In `ShippingRules`, find `invokedynamic` in `atLeast`, then find the generated method whose name starts with `lambda$atLeast$`. Look in `BootstrapMethods` for `LambdaMetafactory.metafactory`. In `ShippingBytecodeDemo`, find the call to `atLeast` and the later `invokeinterface` for `Predicate.test`. The program prints `true`; the two instructions explain why making the rule and using it are separate events.

**Key points**
- `invokedynamic` obtains the lambda implementation; `invokeinterface` calls its operation.
- The linked call site belongs to the instruction, not to a particular threshold or order.
- Capture supplies values to the body later; it does not run the body or create a thread.

## What Breaks in Production

A promotion changes its minimum from `5_000` to `7_500` while an order with a `6_000` subtotal waits to be quoted. Should that order qualify? If the business wants the minimum that was active when the rule was created, you need a **snapshot**: a value read once and reused. Reading from shared settings inside the lambda is a different policy, even when the read itself is thread-safe.

```mermaid
flowchart TD
    A["Create rule at 5000"] --> B["Live rule keeps settings reference"]
    A --> C["Snapshot rule keeps 5000"]
    B --> D["Test after change to 7500"]
    C --> D
    D -->|Live rule| E["6000 fails"]
    D -->|Snapshot rule| F["6000 passes"]
```

1. At **Create rule at 5000**, both rules are created while settings hold the same minimum.
2. **Live rule keeps settings reference** so it can read the current minimum when it tests an order.
3. **Snapshot rule keeps 5000** as an integer, so a later settings change can't alter that rule.
4. Both reach **Test after change to 7500**. The rules test the same `6_000` subtotal after the setting changes.
5. For the **Live rule**, **6000 fails** because the rule reads `7_500` at evaluation time.
6. For the **Snapshot rule**, **6000 passes** because the captured minimum is still `5_000`.

```java
package com.example.shipping;

import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Predicate;

public final class ThresholdChangeDemo {
    public static void main(String[] args) {
        AtomicInteger minimumCents = new AtomicInteger(5_000);
        Predicate<Order> live = order -> order.subtotalCents() >= minimumCents.get(); // Reads at test time.

        int capturedMinimum = minimumCents.get();
        Predicate<Order> snapshot = ShippingRules.atLeast(capturedMinimum); // Reads once.

        minimumCents.set(7_500);
        Order waitingOrder = new Order(6_000, "US", false);

        System.out.println(live.test(waitingOrder));
        System.out.println(snapshot.test(waitingOrder));
    }
}
```

This prints `false`, then `true`. `AtomicInteger` stores a mutable integer with atomic reads and writes. The `minimumCents` local holds a reference to that object. The lambda captures the reference value, not a copy of the object or the number it contains. `set` changes the object without reassigning the local.

A local variable referenced by a lambda must be `final` or **effectively final**, meaning it isn't reassigned after initialization in this example. This restriction applies to the variable, not to objects it points to. Reassigning `minimumCents` would make the capture illegal; mutating the `AtomicInteger` through that reference is legal. Neither the restriction nor lambda syntax makes an ordinary mutable object safe to share across threads.

The live version isn't inherently wrong. Use it when each call should see the current setting. Use the snapshot when one version of the policy must apply throughout a quote or batch. If several settings have to change together, reading each from a separate mutable holder can mix versions. Capture one immutable settings value that represents a complete policy version instead.

### Keep Required Work Out of Short-Circuit Rules

An **effect** is something a call does beyond returning its answer, such as writing an audit entry. A predicate can have effects, but composition makes it a poor home for work that must happen for every result. Consider trying to add auditing by attaching a second predicate:

```java
package com.example.shipping;

import java.util.function.Consumer;
import java.util.function.Predicate;

public final class AuditInsideRule {
    private AuditInsideRule() {
    }

    public static Predicate<Order> withAudit(
            Predicate<Order> eligible, Consumer<Order> audit) {
        return eligible.and(order -> {
            audit.accept(order); // Never runs when eligible returns false.
            return true;
        });
    }
}
```

A blocked order doesn't reach `audit.accept`. An eligible order can reach it twice if two callers test the same order. The mistake is not the choice of `and`; it's making required work depend on whether a particular branch runs. In the final example, checkout computes a quote first and then explicitly sends that quote to the audit consumer. Both prices take the same audit path.

The same distinction matters for latency. A predicate that makes a blocking remote call holds up its caller until that call completes. If the remote service slows down under load, more requests wait at once, and threads or downstream connections can run out even though the Java rule looks like one line. Keep local checks local. When a decision really needs remote information, make that retrieval explicit so its timeout and failure behavior are visible at the call site.

**Key points**
- Capturing a reference does not freeze the object it points to.
- Choose intentionally between the settings at rule creation and the settings at evaluation.
- Keep mandatory effects outside predicates whose execution can be skipped or repeated.

## What Lambdas Are NOT

```mermaid
flowchart LR
    A["Evaluate lambda"] --> B["Save predicate reference"]
    B --> C["Caller invokes test"]
    C --> D["Body runs on caller thread"]
```

1. **Evaluate lambda** obtains an implementation of the target interface. It does not evaluate the subtotal comparison.
2. **Save predicate reference** stores a way to call the rule later. Saving it doesn't schedule work.
3. **Caller invokes test** supplies the actual order and starts evaluation.
4. **Body runs on caller thread** because `test` is a normal synchronous method call. To run it elsewhere, some other code must arrange that.

### A Shorter Anonymous Class

An anonymous class is a class you define and instantiate without giving it a name. Inside an anonymous class, `this` refers to that new object. Inside a lambda, `this` keeps the meaning it had where the lambda was written. In the first method below, `this` is the `RegionalPromotion`, not the predicate.

```java
package com.example.shipping;

import java.util.function.Predicate;

public final class RegionalPromotion {
    private final String countryCode;

    public RegionalPromotion(String countryCode) {
        this.countryCode = countryCode;
    }

    public Predicate<Order> ruleWithOwner() {
        return order -> this.countryCode.equals(order.countryCode());
    }

    public Predicate<Order> ruleWithoutOwner() {
        String expectedCountry = countryCode;
        return order -> expectedCountry.equals(order.countryCode()); // Captures only the value needed.
    }

    public Predicate<Order> anonymousRule() {
        return new Predicate<Order>() {
            @Override
            public boolean test(Order order) {
                return RegionalPromotion.this.countryCode.equals(order.countryCode());
            }
        };
    }
}
```

All three rules answer the same question here. The difference matters if the rule goes into a long-lived registry or a queue. A rule that captures its owner can keep that owner and its reachable dependencies alive. If the rule only needs one immutable value, capture that value instead. Don't do this just to shorten syntax: reading a field once and reading it on every call have different meanings if that field can change.

### A Background Job

`ShippingBytecodeDemo` creates a lambda and calls it on the `main` thread. A server handler calling `test` behaves the same way: the handler's thread runs the body. A lambda can describe work submitted to an executor, an object that arranges task execution, but creating the lambda is not the submission. Moving work to another thread is a separate design decision about who owns the work, how long it can wait, and how failures reach the caller. A local subtotal comparison doesn't need that machinery.

### An Identity for a Business Rule

Object identity answers whether two references point to the same object. It doesn't answer whether two predicates implement the same policy. You cannot rely on two evaluations of the same lambda expression to yield either the same object or distinct objects. Rewriting an equivalent lambda is not a way to recover an earlier registration.

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Predicate;

public final class RuleRegistration {
    public static boolean removeRegisteredRule() {
        List<Predicate<Order>> rules = new ArrayList<>();
        Predicate<Order> registered = order -> !order.blocked();
        rules.add(registered);

        // return rules.remove((Predicate<Order>) order -> !order.blocked()); // Not the saved registration.
        return rules.remove(registered); // Pass the reference that was added.
    }
}
```

This removes the saved predicate and returns `true`. For a business registry that needs to replace a rule by name, use an explicit key such as `"domestic-free-shipping"` rather than trying to identify the policy by comparing function objects.

**Key points**
- A lambda uses the enclosing meaning of `this`; an anonymous class has its own `this`.
- The caller runs the body unless another mechanism arranges execution elsewhere.
- Save the reference or use an explicit registration key; don't reconstruct a lambda to find it.

## Putting It All Together

Give checkout a predicate for the decision and a consumer for the audit. Supply both through the constructor so the checkout class doesn't build the policy or pick the audit destination. The checkout method owns the order of operations: decide, create the quote, record it, return it.

```mermaid
flowchart LR
    A["Order"] --> B["ShippingCheckout.quote"]
    B --> C["Eligibility rule"]
    C -->|true| D["Quote 0 cents"]
    C -->|false| E["Quote 699 cents"]
    D --> F["Audit"]
    E --> F
    F --> G["Return quote"]
```

1. An **Order** enters **ShippingCheckout.quote**, which owns the decision about price and the sequence of operations.
2. **ShippingCheckout.quote** calls **Eligibility rule** with that order. The rule answers yes or no without creating a quote.
3. When **Eligibility rule** returns `true`, checkout creates **Quote 0 cents**. When it returns `false`, checkout creates **Quote 699 cents**.
4. Both **Quote 0 cents** and **Quote 699 cents** go to **Audit**. Recording doesn't depend on which predicate branch ran.
5. After **Audit** completes normally, **Return quote** gives the caller the same quote that was passed to the audit consumer.

```java
package com.example.shipping;

import java.util.function.Consumer;
import java.util.function.Predicate;

public final class ShippingCheckout {
    private final int standardShippingCents;
    private final Predicate<Order> eligibleForFreeShipping;
    private final Consumer<ShippingQuote> audit;

    public ShippingCheckout(
            int standardShippingCents,
            Predicate<Order> eligibleForFreeShipping,
            Consumer<ShippingQuote> audit) {
        this.standardShippingCents = standardShippingCents;
        this.eligibleForFreeShipping = eligibleForFreeShipping;
        this.audit = audit;
    }

    public ShippingQuote quote(Order order) {
        int shippingCents = eligibleForFreeShipping.test(order) ? 0 : standardShippingCents;
        ShippingQuote quote = new ShippingQuote(order, shippingCents);
        audit.accept(quote); // Records both prices outside the rule.
        return quote;
    }

    public record ShippingQuote(Order order, int shippingCents) {
    }
}
```

```java
package com.example.shipping;

import java.util.ArrayList;
import java.util.List;

public final class ShippingCheckoutDemo {
    public static void main(String[] args) {
        List<ShippingCheckout.ShippingQuote> auditLog = new ArrayList<>();
        ShippingCheckout checkout = new ShippingCheckout(
                699, ShippingRules.eligibleAt(5_000), auditLog::add);

        System.out.println("At minimum: " + checkout.quote(new Order(5_000, "US", false)).shippingCents());
        System.out.println("Below minimum: " + checkout.quote(new Order(4_999, "US", false)).shippingCents());
        System.out.println("Blocked: " + checkout.quote(new Order(8_000, "US", true)).shippingCents());
        System.out.println("Non-US: " + checkout.quote(new Order(8_000, "CA", false)).shippingCents());
        System.out.println("Audit entries: " + auditLog.size());
    }
}
```

`auditLog::add` is a **bound method reference**: it remembers the particular list on which to call `add`. `List.add` returns a `boolean`, but the `Consumer` contract discards it. The demo uses an `ArrayList` on one thread; it is not a shared or durable audit destination.

```text
At minimum: 0
Below minimum: 699
Blocked: 699
Non-US: 699
Audit entries: 4
```

The two neighboring subtotals show that the boundary is inclusive. The blocked and non-US orders show that a high subtotal doesn't bypass the other checks. The audit count shows that all four invocations reached the explicit audit call, regardless of price.

If `audit.accept` throws, this implementation does not return the quote. That's a deliberate ordering you can inspect in three lines of code, not a guarantee of exactly-once auditing. A caller that retries after the audit destination records the entry and then reports a failure could record it again. Handle that requirement with the audit destination and a stable event identifier, not by rearranging the predicates.

Use a lambda when the rule is small enough to read at its point of definition or can be given a clear name such as `eligibleAt`. When a policy needs several dependencies, multiple named steps, or a substantial failure policy, use a named class that implements the same interface. Checkout doesn't have to change. That is the useful abstraction: the call stays simple without forcing the implementation to stay small.

**Key points**
- Give the decision and its effects separate contracts so the caller controls their order.
- Check the exact threshold, independent rejection paths, and the effects associated with both outcomes.
- Keep the interface when a rule grows; replace the lambda with a named implementation when that makes the policy clearer.
