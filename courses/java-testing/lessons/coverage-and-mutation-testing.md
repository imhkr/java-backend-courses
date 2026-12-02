# Coverage and Mutation Testing

A customer places a $50.00 order and gets charged $7.00 for shipping. The policy says shipping is free on orders of $50.00 or more. A change turned “at least $50.00” into “more than $50.00,” and the build passed.

The tests checked a $40.00 order and a $60.00 order. They asserted the correct fee for each, so the coverage report showed that both sides of the shipping decision ran. Neither test checked the one subtotal where the two versions of the rule disagree.

You can expose the gap before the bug ships. Start with the correct rule, deliberately change it to exclude $50.00, and rerun the tests. If they stay green, you have a concrete example of a billing defect the suite would miss.

Add a test that expects free shipping at exactly $50.00. The correct rule passes and the changed rule fails. The coverage report need not move at all: the new case uses a path the old tests already took. What changed is the suite’s ability to tell correct behavior from incorrect behavior.

**Coverage measures which parts of a program your tests execute; mutation testing measures whether those tests detect specific, deliberately introduced changes.**

## Two Questions, Two Reports

```mermaid
flowchart LR
    T["Shipping tests"] --> O["Original fee rule"]
    O --> C["Coverage report"]
    T -->|"Select tests for the change"| M["Run selected tests against the changed fee rule"]
    M -->|"Record the outcome"| R["Mutation report"]
```
1. **Shipping tests** call the **Original fee rule** with known subtotals and compare the returned fees with the policy.
2. The **Original fee rule** contributes execution data to the **Coverage report**, which tells you which parts of the compiled rule ran.
3. PIT selects tests from the same **Shipping tests** suite to **Run selected tests against the changed fee rule**. To attribute a failure to the change, compare the two versions under equivalent conditions, including fixture state and any relevant test order.
4. The **Mutation report** records whether the selected tests detected the change or whether another outcome, such as a timeout, occurred.

A coverage number is meaningful only when you know what it counts. **Instruction coverage** counts executed JVM instructions, the operations in a compiled class. **Line coverage** counts source lines with executable instructions and marks a line as having run if at least one instruction assigned to it ran. **Branch coverage** counts outcomes of decisions such as `if` and `switch`. A line can run without exercising every branch on it, and JaCoCo does not count exception handling as branches.

For the shipping policy, branch coverage answers whether the tests took the paid and free paths. It does not answer which subtotals took either path, whether the fee was asserted, or whether the threshold was right. A missing branch gives you a place to look. A covered branch is not a reason to stop looking.

A **mutant** is a version of the program with one deliberate change. A **mutation operator** defines the kind of change a tool can make, such as moving a comparison from inclusive to exclusive. A mutant is **killed** when a test that passed against the original fails against the change. It **survives** when the tests selected for it run and still pass. PIT can also report **no coverage**: its recorded baseline coverage did not identify any test to run for that mutant.

Use a plain Java module for the example. `ShippingFee` receives an already validated, nonnegative subtotal in cents. It returns a fee in cents. There is no rounding, database, or Spring context to account for when interpreting a result.

`src/main/java/com/example/shipping/ShippingFee.java`:

```java
package com.example.shipping;

public final class ShippingFee {

    public int forSubtotal(int subtotalCents) {
        if (subtotalCents >= 5_000) {
            return 0;
        }
        return 700;
    }
}
```

The build uses JUnit Jupiter to run tests, JaCoCo to record coverage, and PIT to generate and test mutants. A Maven **profile** is a named group of build settings. The `mutation` profile keeps PIT out of ordinary builds. It takes two explicit version pins: one for PIT and one for its JUnit Platform adapter, which connects PIT to the runtime that discovers and runs the Jupiter tests. You do not need either pin for the coverage or manual mutation exercise.

`pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>shipping-quality</artifactId>
  <version>1.0.0-SNAPSHOT</version>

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
      </plugin>
      <plugin>
        <groupId>org.jacoco</groupId>
        <artifactId>jacoco-maven-plugin</artifactId>
        <version>0.8.14</version>
        <executions>
          <execution>
            <id>attach-coverage-agent</id>
            <goals>
              <goal>prepare-agent</goal>
            </goals>
          </execution>
          <execution>
            <id>write-coverage-report</id>
            <phase>verify</phase>
            <goals>
              <goal>report</goal>
            </goals>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>

  <profiles>
    <profile>
      <id>mutation</id>
      <build>
        <plugins>
          <plugin>
            <groupId>org.pitest</groupId>
            <artifactId>pitest-maven</artifactId>
            <version>${pitest.version}</version>
            <dependencies>
              <dependency>
                <groupId>org.pitest</groupId>
                <artifactId>pitest-junit5-plugin</artifactId>
                <version>${pitest.junit.plugin.version}</version>
              </dependency>
            </dependencies>
            <configuration>
              <targetClasses>
                <param>com.example.shipping.ShippingFee</param>
              </targetClasses>
              <targetTests>
                <param>com.example.shipping.*Test</param>
              </targetTests>
              <threads>1</threads>
              <timestampedReports>false</timestampedReports>
              <outputFormats>
                <param>HTML</param>
                <param>XML</param>
              </outputFormats>
            </configuration>
          </plugin>
        </plugins>
      </build>
    </profile>
  </profiles>
</project>
```

**Key points**
- A branch counter records outcomes taken, not whether a decision is correct.
- A survivor names a specific change the current tests did not detect.
- Coverage helps you find unexercised code; mutation helps you inspect the quality of exercised tests.

## Kill the Boundary Mutant

Start with two useful but insufficient tests of behavior: one subtotal comfortably below the threshold and one comfortably above it. The mistake is not writing these cases. The mistake is treating their branch coverage as evidence that the boundary itself works.

`src/test/java/com/example/shipping/ShippingFeeSmokeTest.java`:

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ShippingFeeSmokeTest {

    @Test
    void quotesFeesOnBothSidesOfTheThreshold() {
        var shippingFee = new ShippingFee();

        assertEquals(700, shippingFee.forSubtotal(4_000));
        assertEquals(0, shippingFee.forSubtotal(6_000)); // Both paths run without a test at equality.
    }
}
```

With only this test in place, run the build and open `target/site/jacoco/index.html`. The source view for `ShippingFee` should show both outcomes of its comparison covered. That is a useful baseline: the tests reach the rule and observe its return values.

```bash
mvn -B clean verify
```

Now make a temporary edit to `ShippingFee.java`. This is a manual way to introduce the same behavioral change that a comparison-boundary mutation can introduce in compiled code.

```diff
-        if (subtotalCents >= 5_000) {
+        if (subtotalCents > 5_000) {
```

Run only `ShippingFeeSmokeTest` while the edit is in place:

```bash
mvn -B -Dtest=ShippingFeeSmokeTest clean test
```

Both assertions still pass. The changed rule charges $7.00 at $40.00 and charges nothing at $60.00, just like the original. To distinguish the two rules, supply an input for which their expected results differ.

```mermaid
flowchart TD
    S["Subtotal 5000 cents"] --> O["Original rule: 5000 or more"]
    S --> M["Mutant: more than 5000"]
    O --> Z["Fee is 0 cents"]
    M --> F["Fee is 700 cents"]
    Z --> P["Assertion passes"]
    F --> X["Assertion fails"]
```
1. **Subtotal 5000 cents** goes to the **Original rule: 5000 or more**, which treats equality as eligible.
2. The same **Subtotal 5000 cents** goes to the **Mutant: more than 5000**, which excludes equality.
3. The **Original rule: 5000 or more** produces **Fee is 0 cents**, as the policy requires.
4. The **Mutant: more than 5000** produces **Fee is 700 cents**, because it chooses the paid path.
5. With **Fee is 0 cents**, **Assertion passes** because the test expects free shipping.
6. With **Fee is 700 cents**, **Assertion fails** and exposes the behavior change.

Add cases one cent below, at, and one cent above the boundary. Only equality is necessary to kill this particular mutant. Its neighbors are worth keeping because they specify that the transition happens at exactly 5,000 cents, not just somewhere around it.

`src/test/java/com/example/shipping/ShippingFeeBoundaryTest.java`:

```java
package com.example.shipping;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ShippingFeeBoundaryTest {

    @ParameterizedTest
    @CsvSource({"4999, 700", "5000, 0", "5001, 0"}) // The middle row distinguishes the rules.
    void chargesOnlyBelowTheThreshold(int subtotalCents, int expectedFeeCents) {
        var shippingFee = new ShippingFee();

        assertEquals(expectedFeeCents, shippingFee.forSubtotal(subtotalCents));
    }
}
```

Run the boundary test with the temporary edit still in place. The 5,000-cent case expects `0` and receives `700`. Restore `>=` and run `clean verify` again. Now both test classes should pass. Do not leave the edited rule in the module: the failure is evidence that the test detects the defect, not a new requirement.

```bash
mvn -B -Dtest=ShippingFeeBoundaryTest clean test
```

Notice where the expected values come from. The test lists the fee promised to the customer; it does not calculate the fee with a second copy of the production comparison. If the code and test both derive the expected result using the same mistaken comparison, they can agree while the customer still gets billed incorrectly.

**Key points**
- Tests far from a threshold can cover both branches without checking where the decision changes.
- To kill a behavior-changing mutant, choose an input that produces a different observable result.
- Write the expectation from the policy, not from a copy of the implementation.

## Under the Hood

### How JaCoCo turns execution into a report

When you write `assertEquals(0, shippingFee.forSubtotal(5_000))`, the test invokes a method on a compiled Java class. The JVM does not track which Java source lines that call executed for you. JaCoCo adds that measurement through a **Java agent**, code the JVM can start before the test application. The agent uses **instrumentation**: it adds instructions that record execution without changing the intended fee calculation. One of those recording points is called a **probe**.

```mermaid
sequenceDiagram
    participant M as Maven
    participant J as Test JVM
    participant A as JaCoCo agent
    participant F as ShippingFee
    participant D as jacoco.exec
    M->>J: Start fork with javaagent
    J->>A: Start agent before tests
    J->>A: Pass original class bytes
    A-->>J: Return bytes with probes
    J->>F: Execute test calls
    Note over J,F: Probes set shared flags
    J->>A: Run shutdown hook
    A->>D: Write execution data
    M->>D: Read data in report goal
```
1. **Maven** starts the **Test JVM** through Surefire. The earlier JaCoCo goal `prepare-agent` supplies the `-javaagent` option for that separate process, called a fork.
2. The **Test JVM** starts the **JaCoCo agent** before loading the application classes for the tests. The agent registers a `java.lang.instrument.ClassFileTransformer` with the JVM.
3. As the **Test JVM** loads `ShippingFee`, it passes the original class bytes to the **JaCoCo agent**. At this point the probes do not yet exist in that class.
4. The **JaCoCo agent** returns bytes with probes to the **Test JVM**. The test process defines the class using those bytes; the `.class` file Maven compiled is not rewritten.
5. The **Test JVM** runs the tests, which call **ShippingFee** normally. The tests do not need to ask JaCoCo to record anything.
6. As **ShippingFee** executes in the **Test JVM**, its instrumented code sets flags in a shared probe array. The test thread does the recording; it does not send each event to a separate coverage thread.
7. During normal shutdown, the **Test JVM** runs the **JaCoCo agent** shutdown hook. This is why forcibly terminating a test process can leave missing or incomplete data.
8. The **JaCoCo agent** writes the collected flags to **jacoco.exec**, located at `target/jacoco.exec` in this build.
9. During `verify`, **Maven** runs the report goal, which reads **jacoco.exec** together with the original compiled classes and source information.

JaCoCo’s `org.jacoco.core.instr.Instrumenter` adds probes at selected positions rather than before every source line. For example, a probe at a method exit gives the analyzer evidence that instructions on the only possible route to that exit also ran. Placing probes where that inference is possible keeps the instrumentation smaller than a trace of every instruction.

For each instrumented class, execution data pairs a class identifier derived from the class bytes with a boolean array indexed by probe. A flag means “hit at least once.” Hitting it 10,000 times leaves the same flag set. The resulting data does not tell you which test hit it, how often it ran, or which thread got there first.

At report time, `org.jacoco.core.data.ExecutionDataStore` holds the collected data, and `org.jacoco.core.analysis.Analyzer` analyzes the original class bytes against it. The analyzer reconstructs possible transfers of control between instructions and uses the probe data to infer which instructions and branches executed. Line-number metadata in the compiled class connects those instructions to Java source lines. Without that metadata, instruction coverage can still be useful, but the report cannot map those instructions back to source lines.

The class identifier explains a common CI failure. If the test process runs one set of class bytes and the reporting job recompiles a different set, the old flags do not reliably describe the new instructions. Preserve the original compiled classes alongside the execution data when collection and reporting are split. The same source path or class name is not enough.

### How PIT decides which tests to rerun

PIT does not change your Java files or recompile the application for every candidate. Its Gregor mutation engine works with compiled instructions. For the shipping rule, a candidate describes a particular comparison in `ShippingFee.forSubtotal`, its position in the compiled method, and the operator that changes its boundary. PIT can generate the altered class bytes from that description.

```mermaid
sequenceDiagram
    participant P as PIT coordinator
    participant B as Coverage JVM
    participant W as Mutation JVM
    participant J as JUnit Platform
    P->>B: Start baseline run
    B->>J: Discover and run tests
    B-->>P: Return per-test block coverage and timings
    Note over P: Match each mutant's blocks to tests
    P->>W: Send mutation and test work
    Note over W: Install one mutant at a time
    W->>J: Run selected tests
    W-->>P: Return mutant outcome
```
1. The **PIT coordinator** starts the **Coverage JVM** to measure the original program. This baseline is separate from the JaCoCo report.
2. The **Coverage JVM** uses the PIT adapter for **JUnit Platform** to discover and run the selected tests. The baseline must pass before later failures can be attributed to mutations.
3. The **Coverage JVM** returns per-test bytecode-block coverage and timing data to the **PIT coordinator**.
4. The **PIT coordinator** uses that data to select tests that covered the blocks associated with each mutant. Covering a block does not prove that every instruction in it ran. Timing data helps PIT prioritize the selected tests.
5. The **PIT coordinator** sends a batch of mutations and relevant test work to a **Mutation JVM**. There is no need for a new Maven build for each candidate.
6. The **Mutation JVM** installs one mutant at a time. The comparison changes in the worker process, not on disk and not in the Maven process.
7. The **Mutation JVM** asks **JUnit Platform** to run the selected tests against the change. A failure can settle the result without running all remaining candidates for that mutant.
8. The **Mutation JVM** returns the mutant outcome to the **PIT coordinator**, which collects the results for reporting. A timeout or worker error is not the same evidence as an assertion failure.

The distinction between the two coverage data sets explains why the JaCoCo report cannot drive this loop by itself. JaCoCo uses probe hits to infer which outcomes of the comparison occurred across the run. The aggregate report does not identify which tests reached the comparison, so it cannot tell PIT which tests to rerun. PIT pays for a baseline run that can answer the second question, then spends the rest of its time generating changes and rerunning the tests likely to detect them.

Test selection reduces work, but process boundaries are not the same as test isolation. A worker can handle multiple mutants. A static cache, a port that a test leaves bound, or a committed database row can outlive the test invocation that created it. If a test fails because it inherited such state, its failure does not show that it detected a wrong shipping fee.

### See It Yourself

After a clean build of the original rule, inspect the compiled comparison and its line mapping. This reads the class file on disk, not the copy JaCoCo instrumented inside the test process.

```bash
javap -c -l -p -classpath target/classes com.example.shipping.ShippingFee
```

Look for the conditional jump in `forSubtotal`. If the compiler emits `if_icmplt` to jump to the paid path, read that as “jump when the subtotal is less than 5,000.” The corresponding boundary change to `if_icmple` also jumps at equality. The source describes when shipping is free; the bytecode can express the same decision by jumping when it is *not* free.

Compare the results at that source line. JaCoCo should show both branch outcomes with the smoke test alone. In PIT’s report, look for the conditional-boundary mutation at that comparison: it should survive with the smoke test alone and be killed once the boundary test is included. Compare that specific entry rather than trying to infer what happened from the headline percentages.

**Key points**
- JaCoCo instruments classes at load time and analyzes original class files at report time.
- Probe flags record that code ran, not which test ran it or what it asserted.
- PIT uses a passing baseline and per-test coverage to choose which tests to rerun against changed bytecode.

## Run It in CI Without Slowing Every Build

```mermaid
flowchart TD
    C["Proposed change"] --> V["Clean verification"]
    V -->|"Verification succeeds"| A["Publish coverage report"]
    V -->|"Verification fails"| F["Fix verification failure"]
    A -->|"Risky rule changed"| M["Run focused mutation job"]
    M --> R["Review individual outcomes"]
```
1. A **Proposed change** starts **Clean verification** so the tests and coverage run use classes and execution data from that change.
2. When **Clean verification** passes, **Publish coverage report** makes the source-level evidence available to the reviewer.
3. When **Clean verification** fails, **Fix verification failure** first. Distinguish a build or report failure from a failing test baseline; a test that already fails on the original code is not evidence that a mutant was detected.
4. After **Publish coverage report**, **Run focused mutation job** when a risky rule changes. The report is available for context, but the mutation job collects its own baseline data.
5. After **Run focused mutation job**, **Review individual outcomes** so a meaningful survivor, missing coverage, and an infrastructure failure lead to different actions.

Run `mvn -B clean verify` on ordinary changes. For a service with a large suite, start mutation testing on code where a small logic error has a costly consequence: a fee, an entitlement decision, or a quantity limit. Keep a broader mutation run separate until you know its duration and resource use. A job that developers routinely skip because it blocks unrelated work provides little evidence.

The following script cleans the current Maven build directory and runs the mutation profile. Run it in a separate CI workspace if the coverage job’s build output needs to be preserved. Pin both environment variables in your build configuration. The PIT release must support Java 25 class files, and its adapter must discover tests on the JUnit Platform resolved by this project. When you adopt or upgrade the pair, confirm that it discovers the parameterized boundary test and that the comparison mutant changes from surviving to killed. A successful command alone is not that check.

`ci/run-mutation.sh`:

```bash
#!/usr/bin/env bash
set -eu

: "${PITEST_VERSION:?Set the pinned PIT Maven plugin version}"
: "${PITEST_JUNIT_PLUGIN_VERSION:?Set the pinned PIT JUnit adapter version}"

mvn -B -Pmutation \
  "-Dpitest.version=${PITEST_VERSION}" \
  "-Dpitest.junit.plugin.version=${PITEST_JUNIT_PLUGIN_VERSION}" \
  -Djacoco.skip=true \
  clean test-compile \
  "org.pitest:pitest-maven:${PITEST_VERSION}:mutationCoverage"
```

Run it with `bash ci/run-mutation.sh`. `test-compile` builds the production and test classes without running Surefire first; PIT runs its own baseline. Review the HTML or XML in `target/pit-reports/`. Publish the coverage and mutation reports from separate CI workspaces, or archive the coverage report before running this script locally: `clean` removes the preceding run’s `target` directory.

Mutation cost depends on how many changes the engine generates and how expensive the selected tests are. A one-line pricing change can appear in many tests if every test starts a Spring context and creates an order just to reach the fee calculation. Keep tests of the pure rule close to the rule. Keep integration tests for questions the pure rule cannot answer, such as whether checkout passes the correct subtotal to it.

Start with one mutation thread, as in the sample. Increasing parallelism can reduce elapsed time on an idle runner, but the worker JVMs compete for CPU and host memory. Each worker has its own heap. If tests use an external database, concurrent workers can compete for connections or shared fixtures. A runner under contention can make a slow test look like a nonterminating mutant. Investigate repeated timeouts and worker errors before raising limits or treating them as evidence of test quality.

A review policy can distinguish outcomes without insisting on a repository-wide percentage. For `NO_COVERAGE`, check discovery and filters before writing tests for what may be a configuration issue. For `SURVIVED`, ask whether a valid input reveals a meaningful difference. For `KILLED`, inspect the failing test when the result looks surprising. A failure caused by a fixture collision does not prove that an assertion guards the business rule.

**Key points**
- Get a clean, passing baseline before interpreting mutation results.
- Run focused mutation jobs against high-risk code before widening the scope or increasing concurrency.
- Preserve reports and distinguish a test detecting a defect from a worker failing to complete.

## What a Coverage or Mutation Score Is NOT

```mermaid
flowchart TD
    S["Surviving change"] --> Q["Can a valid caller observe a difference"]
    Q -->|"Yes"| T["Test the public result"]
    Q -->|"No"| I["Explain why the result cannot change"]
    I --> D["Record the reasoning or simplify the code"]
```
1. Start with a **Surviving change**, not the overall percentage, and ask **Can a valid caller observe a difference** somewhere in the method’s supported behavior?
2. If yes, **Test the public result** using an input that separates the original and the mutant. The shipping subtotal of 5,000 cents is such an input.
3. If no, **Explain why the result cannot change**. Check return values and other observable effects rather than assuming that a change in control flow is visible.
4. **Record the reasoning or simplify the code** so the next reviewer does not have to reconstruct the same argument or add a test that enforces an unobservable branch.

### A correctness proof

Some changes are **equivalent mutants**: they change the instructions but not any observable behavior. Consider this separate example, which is not part of the shipping lab’s mutation target:

```java
package com.example.shipping;

public final class FeeFloor {

    public int floorAtZero(int quotedFeeCents) {
        if (quotedFeeCents < 0) { // Changing this to <= sends zero down a different path.
            return 0;
        }
        return quotedFeeCents;
    }
}
```

Changing `< 0` to `<= 0` affects which path runs for zero. But both paths return zero for that input, and neither has a side effect. Negative and positive inputs behave as before. No test of the public result can distinguish the two versions. A survivor like this calls for an explanation or a simplification, not an assertion about which path returned zero.

The opposite limit matters too. Killing every generated mutant would show that the suite detects those changes, not that it detects every plausible bug. The checkout service could pass the subtotal before discounts when the policy requires the subtotal after discounts. Mutating `ShippingFee` alone does not test that handoff.

### A measurement of production traffic

Neither report says how often customers place a $50.00 order, how many requests the service can handle, or what happens when a burst of requests exhausts its connection pool. JaCoCo’s probe flags do not count requests. PIT intentionally reruns a selected set of tests under a workload unlike production traffic. A mutation job that times out on a small CI runner is worth investigating, but it is not a production capacity measurement.

### A quota for tests

Both percentages depend on the denominator. Including generated classes can change the coverage score without changing the tests. Changing mutation operators can add candidates and lower the mutation score even though the suite detects every change it detected before. Conversely, narrowing the scope to well-tested classes can make both numbers rise without improving checkout.

If you enforce a threshold, keep the scope stable and review changes to it as carefully as changes to the threshold itself. A low score can start a conversation. It cannot tell you whether to test the shipping boundary, remove dead code, recover a missing test, or document an equivalent mutant. Read the underlying report before deciding.

**Key points**
- An equivalent mutant cannot be killed by testing behavior that did not change.
- Neither score measures production traffic, capacity, or customer impact.
- Compare scores only when the classes, tests, and measurement rules are comparable.

## Putting It All Together

```mermaid
flowchart LR
    P["Free shipping policy"] --> C["Run coverage"]
    C --> M["Inspect a boundary mutant"]
    M --> T["Add the 5000 cent case"]
    T --> V["Verify original and mutant"]
    V --> R["Review the two reports"]
```
1. The **Free shipping policy** supplies the expected outcome: a customer who spends exactly 5,000 cents pays no shipping fee.
2. **Run coverage** to verify that the current tests reach the decision and take both outcomes. This establishes what the tests execute, not what they can detect.
3. **Inspect a boundary mutant** that can charge shipping at exactly 5,000 cents. Use the manual edit or the corresponding entry in the PIT report.
4. **Add the 5000 cent case** with an expected fee of zero so the test can distinguish the two rules.
5. **Verify original and mutant**: the restored original passes, and the deliberate change fails for the reason you intended.
6. **Review the two reports** together. The branches can stay covered while the previously surviving change is now detected.

For a pull request, that last observation is more useful than “coverage unchanged.” You can tell the reviewer exactly what improved: the suite now rejects a $7.00 fee on an order at the free-shipping threshold. You can also say what the test does not establish: it does not show that the checkout caller selected the right subtotal, or that the service holds up under load.

Use the same sequence for the next rule you change. State the promise to the caller. Use coverage to find what the suite did not execute. Where a path is covered but the stakes are high, inspect a small change that a developer might realistically make. If it survives and violates the promise, add the smallest test that makes the difference observable. Stop when you have addressed the risk, not when every report cell is green.

**Key points**
- Start with the public rule and the defect you would want a test to catch.
- Verify that the test passes on the original and fails on the changed behavior.
- Treat an unchanged coverage score and a newly killed mutant as compatible results.
