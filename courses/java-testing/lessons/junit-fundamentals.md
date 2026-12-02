# JUnit Fundamentals

A checkout promises free shipping on orders of $50 or more. A customer with exactly $50 in their cart sees a $5 shipping fee. You trace the charge to one comparison: the code checks whether the subtotal is greater than $50, not whether it is at least $50.

You fix the comparison and check the checkout again. That confirms the fix on your machine, but nothing asks the next developer’s machine to repeat the check. The same mistake can return the next time someone edits the rule.

Instead, you write a unit test: a small program that calls the shipping rule directly, without starting the checkout application. It makes an assertion, an executable check that the fee for a subtotal of 5,000 cents is zero. If the result is 500 cents, the test fails and reports both values.

Now the build can repeat that check alongside one for 4,999 cents, where the fee should still be 500 cents. You no longer need to reconstruct a cart in the browser to find out which side of the cutoff is broken.

**JUnit is a Java testing framework that discovers test cases, runs them, and reports their outcomes.**

## Start With the Shipping Rule

Start with the promise the customer sees, not with the comparison you expect to find in Java. The promise gives you a way to calculate the expected result independently of the implementation. If the test and the implementation both make the same assumption about the cutoff, they can agree and still charge the customer incorrectly.

Use whole cents in this example: 5,000 means $50.00, and 500 means $5.00. The input is the subtotal before shipping. The rule rejects negative subtotals rather than returning a plausible-looking fee for invalid input.

```mermaid
flowchart TD
    Input["Subtotal in cents"] --> Valid{"Negative subtotal?"}
    Valid -->|Yes| Reject["Reject subtotal"]
    Valid -->|No| Threshold{"At least 5,000 cents?"}
    Threshold -->|Yes| Free["Return 0 cents"]
    Threshold -->|No| Paid["Return 500 cents"]
```

1. **Subtotal in cents** enters **Negative subtotal?**, the first check, because a fee is meaningful only for valid input.
2. The **Yes** branch leads to **Reject subtotal**. The caller gets an exception instead of a fee.
3. The **No** branch leads to **At least 5,000 cents?**. Zero and positive subtotals qualify for this comparison.
4. The **Yes** branch leads to **Return 0 cents**. Exactly 5,000 cents belongs on this branch, as does any larger subtotal.
5. The **No** branch leads to **Return 500 cents**. The highest subtotal on this branch is 4,999 cents.

Save the rule as `src/main/java/com/example/shipping/ShippingFee.java`. It takes a value and returns a value or throws an exception. It does not look up a cart or ask a payment provider what to charge. Keeping the calculation separate lets you check the rule without first making those other systems available.

```java
package com.example.shipping;

public final class ShippingFee {
    private static final int FREE_SHIPPING_THRESHOLD_CENTS = 5_000;
    private static final int STANDARD_FEE_CENTS = 500;

    public int quoteCents(int subtotalCents) {
        if (subtotalCents < 0) {
            throw new IllegalArgumentException("subtotal must not be negative");
        }

        return subtotalCents >= FREE_SHIPPING_THRESHOLD_CENTS
                ? 0
                : STANDARD_FEE_CENTS;
    }
}
```

A boundary is an input at which the expected behavior changes. For free shipping, test 4,999, 5,000, and 5,001 cents. The middle input catches `>` in place of `>=`. The input just above it catches `==` in place of `>=`. The input just below it catches a rule that starts giving away shipping one cent too early. A $70 test order passes with either `>` or `>=`, so it cannot settle the question that caused the incident.

The negative input checks a different part of the promise. It asks whether the caller can mistake a rejected subtotal for a successful quote. Keep that check separate from the boundary checks so the test name tells you which promise was broken.

**Key points**
- Pick inputs from the customer-facing rule, not from the current code.
- Test the cutoff and its neighbors when a one-unit difference changes the result.
- Give invalid input its own named test.

## Write and Run a Jupiter Test

A test engine is the part of JUnit that recognizes and executes a particular kind of test. JUnit Jupiter provides the annotations and assertions you write in Java and the engine that understands them. An annotation attaches information to a Java declaration: on a method, Jupiter’s `@Test` marks that method as a test candidate.

Maven is the build tool in this example. When you ask it to reach the `test` phase, it compiles the application and test sources first. Maven Surefire is the plugin that runs the tests at that phase. It uses the JUnit Platform, which provides a common way for tools like Surefire to ask registered engines to discover and execute tests.

```mermaid
flowchart LR
    Build["Maven build"] --> Plugin["Surefire"]
    Plugin --> Platform["JUnit Platform"]
    Platform --> Engine["Jupiter"]
    Engine --> Results["Test results"]
```

1. **Maven build** compiles the selected project's application and test sources before it reaches **Surefire**. A Java compiler error stops the build before any test body runs.
2. **Surefire** selects candidate test classes and asks **JUnit Platform** to run tests from them. The plugin connects test outcomes to the Maven build.
3. **JUnit Platform** passes the discovery and execution work to **Jupiter**, which knows what a Jupiter `@Test` method means.
4. **Jupiter** produces **Test results** as it executes the selected cases. The Platform passes those outcomes back to Surefire for reporting.

Put this `pom.xml` at the project root. The test dependency supplies the Jupiter API and engine without putting them on the application’s runtime classpath. The classpath is the set of locations from which Java can load classes. The `failIfNoTests` setting makes an empty run fail in this single-module project, where a run with no tests is not useful.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>shipping-rules</artifactId>
    <version>1.0.0</version>

    <properties>
        <maven.compiler.release>25</maven.compiler.release>
        <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
            <version>6.1.0</version>
            <scope>test</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-compiler-plugin</artifactId>
                <version>3.14.1</version>
            </plugin>
            <plugin>
                <groupId>org.apache.maven.plugins</groupId>
                <artifactId>maven-surefire-plugin</artifactId>
                <version>3.5.4</version>
                <configuration>
                    <failIfNoTests>true</failIfNoTests>
                </configuration>
            </plugin>
        </plugins>
    </build>
</project>
```

### Write an Assertion That Can Catch the Bug

The following test runs and passes, but keep it out of the normal suite. It checks that the fee is not negative, which is true of both the promised zero-cent fee and the erroneous 500-cent fee. A green run means the assertion was satisfied, not that the method name accurately described what was checked.

```java
package com.example.shipping;

import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class WeakShippingFeeExampleTest {
    @Test
    void startsFreeShippingAtExactlyFiftyDollars() {
        ShippingFee shippingFee = new ShippingFee();

        assertTrue(shippingFee.quoteCents(5_000) >= 0); // Both fees pass.
    }
}
```

A useful test makes its setup, action, and check easy to distinguish. This pattern is called **arrange, act, assert**: prepare what the method needs, call the method, then compare what happened with what you expected. The objects and data you prepare are the *test fixture*. Here `@BeforeEach` marks setup to run before each test, so the fixture is ready without repeating its construction in every method.

Save the stronger test as `src/test/java/com/example/shipping/ShippingFeeTest.java`. A Jupiter test class and its ordinary test methods can have package access, meaning there is no `public` modifier. They must not be private. There is no `main` method because the engine calls the tests.

```java
package com.example.shipping;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class ShippingFeeTest {
    private ShippingFee shippingFee;

    @BeforeEach
    void setUp() {
        shippingFee = new ShippingFee();
    }

    @Test
    void chargesStandardFeeOneCentBelowThreshold() {
        int actualFee = shippingFee.quoteCents(4_999);

        assertEquals(500, actualFee);
    }

    @Test
    void startsFreeShippingAtExactlyFiftyDollars() {
        int actualFee = shippingFee.quoteCents(5_000);

        assertEquals(0, actualFee); // The promised fee is exactly zero.
    }

    @Test
    void keepsShippingFreeOneCentAboveThreshold() {
        int actualFee = shippingFee.quoteCents(5_001);

        assertEquals(0, actualFee);
    }

    @Test
    void rejectsNegativeSubtotal() {
        assertThrows(IllegalArgumentException.class,
                () -> shippingFee.quoteCents(-1));
    }
}
```

Read `assertEquals(0, actualFee)` as “I expected zero; compare it with what I got.” Put the independent expectation first so the failure report does not reverse the two values. The literal `5_000` comes from the shipping promise. Reading the cutoff from the production class instead could let an accidental change to that cutoff move the test input with it.

For the invalid subtotal, the lambda `() -> shippingFee.quoteCents(-1)` hands Jupiter an action to run. `assertThrows` fails if the action returns normally or throws an exception outside the expected type. A subtype of `IllegalArgumentException` would also satisfy this assertion. Keep just the call you intend to check inside the lambda. If you include setup that can throw the same exception, the assertion can pass without reaching `quoteCents`.

From the project root, check that Maven is using JDK 25 and run the suite, the set of tests selected for this run:

```bash
mvn --version
mvn test
```

Surefire’s default includes recognize names such as `ShippingFeeTest`. That naming rule and Jupiter’s `@Test` answer separate questions: Surefire first needs to consider the class, then Jupiter needs to recognize a test inside it. If a test you added is missing from the results, check both.

**Key points**
- `@Test` identifies a test method; Surefire still has to select its class.
- Put the expected value first in `assertEquals`.
- Give `assertThrows` only the action that is supposed to fail.

## Under the Hood

`@Test` does not execute when Java loads the class. It is information Jupiter reads during *discovery*, the step that determines which tests exist and can be selected. *Execution* is the later step that creates the objects, calls the methods, and records what happens. That separation lets a tool list tests without running the checkout rule.

In this project, Maven starts the build first. Surefire normally runs tests in a separate Java Virtual Machine, or JVM, and reuses that process for the test classes in the run. A separate process keeps test execution out of Maven’s own JVM. Reuse avoids launching a new process for every class, but it also means static state can survive from one test to another inside that process.

The sequence follows the equality check at 5,000 cents. **Test** is the `ShippingFeeTest` instance, and the call from that instance into `ShippingFee` is described in the walkthrough.

```mermaid
sequenceDiagram
    participant Runner as Surefire
    participant Launch as Launcher
    participant Engine as Jupiter
    participant Case as Test
    participant Check as Assertions
    Runner->>Launch: Supply discovery request
    Launch->>Engine: Discover matching tests
    Engine-->>Launch: Return descriptors
    Launch->>Engine: Execute selected tests
    Engine->>Case: Construct and run setup
    Engine->>Case: Invoke test method
    Case->>Check: Compare expected and actual
    Check-->>Case: Return or throw
    Case-->>Engine: Return or propagate failure
    Engine->>Case: Run teardown if present
    Engine-->>Launch: Send test result
    Launch-->>Runner: Notify report listener
```

1. **Surefire** hands **Launcher** a `LauncherDiscoveryRequest`. `org.junit.platform.launcher.Launcher` is the Platform interface for discovery and execution. The request carries selectors, which identify candidates such as a Java class. Selecting `ShippingFeeTest` does not require Surefire to interpret its annotations.
2. **Launcher** asks **Jupiter** to discover matching tests. The Platform’s default launcher can find engine implementations using Java’s `ServiceLoader`, which loads implementations registered for an interface. Jupiter registers `JupiterTestEngine` as an implementation of `org.junit.platform.engine.TestEngine`.
3. **Jupiter** returns descriptors to **Launcher**. A `TestDescriptor` represents a node in the engine’s test tree. For this example the tree has an engine root, a `ClassTestDescriptor` for `ShippingFeeTest`, and a `TestMethodTestDescriptor` for each discovered test method beneath the class. The class node groups the methods; it is not itself the boundary check. The Platform can expose the structure as a `TestPlan` for tools to inspect.
4. **Launcher** asks **Jupiter** to execute the selected tests. The diagram separates discovery from execution to show their jobs; a tool can ask the launcher to discover or to execute from a request. Either way, finding a method is not the same as running it.
5. **Jupiter** constructs **Test** and runs its setup. By default Jupiter creates a new instance of the test class for each test method. It calls `setUp` on that instance before the test body, so the field assignment constructs this invocation’s `ShippingFee`.
6. **Jupiter** invokes the **Test** method. It uses Java reflection, the ability to inspect and call members at runtime, to invoke the method marked with `@Test`. Inside the method, `shippingFee.quoteCents(5_000)` is an ordinary Java call. Its returned integer becomes `actualFee`.
7. **Test** calls **Assertions**, the `org.junit.jupiter.api.Assertions` class. The expected `0` and the computed `actualFee` are just arguments to `assertEquals`. Jupiter does not examine the comparison operator inside `ShippingFee`.
8. **Assertions** returns to **Test** if the values match. On a mismatch it throws an `org.opentest4j.AssertionFailedError` with information about the expected and actual values. Throwing skips the ordinary statements after the assertion in the same block. Enclosing `finally` blocks still run as control leaves their `try` blocks.
9. **Test** returns normally or propagates that failure to **Jupiter**. An unexpected exception from application code can also fail the test. The runner distinguishes a comparison failure from an unexpected exception through the failure details, even though both make the case unsuccessful.
10. **Jupiter** runs teardown on **Test** if present. Teardown is cleanup after a test body; Jupiter calls methods annotated with `@AfterEach` at this point, including after a failed assertion in the body. The calculator has no resource to release, so `ShippingFeeTest` needs no teardown.
11. **Jupiter** sends the test result to **Launcher** through a Platform engine listener. This result is associated with the method’s descriptor, so a failure at the cutoff is not confused with a failure one cent below it.
12. **Launcher** notifies the reporting listener registered by **Surefire**. A `TestExecutionListener` can receive `executionFinished` with a test identifier and its result. Surefire uses the outcomes to write reports and fail the Maven run when a selected test fails.

The descriptor tree is discovery data. Test instances, fixture objects, and values such as `actualFee` belong to execution. In the default sequential run shown here, setup, the test body, and teardown execute in order on the test execution thread. Creating a fresh instance does not create a new thread, and neither operation implies a new JVM. That distinction explains why an instance field can be fresh while a static field still holds yesterday’s test data from an earlier case in the same run.

### See It Yourself

Use this temporary probe when you want to watch teardown without changing the test you intend to keep. It prints a marker rather than closing a resource because `ShippingFee` has nothing to close. Save it as `src/test/java/com/example/shipping/ShippingFeeLifecycleProbeTest.java` for the observation, then remove it.

```java
package com.example.shipping;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class ShippingFeeLifecycleProbeTest {
    private ShippingFee shippingFee;

    @BeforeEach
    void setUp() {
        shippingFee = new ShippingFee();
    }

    @Test
    void tracesTheFreeShippingBoundary() {
        assertEquals(0, shippingFee.quoteCents(5_000));
    }

    @AfterEach
    void tearDown() {
        System.out.println("Shipping fee probe finished");
    }
}
```

```bash
mvn -Dtest=ShippingFeeLifecycleProbeTest -Dmaven.surefire.debug=true test
```

Attach your debugger to the waiting test JVM on local port `5005`. Set breakpoints in `setUp`, `ShippingFee.quoteCents`, and `tearDown`. At the `quoteCents` breakpoint, inspect the call stack: the test method sits above the Jupiter invocation code. To see the failure path, temporarily change the probe’s expected value to `1` and rerun. The assertion fails, but execution still reaches `tearDown` before Surefire reports the failure.

**Key points**
- Discovery builds a tree of tests; execution creates instances and invokes methods.
- Jupiter creates a fresh test instance per method by default, not a fresh JVM.
- A failing assertion throws; Jupiter records the failure and runs normal per-test cleanup.

## Keep Tests Independent

A test is independent when its result does not change because a different test ran first. The calculator above has no mutable state. A shipment draft is different: adding an item changes its subtotal. If two tests share a draft, they are no longer checking the same inputs they checked when run alone.

Save this example as `src/main/java/com/example/shipping/ShipmentDraft.java`. A draft starts at zero, accumulates item prices, and exposes the resulting subtotal to the shipping calculation.

```java
package com.example.shipping;

public final class ShipmentDraft {
    private int subtotalCents;

    public void addItem(int priceCents) {
        if (priceCents < 0) {
            throw new IllegalArgumentException("item price must not be negative");
        }
        subtotalCents = Math.addExact(subtotalCents, priceCents);
    }

    public int subtotalCents() {
        return subtotalCents;
    }
}
```

The next class is a deliberately failing example, not a test to keep in the passing suite. Both methods expect shipping for a small shipment to cost 500 cents. Each passes in isolation. When both run in the same JVM, the second method sees the first method’s subtotal and brings the total to 5,000 cents.

```java
package com.example.shipping;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class SharedShipmentDraftExampleTest {
    private static final ShipmentDraft DRAFT = new ShipmentDraft(); // Shared and mutable.

    @Test
    void quotesSingleItemShipment() {
        DRAFT.addItem(2_000);

        assertEquals(500, new ShippingFee().quoteCents(DRAFT.subtotalCents()));
    }

    @Test
    void quotesTwoItemShipment() {
        DRAFT.addItem(1_000);
        DRAFT.addItem(2_000);

        assertEquals(500, new ShippingFee().quoteCents(DRAFT.subtotalCents()));
    }
}
```

`final` stops the field from being reassigned. It does not stop `addItem` from changing the referenced object. Because the field is `static`, it belongs to the class rather than a particular test instance. Fresh instances created by Jupiter still reach the same draft.

```mermaid
flowchart TD
    Start["Run both shipment tests"] --> Choice{"How is the draft created?"}
    Choice -->|Static field| Shared["Reuse one draft"]
    Shared --> Accumulate["Carry over the first subtotal"]
    Accumulate --> Fail["Second test sees 5,000 cents"]
    Choice -->|BeforeEach| Fresh["Create a draft per test"]
    Fresh --> Separate["Keep subtotals at 2,000 and 3,000"]
    Separate --> Pass["Both tests see a 500-cent fee"]
```

1. **Run both shipment tests** asks **How is the draft created?** because the two tests both change their fixture.
2. The **Static field** branch leads to **Reuse one draft**. A new test-class instance does not replace that static object.
3. **Reuse one draft** leads to **Carry over the first subtotal**. The draft keeps the price added by whichever test ran first.
4. **Carry over the first subtotal** leads to **Second test sees 5,000 cents**. The quote for that combined subtotal is zero, so the second test’s 500-cent assertion fails.
5. The **BeforeEach** branch leads to **Create a draft per test**. Setup allocates an empty draft before either method adds its own items.
6. **Create a draft per test** leads to **Keep subtotals at 2,000 and 3,000**. One method’s changes are not visible through the other method’s draft.
7. **Keep subtotals at 2,000 and 3,000** leads to **Both tests see a 500-cent fee**. Both subtotals stay below the threshold, regardless of which test runs first.

Save the corrected version as `src/test/java/com/example/shipping/ShipmentDraftTest.java`. Fix the ownership of the data, not the order of the tests.

```java
package com.example.shipping;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class ShipmentDraftTest {
    private ShipmentDraft draft;
    private ShippingFee shippingFee;

    @BeforeEach
    void setUp() {
        draft = new ShipmentDraft(); // Each test owns its subtotal.
        shippingFee = new ShippingFee();
    }

    @Test
    void quotesSingleItemShipment() {
        draft.addItem(2_000);

        assertEquals(500, shippingFee.quoteCents(draft.subtotalCents()));
    }

    @Test
    void quotesTwoItemShipment() {
        draft.addItem(1_000);
        draft.addItem(2_000);

        assertEquals(500, shippingFee.quoteCents(draft.subtotalCents()));
    }
}
```

The cost of allocating these two objects per test is small. The cost of recreating a server or a database per test is not: processes need memory, startup time, and often sockets or disk space. Share expensive resources only when each test can still own or isolate the data it changes. A new Java fixture cannot isolate two tests that write to the same external record.

This becomes visible when a continuous integration server, or CI server, runs the whole suite on every change. A test green on its own can fail beside another class that changes the same state. Turning on parallel execution to shorten the build can make unisolated writes overlap. Sorting the tests or adding delays hides the dependency rather than removing it. When a failure appears only in the suite, first check what the failing case can see that it could not see on its own.

**Key points**
- Fresh test instances do not reset static fields or external resources.
- Put mutable per-test data in a fixture initialized before each test.
- When a test passes alone but fails in the suite, investigate shared state before changing execution order.

## What JUnit Is NOT

In this project, a green run means Surefire reported no test failures or errors. Selected tests can still be skipped or aborted, and a test can catch an assertion error without reporting it. A green run does not tell you whether you selected everything you meant to run, encoded the right business rule, or reproduced the conditions of a deployed checkout.

```mermaid
flowchart TD
    Question["What do you need to verify?"] -->|Build selection| Build["Inspect Maven and Surefire"]
    Question -->|Correct fee| Rule["Check the shipping promise"]
    Question -->|Busy checkout| Load["Measure under representative load"]
```

1. **What do you need to verify?** separates questions that need different evidence. A single successful test run cannot settle all three.
2. **Build selection** leads to **Inspect Maven and Surefire**. Check what compiled, which classes the plugin considered, and what the run actually reported.
3. **Correct fee** leads to **Check the shipping promise**. Compare the asserted amount with the rule customers were given, not just with the amount returned today.
4. **Busy checkout** leads to **Measure under representative load**. Observe the running application with a pattern of concurrent requests that resembles the traffic you need it to serve.

### Not a Build Tool

JUnit neither compiles your application sources nor decides when the `test` phase runs. Maven and its plugins do that work. If the compiler rejects a missing import, changing an assertion cannot fix the problem: no test body has run yet. If a test class never appears in the result list, start with source placement, class naming, and selection rather than debugging `quoteCents`.

### Not an Answer Key

JUnit cannot know whether free shipping starts at $50 or $75. If you change the assertion to expect 500 cents at the cutoff just to make the build green, you teach the suite to accept the bug. A useful expectation has a source outside the implementation, such as the checkout promise or an agreed rule for invalid input. Change that expectation when the rule changes, not when the report turns red.

### Not a Load Test

A load test sends a defined pattern of concurrent requests and measures how the system responds. This unit test makes one in-process Java call at a time. It does not start the Spring application, open a network connection, or exercise the checkout’s database. The fee rule can be correct while customers still time out waiting for a database connection when many checkouts arrive together. Keep the direct fee test for fast feedback about the calculation, and use a running system to investigate capacity.

**Key points**
- Maven owns the build; Jupiter owns execution of Jupiter tests.
- An assertion verifies the expectation you wrote, not the one you intended.
- A passing unit test provides no evidence about checkout capacity.

## Putting It All Together

Prove that the specific test you added can catch the incident that motivated it. A test that fails under the known defect and passes once the defect is fixed gives you evidence that the check is sensitive to the right change. A green run alone cannot distinguish that test from the weak nonnegative-fee check.

```mermaid
flowchart TD
    Change["Temporarily reintroduce the cutoff bug"] --> Target["Run ShippingFeeTest"]
    Target --> Detected{"Did the cutoff test fail with expected 0 and actual 500?"}
    Detected -->|No| Investigate["Restore the fix and investigate the result"]
    Detected -->|Yes| Restore["Restore the inclusive comparison"]
    Restore --> Rerun["Rerun ShippingFeeTest"]
    Rerun --> Passed{"Did all four tests pass?"}
    Passed -->|No| Diagnose["Inspect the focused run"]
    Passed -->|Yes| Suite["Run the full suite"]
```

1. Temporarily change `>=` to `>`, then run `ShippingFeeTest` without starting checkout.
2. Check the report for `startsFreeShippingAtExactlyFiftyDollars`. The expected failure shows an expected fee of 0 and an actual fee of 500.
3. If that failure is missing, restore `>=` and investigate the result. A passing run, a skipped test, or an unrelated failure does not show that the assertion caught the defect.
4. If the test failed for the expected reason, restore `>=` and rerun `ShippingFeeTest`. Confirm that all four tests ran and passed.
5. Run the full suite only after the focused rerun passes. If it does not, inspect its results first.

Use the class filter for the focused runs. After restoring the implementation, run the complete suite from fresh build output:

```bash
mvn -Dtest=ShippingFeeTest test
mvn clean test
```

If the focused run fails, read the method name and compare the two values before looking at the rest of the stack. A failure in `startsFreeShippingAtExactlyFiftyDollars` with a fee of 500 cents points to the inclusive cutoff. An exception before the assertion points elsewhere. For the Maven run, Surefire stores reports in `target/surefire-reports`; check that the test you expected to run is present, especially after renaming or moving a class.

Keep `ShippingFeeTest` and the independent fixture example. Leave the weak, shared-state, and diagnostic examples out of the normal suite. Running the full test suite repeats the shipping checks and gives the next developer a concrete reason when one fails.

**Key points**
- Reproduce the known bug once to show that the test detects it.
- Run the relevant class first, then run the full suite after restoring the fix.
- Read the test name, expected value, and actual value before changing code.
