# Parameterized and Nested Tests

You maintain the shipping rules for a Java checkout. Standard delivery costs 499 cents below a subtotal of 5,000 cents and is free at or above it. Express delivery always costs 999 cents. A negative subtotal is invalid for either method.

The first test checks a subtotal of 6,000 cents. It passes even after someone changes `>=` to `>`. The bug only shows up at exactly 5,000 cents, where a customer who qualified for free delivery is charged 499 cents.

You add tests for 4,999, 5,000, and 5,001 cents. Each repeats the same assertion with different numbers. Before long, the file mixes price checks and invalid-input checks, and you have to read the method bodies to tell which rule each test protects.

The revised suite puts the standard price examples in one method, with one reported result per example. It groups tests under Standard and Express so you can find the failing rule before opening the source.

**A parameterized test runs the same test method separately for each supplied argument set, while a nested test groups related tests inside an enclosing test class.**

## Choose the Examples Before the Annotations

Start with the behavior you want to protect. The **boundary** is the input where a result changes: 5,000 cents for standard delivery. Test immediately below it, at it, and immediately above it. Those three inputs show where the free-delivery rule starts. A second example at 6,000 cents illustrates the same rule as 5,001 but does not help pinpoint the boundary.

For express delivery, 4,999 and 5,000 cents ask a different question: does the standard threshold accidentally affect express pricing? Neither row is meant to discover a separate express threshold. The values are useful because they straddle a decision that must not apply.

```mermaid
flowchart TD
    A["Quote request"] --> B["Validate subtotal"]
    B -->|Negative| C["Reject subtotal"]
    B -->|Nonnegative| D["Select shipping method"]
    D -->|Standard| E["Compare with 5000"]
    D -->|Express| F["Charge 999"]
    E -->|Below| G["Charge 499"]
    E -->|At or above| H["Charge 0"]
```
1. **Quote request** supplies a subtotal in cents and a shipping method. **Validate subtotal** checks the amount before applying a pricing rule.
2. On the **Negative** branch, **Reject subtotal** throws an exception. Neither shipping method can turn a negative amount into a quote.
3. On the **Nonnegative** branch, **Select shipping method** chooses the rule for the requested shipping method.
4. On the **Standard** branch, **Compare with 5000** checks whether the subtotal qualifies for free shipping.
5. On the **Express** branch, **Charge 999** returns the fixed fee without comparing the subtotal with the standard threshold.
6. On the **Below** branch, **Charge 499** returns the standard fee. The 4,999-cent example covers this branch immediately before the boundary.
7. On the **At or above** branch, **Charge 0** returns free delivery. The 5,000- and 5,001-cent examples distinguish equality from a value strictly above the boundary.

Here is the code under test. The shipping method is an `enum`, a type with a fixed set of named values. Subtotals and fees use integer cents so the examples do not depend on decimal rounding.

```java
package com.example.shipping;

public final class ShippingQuote {

    public enum Method {
        STANDARD,
        EXPRESS
    }

    public int feeInCents(int subtotalInCents, Method method) {
        if (subtotalInCents < 0) {
            throw new IllegalArgumentException("Subtotal must not be negative");
        }

        return switch (method) {
            case STANDARD -> subtotalInCents >= 5_000 ? 0 : 499;
            case EXPRESS -> 999;
        };
    }
}
```

The expected fees in the tests should come from the shipping rules, not from another copy of this method. If the test computes its expectation with the same comparison as the implementation, both can be wrong in the same way. A literal `0` next to `5000` gives you something you can review against the customer promise without running any code.

A parameterized test earns its place when you can say, “Only the inputs and expected values change.” A nested class earns its place when its name tells you something every test inside it shares. Neither is required for a single clear example.

**Key points**
- Test just below, at, and just above a boundary when equality matters.
- Use expected values from the rule, not from the implementation.
- Group by behavior; parameterize examples that ask the same question.

## Write the Tests in JUnit Jupiter

JUnit Jupiter is the part of JUnit that supplies `@Test`, `@Nested`, and the programming model for running these tests. In a standalone Maven project, add `org.junit.jupiter:junit-jupiter:6.1.0` with `test` scope. The aggregate dependency supplies the Jupiter API, its parameterized test support, and its engine. Add the following elements inside your existing `pom.xml`.

```xml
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
            <configuration>
                <release>25</release>
            </configuration>
        </plugin>
        <plugin>
            <groupId>org.apache.maven.plugins</groupId>
            <artifactId>maven-surefire-plugin</artifactId>
            <version>3.5.4</version>
        </plugin>
    </plugins>
</build>
```

Put `ShippingQuote` in `src/main/java/com/example/shipping/ShippingQuote.java` and the following class in `src/test/java/com/example/shipping/ShippingQuoteTest.java`. A **fixture** is the set of objects or data a test starts with. Here the fixture is just a new `ShippingQuote`; there is no reason to start a Spring application to check integer comparisons.

```java
package com.example.shipping;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import static com.example.shipping.ShippingQuote.Method.EXPRESS;
import static com.example.shipping.ShippingQuote.Method.STANDARD;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class ShippingQuoteTest {

    private ShippingQuote quote;

    @BeforeEach
    void createQuote() {
        quote = new ShippingQuote();
    }

    @Nested
    class Standard {

        @ParameterizedTest(name = "[{index}] {0} cents costs {1} cents")
        @CsvSource({
            "4999, 499",
            "5000, 0",
            "5001, 0"
        })
        void chargesBySubtotal(int subtotalInCents, int expectedFeeInCents) {
            assertEquals(expectedFeeInCents, quote.feeInCents(subtotalInCents, STANDARD));
        }

        @ParameterizedTest(name = "[{index}] rejects subtotal {0}")
        @ValueSource(ints = {-1, Integer.MIN_VALUE})
        void rejectsNegativeSubtotals(int subtotalInCents) {
            assertThrows(IllegalArgumentException.class,
                    () -> quote.feeInCents(subtotalInCents, STANDARD));
        }
    }

    @Nested
    class Express {

        @ParameterizedTest(name = "[{index}] {0} cents still costs 999 cents")
        @ValueSource(ints = {4_999, 5_000})
        void chargesFixedFee(int subtotalInCents) {
            assertEquals(999, quote.feeInCents(subtotalInCents, EXPRESS));
        }

        @Test
        void rejectsNegativeSubtotal() {
            assertThrows(IllegalArgumentException.class,
                    () -> quote.feeInCents(-1, EXPRESS));
        }
    }
}
```

`@ParameterizedTest` marks a method for repeated execution. An **argument source** supplies the inputs for those executions. `@CsvSource` uses comma-separated fields: each string is one row, and its fields map to method parameters from left to right. For `5000, 0`, Jupiter converts the two fields to `int` values and calls `chargesBySubtotal` with both. `@ValueSource` supplies one value per execution, which fits `chargesFixedFee` because the expected fee never changes.

An **invocation** is one execution of a test method with its supplied arguments. In the display name, `{index}` is the one-based invocation index, `{0}` is the first argument, and `{1}` is the second. The report can identify the 5,000-cent invocation without making you count lines in the source.

`@Nested` marks a non-static inner class as a test group. `Standard` and `Express` each have access to the enclosing instance and its `quote` field. The enclosing `@BeforeEach` method runs before each test in either group, including every parameterized invocation. `@Test` still makes sense for the single express rejection example: one fixed example needs no argument source.

```mermaid
flowchart TD
    A["ShippingQuoteTest"] --> B["Standard"]
    A --> C["Express"]
    B --> D["chargesBySubtotal"]
    B --> E["rejectsNegativeSubtotals"]
    C --> F["chargesFixedFee"]
    C --> G["rejectsNegativeSubtotal"]
    D --> H["4999, 5000, 5001"]
    E --> I["-1, Integer.MIN_VALUE"]
    F --> J["4999, 5000"]
```
1. **ShippingQuoteTest** is the enclosing test class. Its two child groups, **Standard** and **Express**, provide the shipping context for each test name.
2. **Standard** contains **chargesBySubtotal** for valid prices and **rejectsNegativeSubtotals** for invalid inputs. Those are different behaviors, so they have separate methods.
3. **Express** contains **chargesFixedFee** for valid prices and **rejectsNegativeSubtotal** for the single invalid example.
4. **chargesBySubtotal** expands to **4999, 5000, 5001**. Each subtotal has its own expected fee in the corresponding CSV row.
5. **rejectsNegativeSubtotals** expands to **-1, Integer.MIN_VALUE**. Each invocation expects the same exception type.
6. **chargesFixedFee** expands to **4999, 5000**. Both invocations expect 999 cents, while **rejectsNegativeSubtotal** is already a single test and does not expand.

**Key points**
- Use `@CsvSource` for simple rows with several fields and `@ValueSource` for one value per invocation.
- Name invocations so the report identifies the input and, when useful, the expected result.
- Use non-static `@Nested` classes when the group needs the enclosing test’s setup.

## Under the Hood

The **JUnit Platform** is the software layer that discovers tests and asks test engines to run them. A **test engine** interprets a particular test programming model. When you run this class through a JUnit-aware IDE or Maven Surefire, the Platform’s `Launcher` delegates discovery and execution of the Jupiter tests to `JupiterTestEngine`.

During discovery, Jupiter finds `ShippingQuoteTest`, its `@Nested` classes, and their test methods. It represents these as a tree of **test descriptors**: objects that identify tests or containers of tests. Jupiter uses an ordinary test method descriptor for `rejectsNegativeSubtotal`, but a `TestTemplateTestDescriptor` for `chargesBySubtotal`. A **test template** is a method recipe for which Jupiter obtains concrete invocations during execution.

`@ParameterizedTest` carries `@TestTemplate` and registers `ParameterizedTestExtension` through `@ExtendWith`. That extension implements `TestTemplateInvocationContextProvider`, the interface Jupiter uses to ask which invocations a template should have. The extension reads `@CsvSource`, which selects `CsvArgumentsProvider` through `@ArgumentsSource`. The provider parses the CSV records and supplies them as `Arguments` objects, each containing the values for one invocation. The extension supplies an invocation context for each row, including the display name and support for resolving its parameters.

```mermaid
sequenceDiagram
    participant Launch as Launcher
    participant Engine as Jupiter
    participant Ext as Params
    participant Src as CSV
    participant Test as Test
    Launch->>Engine: Discover selected class
    Engine-->>Launch: Return descriptor tree
    Launch->>Engine: Execute tree
    Engine->>Ext: Ask for invocation contexts
    Ext->>Src: Read CSV arguments
    Src-->>Ext: Supply rows
    Ext-->>Engine: Supply invocation contexts
    loop Each invocation
        Engine->>Test: Create instances
        Engine->>Test: Run createQuote
        Engine->>Test: Call with resolved arguments
        Test-->>Engine: Return or throw
        Engine-->>Launch: Report invocation result
    end
```
1. **Launcher** asks **Jupiter**, the `JupiterTestEngine`, to discover the selected class.
2. **Jupiter** returns the descriptor tree to **Launcher**. It includes the nested groups and the parameterized method template, not a list of preconstructed test objects.
3. **Launcher** asks **Jupiter** to execute the tree. When execution reaches the template, it needs the concrete invocations.
4. **Jupiter** asks **Params**, the `ParameterizedTestExtension`, for invocation contexts.
5. **Params** asks **CSV**, the `CsvArgumentsProvider`, for arguments from the annotated source.
6. **CSV** supplies the rows to **Params**. The values from each record stay together so `5000` is not paired with another row’s expected fee.
7. **Params** supplies invocation contexts to **Jupiter**. The engine can schedule each context as its own test and report it by name.
8. For each invocation, **Jupiter** creates the **Test** instances under the default lifecycle. For this nested template, that means an enclosing `ShippingQuoteTest` and an inner `Standard`.
9. **Jupiter** calls `createQuote` on **Test**, preparing the fixture before calling the test method. If the inner class also had a `@BeforeEach`, the enclosing setup would run first.
10. **Jupiter** calls **Test** with the resolved arguments. In the 5,000-cent invocation, the CSV fields have been converted to the two `int` values required by `chargesBySubtotal`.
11. **Test** returns normally or throws. A failed `assertEquals` throws an assertion error that Jupiter records for that invocation.
12. **Jupiter** reports each result through the Platform to **Launcher**. This reporting happens as invocations finish; it is not deferred until all rows pass.

These are two distinct operations: parsing a row gives Jupiter the source values; resolving parameters prepares the values for the Java method call. Jupiter’s **parameter resolution** mechanism uses a `ParameterResolver` supplied for the parameterized invocation to associate arguments with parameter positions and apply the needed conversions. A row with `free` where an `int` is required can therefore fail before the assertion runs. That is a broken test input, not evidence that `ShippingQuote` returned the wrong fee.

The default test instance lifecycle is `TestInstance.Lifecycle.PER_METHOD`. For this suite, each invocation gets a fresh enclosing test instance and, where applicable, a fresh nested instance. The nested object is constructed before `@BeforeEach` runs, so do not read `quote` from a nested constructor or field initializer and assume setup has populated it. Read it in the test method or in nested setup that runs after the enclosing setup.

By default Jupiter does not execute tests in parallel. Supplying three rows does not create three threads. If you enable parallel execution, Jupiter can run eligible invocations on different worker threads. Fresh test instances still do not isolate `static` fields, files, or a database shared outside those instances.

### See It Yourself

Run the class on Java 25 from the Maven project:

```bash
mvn -Dtest=ShippingQuoteTest test
```

In your debugger, run the same class with breakpoints in `createQuote` and `chargesBySubtotal`. Filter your attention to the three times the latter breakpoint is hit: each is preceded by `createQuote`, and the method receives one row’s subtotal and expected fee. Inspect `this` at `createQuote` as those invocations run to see that the enclosing instance changes.

Then temporarily change `>= 5_000` to `> 5_000` in `ShippingQuote`. Rerun the class and inspect the test result tree. The 5,000-cent standard invocation fails with expected `0` and actual `499`; the 4,999- and 5,001-cent invocations still pass. Restore the comparison afterward.

**Key points**
- Discovery finds the template; execution obtains and runs its concrete invocations.
- Each invocation gets its own result and runs its own per-test setup.
- Source values can fail conversion before any application code runs.

## Keep the Suite Useful as It Grows

The cost of adding a row is not just another method call. It includes another fixture setup, any cleanup, and another result to inspect. A fresh `ShippingQuote` is cheap. If you later replace that setup with a database reset or a network request, a review that sees “one method” can miss that the work now happens dozens of times.

Start by avoiding a pattern that looks parameterized but is not: a loop inside `@Test`. Here is the wrong way to express the standard boundary examples. This example is an alternative for comparison, not a class to keep alongside the earlier tests.

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static com.example.shipping.ShippingQuote.Method.STANDARD;
import static org.junit.jupiter.api.Assertions.assertEquals;

class LoopedShippingQuoteTest {

    @Test
    void checksStandardBoundary() {
        ShippingQuote quote = new ShippingQuote();
        int[][] examples = {{4_999, 499}, {5_000, 0}, {5_001, 0}};

        for (int[] example : examples) {
            // The first failed assertion aborts the loop.
            assertEquals(example[1], quote.feeInCents(example[0], STANDARD));
        }
    }
}
```

With the loop, Jupiter sees one test, gives it one result, and runs setup once. If 5,000 fails, the method exits and never tries 5,001. The right way is the earlier `chargesBySubtotal` with `@CsvSource`: the invocations are independent, so a failure at 5,000 does not stop Jupiter from running the 5,001 case under normal execution.

Keep CSV while the values read like small records. Switch to `@MethodSource` when the example needs real Java objects, or when you are tempted to invent a notation that the test method must parse. A **method source** is a Java factory method that returns the test arguments. In the next alternative, each `FeeExample` is a record, a Java type for carrying named values. The test receives that object directly rather than splitting strings into a method and two amounts.

```java
package com.example.shipping;

import java.util.stream.Stream;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;

import static com.example.shipping.ShippingQuote.Method.EXPRESS;
import static com.example.shipping.ShippingQuote.Method.STANDARD;
import static org.junit.jupiter.api.Assertions.assertEquals;

class TypedShippingQuoteTest {

    record FeeExample(
            ShippingQuote.Method method,
            int subtotalInCents,
            int expectedFeeInCents) {
    }

    @ParameterizedTest(name = "[{index}] {0}")
    @MethodSource("feeExamples")
    void quotesDeclaredFee(FeeExample example) {
        ShippingQuote quote = new ShippingQuote();
        assertEquals(example.expectedFeeInCents(),
                quote.feeInCents(example.subtotalInCents(), example.method()));
    }

    static Stream<FeeExample> feeExamples() {
        return Stream.of(
                new FeeExample(STANDARD, 4_999, 499),
                new FeeExample(STANDARD, 5_000, 0),
                new FeeExample(EXPRESS, 5_000, 999));
    }
}
```

The local factory is `static`, which is required for a factory declared in the test class under the default lifecycle. Its rows contain only inputs and expected outputs. Do not make the factory call `feeInCents` to fill in `expectedFeeInCents`, and do not rely on `@BeforeEach` to prepare source data: Jupiter needs the source to produce invocations before it runs setup for them. For two integers alone, the record and factory would be extra code without a clearer test; keep the CSV.

```mermaid
flowchart TD
    A["New example"] --> B{"Same assertion and setup"}
    B -->|No| C["Separate test method"]
    B -->|Yes| D{"Simple values"}
    D -->|Yes| E["ValueSource or CsvSource"]
    D -->|No| F["MethodSource"]
    E --> G["Review cost per invocation"]
    F --> G
```
1. For a **New example**, ask **Same assertion and setup**: does it check the same behavior with the same preparation?
2. If **No**, use a **Separate test method**. A test that alternates between returning a fee and throwing an exception should not branch on an outcome column.
3. If **Yes**, ask **Simple values**: can you represent the arguments directly without adding custom parsing?
4. If **Yes**, use **ValueSource or CsvSource**. Choose one value per invocation or several fields per row, respectively.
5. If **No**, use **MethodSource** so Java constructs the values the method actually accepts.
6. With either source, **Review cost per invocation**. Keep rows that distinguish a rule, boundary, or past bug; remove rows that only repeat the same evidence.

A separate cost appears when tests grow shared state. If one invocation writes a file at a fixed path and another reads it, a clean CI worker may fail where a developer’s machine passes. If both invocations write it concurrently, they can overwrite each other’s data. Keep mutable fixtures local to the invocation. Do not change to `PER_CLASS` just to avoid writing `static` on a factory: under that lifecycle, mutable instance fields can persist from one test to the next.

Also keep reports safe to share. Display names can end up in build logs and test reports. Use invented values such as `5000`, not real customer identifiers or addresses, in argument sources and invocation names. A test report only needs enough data to explain the failure.

**Key points**
- Use framework-reported invocations instead of a loop when each example deserves its own result.
- Pick `@MethodSource` for typed objects, not to hide simple rows in another method.
- Keep argument factories independent of fixture setup and production calculations.
- Count setup and cleanup work per invocation, not per test method.

## What Parameterized and Nested Tests Are NOT

```mermaid
flowchart TD
    A["Readable test suite"] --> B["Examples are not a proof"]
    A --> C["Groups are not a workflow"]
    A --> D["Shared setup is not shared state"]
```
1. A **Readable test suite** makes the cases and their failure messages easy to find; readability does not change what those cases demonstrate.
2. **Examples are not a proof**: a source lists inputs to execute, not every input the method accepts.
3. **Groups are not a workflow**: nesting describes context, not a sequence of business steps that must run in order.
4. **Shared setup is not shared state**: tests can share the code that builds fixtures without sharing the mutable objects it creates.

### Not a Proof for Every Input

Three standard prices can catch the boundary mistake, not prove the formula for every subtotal. If someone adds a separate 10,000-cent rule, the earlier examples will not exercise it. Add examples around that new boundary when it becomes part of the specification. Do not turn a small table into an arbitrary range of values with no stated reason for each row.

### Not an Ordered Workflow

`Standard` is not a step that `Express` needs to complete. A developer should be able to run the express group alone and get the same results. If you need to test a real sequence, such as requesting a quote and then accepting it, put those actions in one test so the sequence is explicit. Do not put the first action in one nested test and make a second test depend on its result.

### Not a Shared Mutable Fixture

The enclosing `@BeforeEach` shares instructions, not a `ShippingQuote` instance. Each run assigns a newly constructed object to the enclosing field. This distinction matters once a fixture records calls or holds data: a test that only passes because another test left an object in the right state is still broken, even if the classes are neatly nested.

**Key points**
- Case selection determines what you cover; annotations do not extend it.
- Every nested test should work when run on its own.
- Reuse fixture construction without reusing mutable fixture instances.

## Putting It All Together

Keep `ShippingQuoteTest` as the main suite. The `Standard` group tells a reader where to find the threshold; its three price rows tell the reader exactly where the change occurs. The `Express` group shows that the same threshold is irrelevant to express pricing. Both groups make rejection visible without hiding that behavior inside a price assertion.

```mermaid
flowchart TD
    A["Shipping rule"] --> B["Choose boundary examples"]
    B --> C["Name behavior groups"]
    C --> D["Run individual invocations"]
    D --> E{"Read the failing case"}
    E -->|Wrong fee| F["Check the pricing rule"]
    E -->|Bad argument| G["Check the test source"]
```
1. Start with the **Shipping rule**: standard shipping becomes free at 5,000 cents, and express shipping does not.
2. **Choose boundary examples** that distinguish below, equal to, and above the threshold. Include invalid input in a separate behavior check.
3. **Name behavior groups** `Standard` and `Express` so a failure identifies the rule before it identifies the data.
4. **Run individual invocations** through Jupiter. Each one gets its own setup and result even though several share one method.
5. **Read the failing case** using its group, method, and invocation name. Determine whether execution reached the assertion or failed while preparing arguments.
6. On the **Wrong fee** branch, **Check the pricing rule** and compare the reported expected and actual amounts with the specification.
7. On the **Bad argument** branch, **Check the test source** for a missing field, wrong parameter order, or value that cannot be converted to the declared type.

At review time, read a row as a sentence: “A standard subtotal of 5,000 cents costs zero cents to ship.” If you have to read the implementation or decode an opaque fixture to understand the sentence, simplify the example or give it a clearer name. If the next rule needs a different assertion or setup, give it its own method instead of adding another column.

**Key points**
- Start with the rule, choose representative examples, then choose the annotations.
- Use nesting to name the context and parameters to distinguish the cases.
- A good failure names the rule and input without requiring a debugger.
