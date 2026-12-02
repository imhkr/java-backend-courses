# Composition over Inheritance

At checkout, Harbor Books quotes $6 for standard shipping and $15 for express shipping. The first implementation puts the standard rate and the total calculation in a parent class, shown below as `InheritedShippingQuote`. The `Express` subclass overrides only the base rate. With two options, the code is easy to follow.

Then the store offers members $3 off either option. The team adds two more subclasses, one for each member price. When it raises the express rate to $16, guests see the new price but members still get a quote based on $15. Both express classes had their own copy of the rate.

The price change reveals two decisions that can vary independently: which shipping service the customer buys and which discount the customer receives. A rate calculates a price before discounts. A discount rule calculates how much to deduct from that price. Neither decision needs to own the other.

In the revised checkout, a quote object receives a rate object and a discount object when it is created. To quote express shipping for a member, checkout gives it the $16 express rate and the same $3 discount it uses for standard shipping. Changing the express rate now changes both express quotes.

**Composition over inheritance means preferring objects that hold and call other objects for behavior that varies independently, rather than creating subclasses for every combination.**

## Find What Varies

Inheritance lets a subclass acquire behavior from a parent class and replace selected methods. In Java, `extends` declares that relationship, and an override supplies a new implementation of an inherited method. If a subclass overrides how a quote is calculated, the parent can still provide everything else.

Composition, as used in this lesson, means holding a reference to a collaborator and calling it for part of the work. A collaborator is simply another object with a defined responsibility. A quote **has a** rate and a discount; it is not a more specialized kind of either one. The objects can be created and shared separately.

The key question is not “Can I express this with inheritance?” You can express the shipping rules either way. Ask instead: “When one business decision changes, which code has to change with it?” If adding a discount means reviewing every shipping service, the design has tied together decisions the business treats separately.

```mermaid
flowchart LR
    C["Checkout choice"] --> R["Service rate"]
    C --> D["Customer discount"]
    R --> Q["Quote calculation"]
    D --> Q
    Q --> T["Final amount"]
```

1. **Checkout choice** selects a **Service rate** from the requested shipping service, such as express.
2. **Checkout choice** selects a **Customer discount** from the customer's eligibility, without asking the rate object to know what a member is.
3. **Service rate** gives the **Quote calculation** the base amount, such as 1,600 cents.
4. **Customer discount** gives the **Quote calculation** the requested deduction for that base amount, such as 300 cents.
5. **Quote calculation** subtracts the deduction and produces the **Final amount**, 1,300 cents.

Holding collaborators does not mean their behavior is unrelated. A percentage discount would need the base amount, for example. That dependency belongs in the call: the quote calculates the base first, then passes it to the discount. There is no need for the discount to inherit the rate's fields or know how the rate was calculated.

Start with the types you have, not a prediction about how many you might need. If the entire product has one fixed shipping price and no discounts, an ordinary method or a configuration value is enough. Composition becomes useful here because rate and discount already have separate reasons to change. The business rule is still small enough to explain without a framework.

**Key points**
- Use `extends` for a subtype relationship, not just to borrow a calculation.
- Separate decisions the business can change independently.
- Pass the data a collaborator needs rather than giving it access to the whole object.

## Build a Quote from Parts

Use integer cents for this example. That keeps the arithmetic focused on the design; all amounts are in one currency, and none need fractional cents. Put each public top-level type in its own Java file with the matching name. The application uses only the Java standard library.

### The subclass version

The parent owns the public quote method. That method calls an overridable method to get the base price and another to get the discount. The members-only express subclass inherits the member discount from `StandardMember` and supplies its own base rate. The express guest and member variants are on different branches, so a rule such as an express pickup surcharge needs an explicit place to be shared.

The example below shows the earlier defect in its simpler form: the member-express class copies the rate. That copy isn't forced by Java; it is a shortcut a developer might take when a hierarchy makes the cross-product of options the unit of change. To share the express rate, make `ExpressMember` extend `Express` and remove its `baseCents()` override. The class would no longer inherit the member discount from `StandardMember`, so that discount would still need to be supplied separately.

```java
package com.example.shipping;

public class InheritedShippingQuote {
    public int quoteCents() {
        return Math.max(0, baseCents() - discountCents());
    }

    protected int baseCents() {
        return 600;
    }

    protected int discountCents() {
        return 0;
    }

    public static class Express extends InheritedShippingQuote {
        @Override
        protected int baseCents() {
            return 1_600;
        }
    }

    public static class StandardMember extends InheritedShippingQuote {
        @Override
        protected int discountCents() {
            return 300;
        }
    }

    public static class ExpressMember extends StandardMember {
        @Override
        protected int baseCents() {
            return 1_500; // Copies the old express rate instead of sharing it.
        }
    }
}
```

`new InheritedShippingQuote.ExpressMember().quoteCents()` returns `1200`. The outer call is to the parent method, but the base-price call reaches `ExpressMember.baseCents()`. Java classes can extend only one class directly: `ExpressMember` cannot inherit both `Express` and `StandardMember`. Choosing one parent leaves the other decision to duplicate, delegate, or otherwise represent separately. Delegating that decision is the useful step.

### Give each part a contract

A contract states what a caller can expect and what an implementation must provide. An interface names the operations in a contract without requiring callers to depend on a particular implementation class. Here, `ShippingRate` promises a nonnegative base in cents. `ShippingDiscount` returns a requested deduction that must also be nonnegative; the quote will decide what happens if that deduction exceeds the base.

```java
package com.example.shipping;

@FunctionalInterface
public interface ShippingRate {
    int baseCents();
}
```

```java
package com.example.shipping;

@FunctionalInterface
public interface ShippingDiscount {
    int reductionCents(int baseCents);
}
```

These are functional interfaces: each has one abstract method. The annotation asks the compiler to check that constraint. A lambda is a short expression that supplies the implementation of such a method. It suits a fixed value in this example; a longer calculation can live in a named class that implements the same interface.

```java
package com.example.shipping;

import java.util.Objects;

public final class ShippingQuote {
    private final ShippingRate rate;
    private final ShippingDiscount discount;

    public ShippingQuote(ShippingRate rate, ShippingDiscount discount) {
        this.rate = Objects.requireNonNull(rate, "rate");
        this.discount = Objects.requireNonNull(discount, "discount");
    }

    public int quoteCents() {
        int baseCents = rate.baseCents();
        if (baseCents < 0) {
            throw new IllegalStateException("Negative shipping rate");
        }

        int reductionCents = discount.reductionCents(baseCents);
        if (reductionCents < 0) {
            throw new IllegalStateException("Negative shipping discount");
        }

        return Math.max(0, baseCents - reductionCents); // Never pay out shipping credit.
    }
}
```

Constructor injection means supplying required collaborators as constructor arguments. `ShippingQuote` checks both references at construction and stores them in `final` fields, so it cannot be created without a collaborator or assigned a replacement later. It checks returned amounts when it calls those collaborators. A missing reference and a faulty calculation fail at different points for good reason: only the reference is known at construction.

The quote owns the order of calculation and the zero floor. A discount does not subtract itself, and a rate does not look up membership. If a $3 discount applies to a $2 shipping rate, the result is zero. Keeping that rule in one method means every rate and discount pair gets the same behavior.

```mermaid
flowchart LR
    S["Standard rate"] --> SQ["Standard member quote"]
    E["Express rate"] --> EQ["Express member quote"]
    M["Member discount"] --> SQ
    M --> EQ
    E --> GQ["Express guest quote"]
    N["No discount"] --> GQ
```

1. **Standard rate** supplies the base for **Standard member quote**.
2. **Express rate** supplies the base for **Express member quote**.
3. **Member discount** supplies the same deduction to **Standard member quote**.
4. **Member discount** also supplies the deduction to **Express member quote**. It has no service-specific copy.
5. **Express rate** also supplies the base for **Express guest quote**. A change to its value affects both express combinations.
6. **No discount** supplies a zero deduction to **Express guest quote**. The quote runs the same calculation as it does for members.

The caller assembles the parts. Keep that selection where checkout already knows the shipping service and membership status. `ShippingQuote` only needs the resulting pair: it does not take a service name, branch on membership, or reach out to discover its dependencies.

```java
package com.example.shipping;

public final class ShippingDemo {
    public static void main(String[] args) {
        ShippingRate standard = () -> 600;
        ShippingRate express = () -> 1_600;
        ShippingDiscount member = baseCents -> 300;
        ShippingDiscount guest = baseCents -> 0;

        ShippingQuote standardMember = new ShippingQuote(standard, member);
        ShippingQuote expressMember = new ShippingQuote(express, member);
        ShippingQuote expressGuest = new ShippingQuote(express, guest);

        System.out.println(standardMember.quoteCents());
        System.out.println(expressMember.quoteCents());
        System.out.println(expressGuest.quoteCents());
    }
}
```

The output, in cents, is `300`, `1300`, and `1600`, one value per line. Notice what it takes to change express shipping: edit the one value supplied by `express`. Adding free shipping for a customer group would mean supplying a discount that returns the entire base amount, not creating a subclass for every eligible service.

**Key points**
- Put rate, discount, and final-total rules in separate places.
- Use constructor arguments to make the required collaborators visible.
- Let the caller select the parts and let the quote define how they work together.

## Under the Hood

Begin with `ShippingRate express = () -> 1_600`. The declaration gives the lambda its target type: the compiler checks that the expression can implement the no-argument `baseCents()` method returning an `int`. The `ShippingDiscount` lambda has a different shape: it must accept one `int` and return one `int`. The Java compiler checks both shapes before the program runs.

In the class file produced by `javac`, a lambda expression is represented by an `invokedynamic` instruction. Think of the instruction as a call site whose target is linked by the JVM when needed. For these lambdas the bootstrap mechanism uses `java.lang.invoke.LambdaMetafactory`. Its job is to link the lambda expression to code that supplies a functional-interface instance with the requested behavior. It does not run the price calculation at the moment the lambda expression is evaluated. These particular lambdas capture no local values, and Java does not require a fresh object identity for each evaluation. Do not use their identity to distinguish rates.

There is no Spring startup phase here. The JVM starts the program and runs `ShippingDemo.main` on the main thread. The four assignments obtain references to functional-interface instances. Each `new ShippingQuote(...)` creates a quote and calls its constructor. The constructor checks the arguments and stores the references in fields on that quote. It does not copy the collaborators, evaluate the rate, or compute the total. In the demo, both express quotes hold the same rate reference, and both member quotes hold the same discount reference.

```mermaid
sequenceDiagram
    participant M as Demo
    participant Q as Quote
    participant R as Express rate
    participant D as Member discount
    M->>Q: Construct with rate and discount
    Q-->>M: Ready quote
    M->>Q: quoteCents
    Q->>R: baseCents
    R-->>Q: 1600
    Q->>D: reductionCents with 1600
    D-->>Q: 300
    Q-->>M: 1300
```

1. **Demo** constructs **Quote** with the **Express rate** and **Member discount** references it already obtained.
2. **Quote** checks and stores the references. The constructor finishes and **Demo** has a ready quote; no pricing method has run yet.
3. **Demo** calls `quoteCents` on **Quote**. This begins the calculation on the same thread.
4. **Quote** reads the rate field and calls `baseCents` on **Express rate**.
5. **Express rate** returns `1600`. **Quote** verifies that this base amount is not negative before doing more work.
6. **Quote** reads the discount field and calls `reductionCents` on **Member discount**, passing the validated base amount.
7. **Member discount** returns `300`. **Quote** checks that the deduction is not negative, subtracts it, and applies the zero floor.
8. **Quote** returns `1300` to **Demo**, which can print that amount or use it in checkout.

At the bytecode level, reading `rate` or `discount` uses `getfield`. The calls through those interface references use `invokeinterface`: the JVM calls the implementation for the receiver object. The compiled quote code names `ShippingRate.baseCents()` and `ShippingDiscount.reductionCents(int)`, not a particular express or member implementation. This is dispatch: choosing which implementation runs for a call.

Compare that with `InheritedShippingQuote.quoteCents()`. It calls `baseCents()` on the current object using `invokevirtual`. When the receiver is an `ExpressMember`, the call goes to `ExpressMember.baseCents()`, even though the containing method is declared on the parent. With inheritance, the quote itself is the receiver of both decisions. With composition, the quote selects a separate receiver for each decision by reading its fields. That is why you can mix and match the parts without changing the quote's own class.

The call order is ordinary synchronous Java: the caller waits for each method to return before continuing, and no executor or worker thread is introduced by the interface calls. The base and deduction are local `int` values for that invocation. A thrown exception unwinds the call rather than yielding a quote. If the base is invalid, the discount is never invoked. If a collaborator needs a network call, that work and its waiting time become part of the caller's calculation unless the implementation explicitly changes that behavior.

The composed quote declares collaborator fields, and its bytecode loads those references and calls through them. That does not establish which operations survive optimization or whether composition is slower in the running application. The JVM's just-in-time compiler, which optimizes frequently run code, can inline calls when it can determine the target. Neither the Java source nor the bytecode dump tells you what was inlined for a particular workload. Choose the design for its responsibilities first and measure if the calculation shows up in performance data.

### See It Yourself

Put the application Java files under `src/com/example/shipping` and keep `ShippingQuoteTest.java` in a separate test source directory. From the directory containing `src`, run:

```bash
javac -d out src/com/example/shipping/*.java
java -cp out com.example.shipping.ShippingDemo
javap -classpath out -c -p com.example.shipping.ShippingQuote
javap -classpath out -c -v com.example.shipping.ShippingDemo
javap -classpath out -c com.example.shipping.InheritedShippingQuote
```

In `ShippingQuote`, find `putfield` in the constructor, then `getfield` and `invokeinterface` in `quoteCents`. In `ShippingDemo`, look for `invokedynamic` and the `BootstrapMethods` section that names `LambdaMetafactory`. In `InheritedShippingQuote`, find `invokevirtual` for the calls to its price and discount methods. For the live order, set a breakpoint in `ShippingQuote.quoteCents()` and step into the rate and discount calls during the second quote.

**Key points**
- Construction stores collaborator references; the quote method computes the price later.
- Composition dispatches calls on separate receiver objects, not on the quote itself.
- Interface calls introduce neither worker threads nor asynchronous execution.

## Keep Request Data and Slow Work Out of Shared Rules

Sharing a collaborator is convenient when it has no changing request data. The two member quotes can both use the demo's discount because it always returns 300. But `final` on a quote field makes only the reference stable. It does not prevent the referenced object from changing. If a server shares the quote between requests, the same collaborators can be called by two request threads.

A tempting implementation sets `member` on a shared discount just before calling the quote. The setter and the quote call are separate operations. Another request can run in between and change the answer. This is a race: the result depends on which request executes each operation first.

```java
package com.example.shipping;

public final class MutableMembershipDiscount implements ShippingDiscount {
    private boolean member;

    public void setMember(boolean member) {
        this.member = member; // Request data lives on a potentially shared object.
    }

    @Override
    public int reductionCents(int baseCents) {
        return member ? 300 : 0;
    }
}
```

```mermaid
sequenceDiagram
    participant A as Member request
    participant B as Guest request
    participant D as Shared discount
    A->>D: Set member true
    B->>D: Set member false
    A->>D: Calculate deduction
    D-->>A: 0
```

1. **Member request** sets the flag on **Shared discount** to `true` but has not yet asked for the deduction.
2. **Guest request** sets the same flag on **Shared discount** to `false` before the member's calculation reaches it.
3. **Member request** asks **Shared discount** to calculate the deduction, expecting the value associated with the member.
4. **Shared discount** can read `false` and return `0` to **Member request**. The request loses its discount even though both requests supplied the right membership values.

Making the flag `volatile`, which provides visibility guarantees between threads, does not link the setter to the later calculation. Even with perfect visibility the last writer could still be the guest. You could lock around the entire set-and-quote operation, but then unrelated checkouts would wait on the same lock, and every caller would have to honor it. The easier fix is to eliminate the shared request data.

```java
package com.example.shipping;

public final class CheckoutShipping {
    private static final ShippingRate EXPRESS = () -> 1_600;
    private static final ShippingDiscount MEMBER = baseCents -> 300;
    private static final ShippingDiscount GUEST = baseCents -> 0;

    public int expressQuoteCents(boolean member) {
        ShippingDiscount discount = member ? MEMBER : GUEST; // Select locally.
        return new ShippingQuote(EXPRESS, discount).quoteCents();
    }
}
```

The membership flag now belongs to the current call. The shared `MEMBER` and `GUEST` objects do not store it or change when another thread uses them. The quote created here lives only for the calculation. If those are the only two express combinations and the rules stay fixed, you can instead assemble and share both quotes. Neither choice requires mutating a shared collaborator.

The next production risk is not the cost of calling an interface; it is what the implementation does. Suppose `ShippingDiscount` checks membership over HTTP for each quote. The name `reductionCents` now hides an additional service dependency. When the membership service slows, request latency grows and more checkouts can sit in flight waiting for it. If one checkout quotes standard and express, the two discount calls might repeat the same lookup.

Resolve membership once at the checkout boundary, where you can set a deadline and decide what a failed lookup means. Failure is not the same as “guest”; silently dropping a promised discount is a business choice, not a safe default. Pass the resolved eligibility into the calculation, as `CheckoutShipping` does. The quote still has a dependency, but it no longer makes a remote decision look like arithmetic.

**Key points**
- A `final` reference does not make the referenced object safe to share.
- Choose discount behavior from request data without storing the data in shared rules.
- Resolve slow or failure-prone decisions explicitly before running local price arithmetic.

## What Composition over Inheritance Is NOT

```mermaid
flowchart TD
    Q["What needs to vary?"] --> N["Nothing independently"]
    Q --> C["One part of a calculation"]
    Q --> S["One interchangeable type"]
    N --> M["Keep an ordinary method"]
    C --> P["Pass a collaborator"]
    S --> I["Check the parent contract"]
```

1. Start at **What needs to vary?** and identify the change you expect your design to accommodate.
2. If **Nothing independently** needs to vary, **Keep an ordinary method**. There is no benefit in making the caller assemble parts it will never choose separately.
3. If **One part of a calculation** varies independently, **Pass a collaborator**. Give the part only the inputs it needs to do its job.
4. If you need **One interchangeable type**, **Check the parent contract**. A subclass may be appropriate, but it must meet the expectations callers already have of the parent.

### Not a ban on inheritance

A true subtype can stand in for its parent type without breaking the parent's promises. Java's `IOException` and `FileNotFoundException` illustrate this: a caller that handles `IOException` can handle the file-specific exception too, while another caller can catch it separately if it knows how to recover. The narrower type adds useful information without changing what it means to be an I/O failure. That is a better reason to extend a class than gaining access to one method.

### Not an interface for every method

A quote doesn't need an interface for subtracting a number or applying the zero floor. Those operations are part of the quote's own responsibility. Even a collaborator need not have an interface if its concrete class is a clear, stable dependency. The two interfaces in this lesson earn their place because callers already supply different behavior to each slot. More abstraction would mean more names to read and more wiring to understand without improving the next change.

### Not a rule that every pair is valid

Composition lets you assemble combinations; it does not tell you which ones the business sells. If Harbor Books prohibits discounts on express shipping in one region, enforce that eligibility where you know the region and selected service, before selecting the discount. If the condition becomes universal to all quote callers, move enforcement into the shared pricing entry point. Do not rely on the absence of a particular subclass to enforce eligibility, or on an informal understanding that callers will never pass a certain pair.

**Key points**
- Keep inheritance when the subtype can honor the parent contract.
- Keep ordinary code ordinary when nothing needs to vary independently.
- Validate business eligibility even when the parts can be assembled in any combination.

## Putting It All Together

Test the decisions you meant to separate. A test that copies the entire implementation proves little. A test that holds membership fixed and changes the service catches rate mix-ups. Another that holds express fixed and changes membership checks that both quotes use the intended rate. A small quote whose discount exceeds the base checks the invariant that the final amount cannot go below zero.

```mermaid
flowchart LR
    C["Select service and eligibility"] --> A["Assemble the quote"]
    A --> B["Calculate base"]
    B --> D["Calculate deduction"]
    D --> F["Apply zero floor"]
    F --> P["Return cents"]
```

1. **Select service and eligibility** identifies the service the customer asked for and resolves whether the customer receives a discount.
2. **Assemble the quote** gives `ShippingQuote` the selected rate and discount so they are explicit and available before calculation.
3. **Calculate base** calls the rate and checks that it returned a valid nonnegative amount.
4. **Calculate deduction** passes that base to the discount and checks that the deduction is nonnegative.
5. **Apply zero floor** subtracts the deduction and returns zero instead of a negative total.
6. **Return cents** gives checkout the final amount without requiring it to know how either collaborator works.

The following JUnit tests use real collaborators: fixed lambdas are sufficient, so there are no mocks or framework setup. The last test gives the discount a calculation that depends on the actual base. A quote that passed the wrong input could no longer pass merely because all discounts happened to be constants.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ShippingQuoteTest {
    @Test
    void expressRateIsSharedAcrossMembershipChoices() {
        ShippingRate express = () -> 1_600;
        ShippingDiscount member = baseCents -> 300;
        ShippingDiscount guest = baseCents -> 0;

        assertEquals(1_300, new ShippingQuote(express, member).quoteCents());
        assertEquals(1_600, new ShippingQuote(express, guest).quoteCents());
    }

    @Test
    void memberDiscountIsSharedAcrossServices() {
        ShippingRate standard = () -> 600;
        ShippingRate express = () -> 1_600;
        ShippingDiscount member = baseCents -> 300;

        assertEquals(300, new ShippingQuote(standard, member).quoteCents());
        assertEquals(1_300, new ShippingQuote(express, member).quoteCents());
    }

    @Test
    void deductionCannotMakeTotalNegative() {
        ShippingQuote quote = new ShippingQuote(() -> 200, baseCents -> 300);

        assertEquals(0, quote.quoteCents());
    }

    @Test
    void discountReceivesTheSelectedBaseRate() {
        ShippingQuote quote = new ShippingQuote(
                () -> 1_600,
                baseCents -> baseCents / 4
        );

        assertEquals(1_200, quote.quoteCents());
    }
}
```

These tests check the quote calculation, not checkout's selection rules. If checkout starts reading rates from configuration or consulting a membership service, test that selection separately. Otherwise the quote tests can all pass while checkout supplies the wrong collaborators. In the original defect, the customer-visible check is that the express guest price and express member price both reflect the same configured express rate.

When refactoring an existing hierarchy, keep the public quote entry point stable if callers depend on it. First write checks for the combinations you sell. Then extract one decision, such as the member discount, and have the existing classes call it. Once rates and discounts are both explicit, move construction to checkout and remove subclasses that no longer represent distinct behavior. This avoids mixing a design change with a price change in the same step.

The practical measure is the next change. Raising express shipping should have one place to go. Changing the member discount should have a different place to go. The quote should still be the one place that ensures the customer never receives a negative shipping amount. When those changes stay separate, the design is doing useful work.

**Key points**
- Test independent choices independently, then test the final-price rule at its boundary.
- Verify checkout's selection separately from the quote's arithmetic.
- Extract decisions one at a time and remove subclasses that only encode combinations.
