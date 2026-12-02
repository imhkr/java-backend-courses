# Assertions with AssertJ

A customer reports that checkout promised delivery by Friday, but the confirmation email said Monday. You open the shipping tests and find one that passes as long as the delivery estimate is not `null`. The test proves that checkout returned an answer. It cannot tell you whether the answer was right.

You add a comparison against the promised date. The test now fails, but its output says only that a condition was false. To find out what changed, you have to stop at a breakpoint and inspect the estimate.

You replace the condition with an assertion that receives the actual date and the expected date separately. An assertion is a check that fails a test when an observed result does not meet an expectation. Now the failure can tell you that checkout returned Monday when you expected Friday.

The same approach works when a cart has the wrong items or an invalid quantity is accepted. The goal is not to put more checks in every test. It is to state the behavior you rely on and keep enough information for the next person to diagnose a failure.

**AssertJ is a Java assertion library that lets you express expectations about values through method chains and reports what did not match when an expectation fails.**

## Start With What You Need to Know

Imagine a checkout with two rules: an order placed on Monday ships two days later, and standard shipping costs 400 cents unless the order subtotal is at least 5,000 cents. The checkout returns a quote containing a ship date and a shipping fee. A test can ask one concrete question: what quote does a customer get for a 4,999-cent order placed on Monday, January 5, 2026?

The value returned by checkout is the **actual value**. The date and fee that the rule promises are the **expected values**. Keep those roles visible. AssertJ puts the actual value inside `assertThat(...)` and the expected value inside the method that checks it.

```mermaid
flowchart LR
    A["Checkout rule"] --> B["Expected date and fee"]
    A --> C["Checkout call"]
    C --> D["Actual date and fee"]
    B --> E["AssertJ comparison"]
    D --> E
```
1. **Checkout rule** defines what the customer should get for a particular input.
2. Derive **Expected date and fee** from that rule: January 7 and 400 cents.
3. Make the **Checkout call** with January 5 and a subtotal of 4,999 cents.
4. Read the **Actual date and fee** from the quote returned by checkout.
5. Give both sets of values to the **AssertJ comparison** so a failure can show the mismatch.

The example uses JUnit to discover and run test methods marked with `@Test`, and AssertJ to perform the checks inside those methods. If your Spring Boot project already uses `spring-boot-starter-test`, it already gets AssertJ through that starter. If you are starting a plain Java project, add `org.assertj:assertj-core` as a test dependency alongside your JUnit setup. Keep it out of the application's runtime dependencies.

Here is the small service the examples exercise. Passing the order date explicitly lets the tests choose a Monday without depending on the machine's current date. The subtotal is an integer number of cents, so the shipping threshold is an exact comparison.

```java
package com.example.checkout;

import java.time.LocalDate;

public final class ShippingQuotes {

    public Quote quote(LocalDate orderDate, int subtotalCents) {
        if (subtotalCents < 0) {
            throw new IllegalArgumentException("Subtotal cannot be negative");
        }

        int shippingFeeCents = subtotalCents >= 5_000 ? 0 : 400;
        return new Quote(orderDate.plusDays(2), shippingFeeCents);
    }

    public record Quote(LocalDate shipDate, int shippingFeeCents) {}
}
```

This test executes checkout once and checks both parts of its answer. The static import lets you write `assertThat(...)` without naming the `Assertions` class at each call.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.LocalDate;
import org.junit.jupiter.api.Test;

class ShippingQuoteTest {

    private final ShippingQuotes shippingQuotes = new ShippingQuotes();

    @Test
    void chargesStandardShippingJustBelowTheFreeShippingThreshold() {
        LocalDate orderDate = LocalDate.of(2026, 1, 5);

        ShippingQuotes.Quote quote = shippingQuotes.quote(orderDate, 4_999);

        assertThat(quote.shipDate()).isEqualTo(LocalDate.of(2026, 1, 7));
        assertThat(quote.shippingFeeCents()).isEqualTo(400);
    }

    @Test
    void shipsForFreeAtTheThreshold() {
        LocalDate orderDate = LocalDate.of(2026, 1, 5);

        ShippingQuotes.Quote quote = shippingQuotes.quote(orderDate, 5_000);

        assertThat(quote.shippingFeeCents()).isZero();
    }
}
```

The two subtotals straddle the rule's boundary. If a developer changes `>=` to `>`, the test at 5,000 cents fails. Testing only a subtotal of 6,000 cents would miss that mistake. The tests avoid computing the expected fee with the same comparison as the service: that would give a copied mistake a second place to hide.

**Key points**
- Put the observed value in `assertThat(...)` and the expectation in the assertion method.
- Get the expected answer from the requirement, not a copy of the implementation.
- Pick inputs that distinguish the intended rule from plausible mistakes.

## Give the Assertion the Right Evidence

A Boolean assertion is useful when the result you care about really is a Boolean. But if you turn a comparison between two dates into `true` or `false` before calling `assertThat`, AssertJ receives only that Boolean. It cannot recover either date. Let the library compare the dates so it can show both on failure.

```mermaid
flowchart LR
    A["Actual and expected dates"] --> B["Compare them yourself"]
    B --> C["Only a Boolean reaches AssertJ"]
    A --> D["Pass both dates to AssertJ"]
    D --> E["A failure can show the quoted and promised ship dates"]
```
1. **Actual and expected dates** are the evidence you want when a shipping promise changes.
2. **Compare them yourself** with `equals`, and the two dates become a single result.
3. **Only a Boolean reaches AssertJ**, so AssertJ can tell you that it expected `true` but received `false`.
4. **Pass both dates to AssertJ** instead by putting the returned date in `assertThat` and the promised date in `isEqualTo`.
5. **A failure can show the quoted and promised ship dates**, so you can see how the quote differed from the promise.

Both tests below check the same rule. The difference becomes visible only when checkout returns the wrong date. `as(...)` supplies a description that gives the failure business context. Put it before `isEqualTo(...)`; if the comparison throws, Java never executes a later method in the chain.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.LocalDate;
import org.junit.jupiter.api.Test;

class ShippingDateDiagnosticsTest {

    private final ShippingQuotes shippingQuotes = new ShippingQuotes();

    @Test
    void comparesDatesBeforeAsserting() {
        LocalDate promisedDate = LocalDate.of(2026, 1, 7);
        LocalDate actualDate = shippingQuotes
                .quote(LocalDate.of(2026, 1, 5), 4_999)
                .shipDate();

        assertThat(promisedDate.equals(actualDate)).isTrue();
    }

    @Test
    void comparesDatesInTheAssertion() {
        LocalDate promisedDate = LocalDate.of(2026, 1, 7);
        LocalDate actualDate = shippingQuotes
                .quote(LocalDate.of(2026, 1, 5), 4_999)
                .shipDate();

        assertThat(actualDate)
                .as("ship date for a Monday order")
                .isEqualTo(promisedDate);
    }
}
```

### Collections: Decide Whether Order Matters

A collection holds multiple elements. For a cart, asserting only that there are two entries would miss a result containing the same item twice. Asserting only that the two requested items are present could miss an unexpected third item. `containsExactly(...)` checks the elements, their counts, and their order. `containsExactlyInAnyOrder(...)` checks the elements and counts without requiring a particular order.

Use the ordered form when position is part of the promise, such as the order displayed to the customer. For a warehouse handoff where only the items and their counts matter, the unordered form tests the right rule. Do not sort both sides just to make a test pass: first decide whether order is something the application promises.

A cart line carries more information than its stock-keeping unit, or SKU, which is the identifier for an item. `extracting(...)` applies a function to each element and lets you assert on the resulting values. In this example a method reference, `CartLine::sku`, tells AssertJ to call `sku()` on each line. This checks the item identifiers, not the quantities. If quantities matter to the behavior, check them too.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;

class CartLineAssertionsTest {

    record CartLine(String sku, int quantity) {}

    @Test
    void checksTheDisplayOrderOfItems() {
        List<CartLine> displayLines = List.of(
                new CartLine("MUG-BLUE", 2),
                new CartLine("FILTER-01", 1));

        assertThat(displayLines)
                .extracting(CartLine::sku)
                .containsExactly("MUG-BLUE", "FILTER-01");
    }

    @Test
    void checksWarehouseItemsWithoutRequiringAnOrder() {
        List<CartLine> warehouseLines = List.of(
                new CartLine("FILTER-01", 1),
                new CartLine("MUG-BLUE", 2));

        assertThat(warehouseLines)
                .extracting(CartLine::sku)
                .containsExactlyInAnyOrder("MUG-BLUE", "FILTER-01");
    }
}
```

These fixed lists demonstrate the assertion syntax. In a cart test, the actual list would come from the cart operation under test; comparing a list you constructed with its own literals does not verify a cart implementation.

### Exceptions: Run Only the Action You Expect to Fail

An exception is how Java signals that an operation could not complete normally. For a negative subtotal, the checkout contract is to reject the input with `IllegalArgumentException`. Give AssertJ a lambda, a piece of code it can invoke, rather than calling checkout before the assertion. Keep unrelated setup outside the lambda so it cannot throw the same exception and make the test pass for the wrong reason.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.LocalDate;
import org.junit.jupiter.api.Test;

class InvalidShippingQuoteTest {

    private final ShippingQuotes shippingQuotes = new ShippingQuotes();

    @Test
    void rejectsANegativeSubtotal() {
        LocalDate orderDate = LocalDate.of(2026, 1, 5);

        assertThatThrownBy(() -> shippingQuotes.quote(orderDate, -1))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("Subtotal");
    }
}
```

`assertThatThrownBy(...)` invokes the lambda during the assertion call and fails if it returns normally. If the lambda throws, the next methods check the thrown value. `isInstanceOf(...)` also accepts subclasses. Use the message check when the message carries a useful distinction, such as which input was rejected. If callers rely only on the exception type, asserting incidental wording makes harmless edits fail tests.

**Key points**
- Give AssertJ the original values instead of a Boolean that discards them.
- Put `as(...)` before the check it describes.
- Check collection order only when the application promises it.
- Put only the operation expected to throw inside the exception assertion.

## Under the Hood

Read `assertThat(actualDate).as("ship date").isEqualTo(expectedDate)` as ordinary Java method calls. The chain is often called a **fluent API**: each method returns an object on which you can call the next method. That syntax does not turn the chain into a script that runs later. Java executes one method at a time, in order.

At compile time, Java selects an **overload**, a version of a method with a particular parameter signature, using the compile-time type of the argument. For a `LocalDate`, the static `Assertions.assertThat(...)` overload declares `AbstractLocalDateAssert<?>` as its return type and returns a `LocalDateAssert` instance. The same entry-point name accepts lists or integers, but those overloads expose different checks. Declaring a date variable as `Object` does not change the object at run time; it does change which `assertThat(...)` signature Java selects and which methods the chain exposes.

At test discovery, JUnit identifies the method marked `@Test`. It does not build an AssertJ assertion object or evaluate the expected date. Those things happen when JUnit invokes the test method. The checkout call completes first, and the thread executing the test walks the entire chain. AssertJ does not start a worker to compare the dates.

```mermaid
sequenceDiagram
    participant T as Test
    participant A as Assertions
    participant F as AssertionsForClassTypes
    participant D as Date assertion
    participant O as Objects
    T->>A: assertThat actual date
    A->>F: assertThat actual date
    F->>D: Create LocalDateAssert
    F-->>A: Return assertion
    A-->>T: Return through the abstract date assertion type
    T->>D: as ship date
    D-->>T: Return same assertion
    T->>D: isEqualTo expected date
    D->>O: assertEqual actual and expected
    alt Equal dates
        O-->>D: Return normally
        D-->>T: Return same assertion
    else Different dates
        O-->>D: Throw AssertionError
        Note over D,T: Error unwinds to the test
    end
```
1. **Test** calls **Assertions** with the actual date. The checkout call has already returned that value.
2. **Assertions** delegates to **AssertionsForClassTypes**, which creates a **Date assertion**, a `LocalDateAssert` that holds the actual date. **Assertions** returns that instance to **Test** through its declared return type, `AbstractLocalDateAssert<?>`.
3. **Test** calls `as(...)` on **Date assertion**. It stores the description in its assertion metadata and returns the same assertion.
4. **Test** calls `isEqualTo(...)` on **Date assertion** with the expected date. The inherited comparison delegates to **Objects**, AssertJ's `org.assertj.core.internal.Objects`, with the actual value, expected value, and assertion metadata.
5. For **Equal dates**, **Objects** returns normally. **Date assertion** returns itself to **Test**, which can continue with another check.
6. For **Different dates**, the comparison produces an `AssertionError` and throws it. It propagates through **Date assertion** and out of **Test** unless something catches it. JUnit records the test as failed.

`LocalDateAssert` ultimately inherits `isEqualTo(...)` from `AbstractAssert`. That base class carries the actual value and an assertion metadata object, `WritableAssertionInfo`, which holds details such as the description. The comparison uses equality for the dates under the default comparison behavior. Two dates can be equal even when they are different Java objects; `isEqualTo(...)` asks about the values, not whether the references point to the same object.

For a passing comparison, the method returns without building a failure report. For a failing comparison, AssertJ can represent the expected and actual values because it still has both. It can also attach the description already stored on the assertion. That is why `assertThat(actualDate.equals(expectedDate))` cannot produce the same diagnostic: by the time AssertJ runs, there are no dates in the call for it to report.

Collection extraction changes what the next check receives. When the test calls `extracting(CartLine::sku)`, AssertJ traverses the actual list, calls `sku()` on each element, and collects the results into a list. The next assertion checks that list of strings. The extraction is work done during the call, not when JUnit later reports the result. An exception thrown by an extractor interrupts the chain before any `containsExactly(...)` check runs.

The failure path matters when you put several checks in a method. Ordinary `assertThat(...)` comparisons stop at the first failure because the error leaves the method. That is useful when subsequent checks depend on the result being valid. It also explains why a test with a wrong ship date and a wrong fee shows only the date failure if the date check comes first.

### See It Yourself

Debug `comparesDatesInTheAssertion` and stop at the `assertThat(...)` call. Step into `Assertions.assertThat(...)`, then inspect the actual value on the returned `LocalDateAssert`. Step over `as(...)` and check that the assertion object is the same and its description has changed. Step into `isEqualTo(...)` and follow `AbstractAssert.isEqualTo(...)` to `Objects.assertEqual(...)`.

Run it again with a deliberately wrong expected date, January 8 instead of January 7. Set a debugger exception breakpoint for `AssertionError` to catch the failure before JUnit reports it. AssertJ’s failure message includes the assertion description and both dates; the exact display depends on the runner. Restore January 7 and confirm the same comparison returns normally.

**Key points**
- Java chooses the `assertThat(...)` overload at compile time from the argument's declared type.
- The test thread creates and executes the assertion when it reaches the call.
- A fluent chain is a sequence of immediate calls, not deferred work.
- A failed ordinary assertion throws. If nothing catches the failure, subsequent checks in the normal test flow are skipped.

## Keep Failures Useful Under Load

A test that passes on a laptop but fails when a shared test runner is busy is hard to trust. AssertJ compares the evidence you give it. It cannot tell whether the application broke a rule or whether the test used a clock, collection order, or shared value that changed between runs.

```mermaid
flowchart TD
    A["Choose the expected result"] --> B["Depends on the machine clock"]
    A --> C["Comes from a fixed example"]
    B --> D["Run timing can change the input"]
    C --> E["The same input gives the same test"]
```
1. **Choose the expected result** by identifying which input determines the behavior.
2. If it **Depends on the machine clock**, a test may read the date more than once, or may run on a machine with a different time zone.
3. Then **Run timing can change the input**: two reads that usually agree can land on opposite sides of midnight, especially if the test thread pauses between them.
4. If the expected result **Comes from a fixed example**, choose an explicit date and write down its promised outcome.
5. Then **The same input gives the same test** even when the runner starts late or a different machine executes it.

Here are two versions of the date check. The first version makes two reads of the system date. If the first read is just before midnight and the second is just after it, a correct quote can fail the assertion. The second version needs no machine clock.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.LocalDate;
import org.junit.jupiter.api.Test;

class ShippingDateStabilityTest {

    private final ShippingQuotes shippingQuotes = new ShippingQuotes();

    @Test
    void dependsOnTwoClockReads() {
        ShippingQuotes.Quote quote = shippingQuotes.quote(LocalDate.now(), 4_999);

        assertThat(quote.shipDate()).isEqualTo(LocalDate.now().plusDays(2));
    }

    @Test
    void usesAKnownDateAndPromise() {
        ShippingQuotes.Quote quote =
                shippingQuotes.quote(LocalDate.of(2026, 1, 5), 4_999);

        assertThat(quote.shipDate()).isEqualTo(LocalDate.of(2026, 1, 7));
    }
}
```

The fixed example also avoids copying `plusDays(2)` from the service into the expected side of the test. If the checkout has more than one kind of shipping rule, choose examples that tell them apart. A Monday order alone cannot tell you whether the service adds calendar days or skips weekends.

The same care applies to collection order. If Java checkout code builds its list from database rows, and the customer-facing contract requires a particular ordering, the query must specify an order or the application must sort the rows. A plan change or a larger dataset can expose an ordering assumption that happened to hold for a small fixture. Check the promised sequence with `containsExactly(...)`; switching to the unordered form would hide that defect. If the contract never promised order, use the unordered form from the start.

### Check Independent Fields Together When It Helps

Sometimes you want a single test run to report two independent problems with one quote. **Soft assertions** collect assertion failures so other checks can run before the test reports them together. In AssertJ, `SoftAssertions.assertSoftly(...)` gives its lambda a `SoftAssertions` instance. Use that instance for each check inside the group.

```java
package com.example.checkout;

import java.time.LocalDate;
import org.assertj.core.api.SoftAssertions;
import org.junit.jupiter.api.Test;

class QuoteSummaryTest {

    private final ShippingQuotes shippingQuotes = new ShippingQuotes();

    @Test
    void reportsIndependentQuoteMismatchesTogether() {
        ShippingQuotes.Quote quote =
                shippingQuotes.quote(LocalDate.of(2026, 1, 5), 4_999);

        SoftAssertions.assertSoftly(softly -> {
            softly.assertThat(quote.shipDate())
                    .as("ship date")
                    .isEqualTo(LocalDate.of(2026, 1, 7));
            softly.assertThat(quote.shippingFeeCents())
                    .as("shipping fee in cents")
                    .isEqualTo(400);
        });
    }
}
```

When the lambda finishes normally, `assertSoftly(...)` checks the collected failures. If both the date and fee are wrong, the resulting failure reports both. An ordinary static `assertThat(...)` inside the lambda would still fail immediately; it is not part of the collection.

Soft assertions do not make dependent checks safe. If a quote might be `null`, collecting a failed null check does not let you safely call `quote.shipDate()` next. Establish prerequisites before collecting independent failures. Also avoid extracting, comparing, or rendering an entire large result when a few values answer the test's question. Traversal and failure formatting cost time, and a long list of mismatches can bury the one that explains the defect.

**Key points**
- Use fixed inputs to keep scheduling and machine settings out of deterministic tests.
- Match collection assertions to the order the application actually promises.
- Use soft assertions for independent mismatches, not for failed prerequisites.
- Assert on enough data to diagnose the failure without flooding the report.

## What AssertJ Is NOT

```mermaid
flowchart TD
    A["A checkout test"] --> B["JUnit runs the test"]
    A --> C["Checkout produces the result"]
    A --> D["The requirement supplies the expectation"]
    C --> E["AssertJ checks the result"]
    D --> E
```
1. **A checkout test** combines the runner, the action, and an expectation, but each has a separate job.
2. **JUnit runs the test** by discovering and invoking the method marked `@Test`.
3. **Checkout produces the result** by executing the application code with the given subtotal and order date.
4. **The requirement supplies the expectation**: at exactly 5,000 cents, the shipping fee is zero.
5. **AssertJ checks the result** against that expectation. It neither runs the test suite nor decides the shipping rule.

### Not a Test Runner

`assertThat(...)` has no equivalent role to `@Test`. You can call it in a plain Java method, but that call does not make JUnit discover the method. Likewise, a test can use JUnit's built-in assertions without AssertJ. You choose AssertJ when its typed checks and failure messages make the test clearer; you still need a runner to execute the suite and report its result.

### Not the Application's Input Validation

The service throws `IllegalArgumentException` for a negative subtotal. AssertJ checks that behavior in a test; it does not enforce it for users of checkout. Putting an AssertJ assertion inside the shipping service would move a test dependency into production and turn bad input into an assertion failure rather than the exception promised by the service.

AssertJ also differs from Java's `assert` statement. The JVM can disable Java language assertions. An AssertJ check is an ordinary method call: it executes if the test reaches it, regardless of whether the JVM enables the language's assertions.

### Not a Way to Decide What Is Correct

A passing assertion means that the observed result met the stated expectation for that input. `isNotNull()` does not check a date, and checking a full quote does not prove that every subtotal gets the right fee. The choice of examples and expectations is still your job.

Nor does more comparison automatically buy more confidence. Comparing entire objects because it takes one line can make tests fail when an unrelated field changes. Assert on the fee when testing the free-shipping threshold; assert on both the fee and date when the behavior under test is the customer-facing quote. The scope of the check should match the promise named by the test.

**Key points**
- JUnit runs the method; AssertJ checks the values inside it.
- Keep production validation in production code and assertions in test code.
- A passing assertion is evidence about a particular expectation and input, not proof of the whole rule.

## Putting It All Together

Take the checkout report one last time. You want to know whether the service offers the promised date, whether free shipping starts at exactly 5,000 cents, and whether it rejects a negative subtotal. These are three distinct questions. You can check the date and fee together for a customer quote, then test the threshold and invalid input separately so the test names tell you which promise failed.

```mermaid
flowchart LR
    A["Name the promise"] --> B["Choose a concrete input"]
    B -->|Quote expected| C["Call checkout once"]
    C --> D["Read the relevant result"]
    D --> E["Assert the promised value"]
    B -->|Rejection expected| G["Wrap one checkout call in assertThatThrownBy"]
    G -->|Exception thrown| H["Check the exception type"]
    G -->|Call returned normally| F["Read the failure"]
    E -->|Check fails| F
    H -->|Check fails| F
```
1. **Name the promise** in customer terms, such as free shipping starting at 5,000 cents.
2. **Choose a concrete input** that would separate the correct implementation from a mistake, such as exactly 5,000 rather than 6,000 cents.
3. **If you expect a quote**, call checkout once, read the relevant result, and assert the promised value with a typed check such as `isZero()`.
4. **If you expect rejection**, give `assertThatThrownBy(...)` a lambda that calls checkout once, then check the exception type. If checkout returns normally, the assertion fails before the type check.
5. **Read the failure** before changing the test. Decide whether the implementation violated the promise or the test described a promise the application never made.

```java
package com.example.checkout;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.LocalDate;
import org.junit.jupiter.api.Test;

class CheckoutShippingContractTest {

    private static final LocalDate MONDAY = LocalDate.of(2026, 1, 5);

    private final ShippingQuotes shippingQuotes = new ShippingQuotes();

    @Test
    void quotesWednesdayShipmentAndStandardFeeBelowTheThreshold() {
        ShippingQuotes.Quote quote = shippingQuotes.quote(MONDAY, 4_999);

        assertThat(quote.shipDate()).isEqualTo(LocalDate.of(2026, 1, 7));
        assertThat(quote.shippingFeeCents()).isEqualTo(400);
    }

    @Test
    void waivesTheFeeAtTheThreshold() {
        ShippingQuotes.Quote quote = shippingQuotes.quote(MONDAY, 5_000);

        assertThat(quote.shippingFeeCents()).isZero();
    }

    @Test
    void rejectsANegativeSubtotalInsteadOfQuotingShipping() {
        assertThatThrownBy(() -> shippingQuotes.quote(MONDAY, -1))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
```

Read the threshold test as if you were responding to a failure without knowing the implementation. You can see the exact subtotal, the actual field checked, and the expected fee. If checkout returns 400 cents, you know which boundary to investigate. You do not need a breakpoint to recover the contents of a discarded comparison.

Start with an ordinary, immediate assertion. Add a description when the failure needs context the test name does not supply. Use collection extraction when a particular field matters, and collect failures only when seeing several independent mismatches saves time. The best chain is the shortest one that states the promise and preserves the evidence you will need if it breaks.

**Key points**
- Name the observable behavior, choose a fixed input, and call the operation once.
- Use the assertion that matches the value and the promise.
- Write failures you can act on without rerunning the test in a debugger.
