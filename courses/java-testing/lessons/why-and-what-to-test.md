# Why and What to Test

On Monday, a retailer moves a free-shipping promotion into its checkout service. Orders with a subtotal of at least $50.00 ship free. Smaller orders cost $5.99 to ship. The change looks safe: an engineer places a $60.00 order in a test environment and sees free shipping.

On Tuesday, a customer with a $50.00 basket gets charged $5.99. The Java code uses `>` where the rule says `>=`. The manual check passed because $60.00 gives the same result with either operator.

The team adds checks for $49.99, $50.00, and $50.01. The middle check fails on the old code and passes after the fix. All three run without starting a server. The next engineer can now change how shipping prices are calculated without repeating the checkout by hand.

Then a different bug appears: the calculator returns zero, but the HTTP response omits the shipping fee instead of sending zero. The calculator checks still pass. A check that sends a request through the web layer can catch that bug, but it costs more to set up. The useful question is not “How many tests should we write?” It is “Where can we observe the promise that might break?”

**An automated test is a repeatable check that runs software under stated conditions and compares what it can observe with an independently chosen expectation.**

## Start With the Promise

A promise is something a caller can rely on: a returned value, an error for invalid input, or a change another caller can observe. “A $50.00 basket ships free” is a promise. “The calculator calls a helper named `isEligible`” is not, unless callers are somehow entitled to that call. You can rename or remove a helper without changing the shipping rule.

Begin by writing the promise in the language of the caller. Our checkout sends the merchandise subtotal in cents, before shipping, and receives a shipping fee in cents. A valid subtotal is zero or greater. This lesson uses US dollars only. Storing whole cents as integers lets the examples express $49.99 as `4_999` without involving floating-point rounding. It is not a general design for handling money in multiple currencies.

A *boundary* is a point where the expected behavior changes. Here, `5_000` is the first subtotal that qualifies. `4_999` checks that the promotion does not start one cent too early. `5_000` checks that the promotion includes the threshold. `5_001` checks that it continues beyond the threshold. A separate check at `-1` protects a different promise: invalid input must be rejected, not quietly priced.

```mermaid
flowchart TD
    S["Subtotal in cents"] --> V{"Negative subtotal"}
    V -->|"Yes"| R["Reject the subtotal"]
    V -->|"No"| T{"At least 5000 cents"}
    T -->|"No"| P["Return 599 cents"]
    T -->|"Yes"| F["Return 0 cents"]
```
1. **Subtotal in cents** is the input supplied by checkout. Using cents makes the threshold and the adjacent values unambiguous.
2. **Negative subtotal** is checked first. **Yes** goes to **Reject the subtotal** because a negative subtotal is outside the rule.
3. **No** goes to **At least 5000 cents**. Only valid subtotals reach the promotion decision.
4. **No** goes to **Return 599 cents**, the fee for a valid order below the threshold.
5. **Yes** goes to **Return 0 cents**, which includes exactly `5_000` as well as larger values.

You do not need a test for every possible subtotal. Choose cases that would distinguish the intended rule from plausible mistakes. The three neighboring values earn their place because they expose different mistakes: an early start, a late start, or applying free shipping only at the exact threshold. A second value well above the threshold is less compelling unless it comes from a separate rule or a reported bug.

Risk also changes what earns a test. A wrong label in a staff-only preview and a wrong amount charged to a customer do not justify the same investment. Start with promises whose failure costs money, loses data, blocks a common task, or is hard to detect after deployment. A *regression test* is a check that prevents a known bug from silently returning. The $50.00 case is a good one because it captures the customer’s actual failure, not just the line the team changed.

**Key points**
- Test what a caller can observe, not how a method is organized.
- Choose values that distinguish the intended rule from likely mistakes.
- Give priority to failures with real consequences and bugs that already escaped.

## Turn the Promise Into a Check

A *unit test* exercises a small piece of behavior without depending on systems such as a running server or a database. Here, that unit is the shipping policy. It has one method, no collaborators, and no setup beyond constructing the object. You can test it with plain Java and JUnit Jupiter, the JUnit programming model used for the test examples.

An *assertion* compares an observation with an expectation and fails the test if they differ. The easiest test to read has three parts: arrange the starting conditions, act by calling the software, and assert the result. Each of the tests below uses that shape, but there is no need to label every line when the code already shows the roles clearly.

Put the production class in `src/main/java/com/example/shipping/ShippingPolicy.java`.

```java
package com.example.shipping;

public final class ShippingPolicy {

    public int feeInCents(int subtotalInCents) {
        if (subtotalInCents < 0) {
            throw new IllegalArgumentException("Subtotal must not be negative");
        }
        return subtotalInCents >= 5_000 ? 0 : 599; // Exactly $50.00 qualifies.
    }
}
```

The following is the wrong way to test whether the promotion includes $50.00. The class compiles and the assertion passes for the implementation above. It still passes if the implementation changes to `>`. The flaw is the chosen example, not the assertion syntax. This is a contrast example, not a test you need to keep.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ShippingPolicyHappyPathTest {

    @Test
    void grantsFreeShippingOnSixtyDollarOrder() {
        var policy = new ShippingPolicy();

        int feeInCents = policy.feeInCents(6_000); // Both > and >= give zero here.

        assertEquals(0, feeInCents);
    }
}
```

The right way is to put the rule’s boundary in the tests and state the expected values directly. Put this class in `src/test/java/com/example/shipping/ShippingPolicyTest.java` in a Java 25 project configured to run JUnit Jupiter tests.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class ShippingPolicyTest {

    @Test
    void chargesStandardFeeOneCentBelowThreshold() {
        var policy = new ShippingPolicy();

        int feeInCents = policy.feeInCents(4_999);

        assertEquals(599, feeInCents);
    }

    @Test
    void grantsFreeShippingAtThreshold() {
        var policy = new ShippingPolicy();

        int feeInCents = policy.feeInCents(5_000); // Distinguishes >= from >.

        assertEquals(0, feeInCents);
    }

    @Test
    void grantsFreeShippingOneCentAboveThreshold() {
        var policy = new ShippingPolicy();

        int feeInCents = policy.feeInCents(5_001);

        assertEquals(0, feeInCents);
    }

    @Test
    void rejectsNegativeSubtotals() {
        var policy = new ShippingPolicy();

        assertThrows(IllegalArgumentException.class, () -> policy.feeInCents(-1));
    }
}
```

```mermaid
flowchart LR
    A["Arrange ShippingPolicy"] --> C["Call feeInCents with 5000"]
    C --> O["Observe returned fee"]
    O --> E{"Equals expected zero"}
    E -->|"Yes"| P["Test passes"]
    E -->|"No"| F["Test fails"]
```
1. **Arrange ShippingPolicy** constructs the object the test will call. It does not start Spring or obtain a connection.
2. **Call feeInCents with 5000** exercises the same method checkout uses, at the exact threshold.
3. **Observe returned fee** captures the result. The test does not ask which branch produced it.
4. **Equals expected zero** compares that result with an expectation chosen from the business rule rather than calculated from the implementation.
5. **Yes** leads to **Test passes** because the result matches. **No** leads to **Test fails** because this subtotal did not receive the promised fee.

Use the literal `0` for the threshold expectation. Do not make the test compute an expected fee with a second `>` or `>=` expression. If the reader must inspect the production code to decide what the expected value should be, the test is not an independent check. A few explicit examples give the test something concrete to disagree with.

The negative-input test checks the exception type but not its message. The contract in this example says that negative subtotals are rejected with `IllegalArgumentException`; it does not promise the exact wording. If a public error document instead promises an error code, check that code where it is returned. Asserting incidental wording creates work when someone edits a diagnostic without improving protection against a real failure.

**Key points**
- Arrange the conditions, call the software, and assert what you observe.
- Derive the expectation from the rule, not from the method being tested.
- A passing example is useful only if it can detect a mistake you care about.

## Under the Hood

There is no Spring application context in this test. An *application context* is the runtime container that creates and connects Spring-managed objects. Here the JVM runs a regular method on a regular Java object. JUnit supplies a way to discover that method, call it, and report what happened. Knowing where each responsibility belongs helps when “the test did not run” looks deceptively similar to “the test passed.”

```mermaid
sequenceDiagram
    participant R as Maven test runner
    participant L as Launcher
    participant J as Jupiter engine
    participant T as ShippingPolicyTest
    participant P as ShippingPolicy
    R->>L: Discover selected tests
    L->>J: Discover Jupiter tests
    J-->>L: Return test descriptors
    L-->>R: Return TestPlan
    R->>L: Execute selected plan
    L->>J: Execute Jupiter tests
    J->>T: Create instance and invoke test
    T->>P: feeInCents with 5000
    P-->>T: Return fee
    T-->>J: Return or throw
    J-->>L: Report test result
    L-->>R: Deliver result event
```
1. **Maven test runner** gives **Launcher** a request to discover selected tests. Maven’s Surefire plugin provides the integration with the JUnit Platform for this run.
2. **Launcher** asks **Jupiter engine** to discover the tests it recognizes. Jupiter recognizes the method annotated with `org.junit.jupiter.api.Test`.
3. **Jupiter engine** returns its root descriptor to **Launcher**, with descendants for the class and its selected methods. **Launcher** returns the discovered **TestPlan** to the **Maven test runner**. Discovery does not call the shipping calculator.
4. **Maven test runner** requests execution of the selected plan through **Launcher**. The diagram separates discovery from execution; a runner can also use an execution request that performs discovery.
5. **Launcher** delegates execution of the Jupiter tests to **Jupiter engine**.
6. **Jupiter engine** creates a **ShippingPolicyTest** instance and invokes the selected test method. This example uses Jupiter’s default of a new test instance for each test method.
7. **ShippingPolicyTest** constructs a **ShippingPolicy** and calls `feeInCents` with `5_000`.
8. **ShippingPolicy** returns the fee. It returns `0` for `>=` and `599` for `>` at this input.
9. **ShippingPolicyTest** returns normally if the assertion succeeds. If the values differ, its assertion throws an error back to **Jupiter engine**.
10. **Jupiter engine** reports the test result to the listener supplied by **Launcher**.
11. **Launcher** delivers the result event to the listener used by **Maven test runner**, which can record the outcome in its report and fail the build for a failed test.

**Before the test runs.** Maven compiles production and test sources into separate output directories. `@Test` is an annotation, a marker retained in the compiled class for Jupiter to inspect at runtime. It does not tell the Java compiler to call the method, and it does not change the bytecode of `ShippingPolicy`. If the test cannot compile, execution stops before JUnit has a result to report for that method.

**During discovery.** The JUnit Platform is the layer between tools that want to run tests and engines that know how to run particular kinds of tests. The platform’s `org.junit.platform.launcher.Launcher` coordinates discovery using the `org.junit.platform.engine.TestEngine` interface. The Jupiter implementation is `org.junit.jupiter.engine.JupiterTestEngine`. Each engine describes the tests it finds using `TestDescriptor` objects. For this example, think of a tree: an engine root, a class node, and method nodes beneath it. The launcher exposes the discovered structure as a `TestPlan`. A runner can select a method through a discovery request and inspect the resulting `TestPlan` to see where the method belongs without running it.

**During execution.** With the default Jupiter test-instance lifecycle, the engine creates a fresh instance before each test method. It uses Java reflection, which allows code to construct and invoke members described by runtime metadata, to call the test. Inside the method, `new ShippingPolicy()` and `feeInCents(5_000)` are ordinary Java operations. Jupiter does not create the policy, supply its inputs, or intercept the call. With parallel execution disabled, Jupiter runs the tests sequentially; the test body and its direct call to the policy run on the same thread. Maven may run the tests in a separate JVM from the build itself. That process boundary is separate from whether Jupiter runs test methods concurrently.

**When an assertion disagrees.** `Assertions.assertEquals` compares the two integer values. On a mismatch, it throws `org.opentest4j.AssertionFailedError` with the expected and actual values. For the threshold bug, the diagnostic should show expected `0` and actual `599`. The engine turns the thrown error into a failed execution result. The runner records the result; it does not inspect the shipping algorithm to decide whether the test failed. The test chose the expectation, the assertion signaled the disagreement, and the runner reported it.

**When nothing runs.** A selector identifies the tests a run should consider; an engine must then recognize those tests. A compiler accepting the `@Test` import proves only that the annotation is available to compile against. It does not prove that the Jupiter engine ran the class. When a build is unexpectedly green, check the selected test name, the available engine, and the report’s executed-test count before trusting the result.

### See It Yourself

From a Maven project configured to use JUnit Jupiter, select only the threshold method:

```bash
mvn '-Dtest=ShippingPolicyTest#grantsFreeShippingAtThreshold' test
```

First, run it with `>=` and verify that the report records one executed test. Then temporarily change `>=` to `>` in `ShippingPolicy` and rerun the same command. Check the failure for expected `0` and actual `599`. Restore `>=` and rerun. This small experiment verifies that the runner found the test and that the test detects the specific bug it was written for.

For a closer view, put a breakpoint on the `return` line in `ShippingPolicy.feeInCents` and debug the threshold test from your IDE. The call stack should show `grantsFreeShippingAtThreshold` directly below the policy method, with test invocation frames farther down. The two application frames are the useful ones: the input is `5_000`, and changing a single comparison is enough to change the observed fee.

**Key points**
- Discovery identifies tests; execution is when their Java code runs.
- Jupiter invokes the test, but the test itself constructs and calls the policy.
- Verify that the intended test ran and can detect the intended failure.

## Choose the Smallest Boundary That Can Fail

A *test boundary* is the set of real components that participate in the check. A policy test includes Java code that decides the fee. A web-layer test includes the code and configuration that translate an HTTP request into a Java call and turn the result into a response. An *integration test* checks that real components cooperate where their interaction matters. A test against PostgreSQL, for example, can check whether the application writes and reads a fee correctly through the actual database.

Choose the boundary by asking what could go wrong. A comparison operator can be checked with plain Java. An absent JSON field can only be checked after something turns the Java result into JSON. A fee lost because of a database mapping or schema change can only be checked where the application saves and reads it. Starting more components can expose more kinds of failure, but it can also make a failure harder to locate.

```mermaid
flowchart TD
    Q["Name the failure you need to catch"] --> P{"Failure in fee rule"}
    P -->|"Yes"| U["Policy test"]
    P -->|"No"| H{"Failure in HTTP or JSON"}
    H -->|"Yes"| W["Web-layer test"]
    H -->|"No"| D{"Failure in database storage"}
    D -->|"Yes"| I["Database integration test"]
    D -->|"No"| R["Find the relevant boundary"]
```
1. **Name the failure you need to catch** makes the choice concrete: wrong fee, missing field, lost value, or another observable problem.
2. **Failure in fee rule** asks whether direct inputs and outputs can reveal the defect. **Yes** leads to **Policy test**, where the full set of fee examples is cheap to run.
3. **No** leads to **Failure in HTTP or JSON**. **Yes** leads to **Web-layer test**, where request handling and response serialization are part of the check.
4. **No** leads to **Failure in database storage**. **Yes** leads to **Database integration test**, where the application writes data and reads it back through the real database.
5. **No** leads to **Find the relevant boundary**, because a payment provider or a deployment setting needs a different observation than the three shown here.

For the missing-field bug, this wire-format example states what matters. A response containing `{}` is not equivalent to this response, even though some clients might substitute zero for a missing value. A web check should verify that `shippingFeeInCents` is present and is the JSON number zero.

```json
{
  "shippingFeeInCents": 0
}
```

You do not need to repeat every threshold case through HTTP. Keep the full set of price-rule examples in the policy tests. At the web boundary, choose a case where the conversion adds risk, such as zero disappearing or a negative subtotal being mapped to the wrong response status. Use a broader check when the promise belongs to the broader boundary, not because starting the entire application makes a test more credible.

Broader tests also have operational costs. An application test that starts a server for every case spends time on initialization unrelated to pricing. Tests that share a database row can pass alone and interfere when run together. If a suite is so slow or unreliable that developers rerun it until it turns green, it stops giving dependable feedback. Keep each test’s starting state independent and make it clear which part of the system a failure points to.

Ordinary correctness tests do not establish behavior under load. A checkout may return the right fee every time in isolation and still miss its response-time target when many requests compete for database connections. A *load test* measures behavior under a defined workload. It answers a different question from whether the $50.00 threshold is inclusive. Do not add a stopwatch assertion to the calculator test and treat it as evidence about checkout capacity.

**Key points**
- Include the component that can introduce the failure, not every component you can start.
- Put the detailed input cases at the cheapest boundary that can distinguish them.
- Test integration risks and workload behavior explicitly rather than inferring them from policy tests.

## What Automated Testing Is NOT

```mermaid
flowchart TD
    G["The suite is green"] --> A["Check which tests actually passed"]
    A --> B["Not proof of correctness"]
    A --> C["Not coverage as a target"]
    A --> D["Not a freeze on implementation"]
```
1. **The suite is green** means the runner reported success for the run.
2. **Check which tests actually passed** means verifying that each intended test completed successfully rather than being skipped, aborted, or not selected.
3. **Not proof of correctness** means the result says nothing definitive about inputs and conditions the checks did not exercise.
4. **Not coverage as a target** means reaching a line is not evidence that the test would notice a wrong result from it.
5. **Not a freeze on implementation** means callers should keep getting the promised behavior even when the algorithm or its helpers change.

### A Proof of Correctness

The policy tests do not establish that checkout computed the subtotal correctly. If a $50.00 basket arrives at the policy as `4_999` because of a discount or conversion bug, the policy may correctly charge `599` cents for the input it received. The customer still sees the wrong fee. Protect the subtotal calculation with its own tests, and add a check across the handoff if getting that handoff wrong has meaningful consequences.

Likewise, a test cannot settle an unclear requirement. If product and finance disagree on whether gift cards count toward the threshold, writing one interpretation into a test does not resolve the disagreement. Examples such as “$45.00 of merchandise plus a $5.00 gift card” are useful precisely because they make the missing decision visible before the code turns an assumption into a charge.

### A Coverage Target

*Line coverage* reports which executable lines a test run reached. It is useful for finding code no test touched. It cannot tell whether a test would object to the wrong answer. The following example calls the exact threshold but discards the result.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

class ShippingPolicyExecutionOnlyTest {

    @Test
    void executesThresholdCase() {
        var policy = new ShippingPolicy();

        policy.feeInCents(5_000); // Runs the rule without checking the fee.
    }
}
```

This test can fail if the method throws, but it cannot distinguish `599` from `0`. Compare it with `grantsFreeShippingAtThreshold`, which uses the same input and asserts an expected result. For the same `5_000` case, changing `>=` to `>` changes the fee without skipping the line containing the comparison. A meaningful assertion provides evidence that line coverage cannot.

### A Freeze on Implementation

A *refactor* changes the way code is organized without changing its promised behavior. Suppose you replace the conditional expression with an `if` statement or move `5_000` into a named constant. The boundary tests should pass unchanged because callers still supply the same subtotal and observe the same fee. If a test fails merely because you introduced or renamed a private method, it is constraining a design choice that the caller does not depend on.

Interactions sometimes are observable promises. “A successful checkout submits one charge, not two” matters because the payment system and the customer can observe it. The useful check is about the effect at that boundary, not about how many times an internal pricing helper runs. Ask who would care if the interaction changed. If only the test would notice, it is probably checking the wrong thing.

**Key points**
- A passing run gives evidence for the scenarios it actually exercises.
- Coverage tells you what ran; meaningful assertions tell you what was checked.
- Preserve caller-visible promises while leaving room to change the implementation.

## Putting It All Together

For the promotion change, start with the customer’s report: “A $50.00 basket got charged $5.99 for shipping.” Translate it into the smallest observable contrast: input `5_000`, expected fee `0`, actual fee `599`. Run that check against the broken implementation before fixing it. A failure for the expected reason is more informative than a passing test written after the patch: it proves the new check would have caught the defect.

```mermaid
flowchart LR
    B["Customer charged at 5000 cents"] --> E["Write the zero-fee example"]
    E --> F["Watch it fail with 599"]
    F --> C["Fix the inclusive threshold"]
    C --> P["Watch the policy tests pass"]
    P --> W["Check zero at the HTTP boundary"]
```
1. **Customer charged at 5000 cents** supplies the exact input and explains why the defect matters.
2. **Write the zero-fee example** turns the requirement into an independent assertion against the policy.
3. **Watch it fail with 599** verifies that the test ran and caught the incorrect fee, rather than failing for an unrelated setup problem.
4. **Fix the inclusive threshold** changes the decision at `5_000` from paid to free.
5. **Watch the policy tests pass** checks the fix along with the neighboring values and invalid-input behavior.
6. **Check zero at the HTTP boundary** protects the separate promise that a zero fee appears as a numeric field in the response.

After confirming the targeted check, run the project’s Maven test suite to look for side effects in nearby behavior:

```bash
mvn test
```

Review what runs, not just whether the command succeeds. This command runs the tests bound to Maven’s `test` phase; it does not imply that checks configured for later phases also ran. A project that binds integration checks to later phases needs its normal verification command as well. That distinction matters when the release depends on the HTTP response test but the local command ran only the policy tests.

In code review, ask what bug each new test would catch and whether it fails at a boundary a caller cares about. For this change, the useful answer is specific: the policy tests detect wrong pricing around $50.00, and the web check detects a missing fee field when shipping is free. Those checks give the next engineer a reason to trust a pricing refactor without requiring them to replay the entire checkout or accept a green build on faith.

**Key points**
- Turn a real defect into a test that fails for the same reason.
- Run the narrow check first, then the broader checks affected by the change.
- Keep tests whose failures tell you which promise broke and where to look.
