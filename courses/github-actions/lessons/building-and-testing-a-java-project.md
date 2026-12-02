# Building and Testing a Java Project

Mina changes the order service so customers can add a twenty-fifth item. The limit is supposed to stay at twenty-four. Her editor compiles the code, but she runs only the test for an ordinary three-item order. The boundary test never runs.

The pull request shows a green check. Its GitHub Actions workflow, the file that tells GitHub which commands to run, invokes `mvn -DskipTests package`. Maven, the tool that builds the Java project, produces a JAR, a file containing the compiled application classes. The workflow has proved that the code compiles and packages, not that the limit holds.

The team changes the workflow to run `mvn -B clean verify` on matching pull request events targeting `main`. `verify` is the Maven phase, or named stage in the build, that the team chooses as its finish line. Reaching it means running the earlier phases too, including the one that executes the boundary test.

On the next run, the log names the failing test and shows that an expected exception was not thrown. Mina can run exactly the same command from the project root. After her fix, the test passes and the build reaches `verify`.

**A Java build-and-test workflow checks out a proposed revision, uses a specified Java toolchain, and reports whether the project's Maven verification command passed.**

## Choose What Green Means

Green should answer a question you can state precisely: *Did this revision compile, run the tests this project configured, and complete verification on Java 25?* It does not mean every possible input was tested, and it says nothing about whether the application was deployed. A check is valuable because its promise is narrow enough to inspect.

Keep the build contract in the project. The Project Object Model, or POM, is Maven's configuration file, `pom.xml`. It specifies how to compile the code, which libraries the project needs, and how the tests run. The workflow selects the machine and Java version, then invokes the build. If a teammate needs to read a long shell script in `.github/workflows` to find out which tests count, a local green build and a CI green build can mean different things.

Continuous integration, or CI, checks proposed changes on a shared system. In this example, a pull request asks to merge a change into `main`. The check belongs to the revision the workflow actually checks out. For the normal open, mergeable pull request in this lesson, that revision is GitHub's proposed merge of the change with its base branch, not necessarily the contributor's latest commit by itself.

```mermaid
flowchart TD
    PR["Pull request"] --> Job["Java verification job"]
    Job --> Build["Maven verification"]
    Build --> Result{"Command exit status"}
    Result -->|Zero| Passed["Verification step passes"]
    Result -->|Nonzero| Failed["Verification step fails"]
    Passed -->|No other failures or cancellation| Green["Passing job"]
    Failed --> Red["Failing job"]
```

1. **Pull request** causes GitHub to schedule **Java verification job** when a matching event occurs. This gives the team a check on the proposed change before merging.
2. **Java verification job** checks out the revision, sets up Java, and runs **Maven verification**. Maven reads the project configuration rather than a second set of build rules in the workflow.
3. **Maven verification** returns a **Command exit status**, a number the operating system uses to communicate success or failure.
4. **Zero** means the **Verification step passes**. The job passes if nothing else fails, including post-job cleanup, and the job is not canceled.
5. **Nonzero** means the **Verification step fails**. That makes the job fail because the workflow does not suppress the step failure.

Use one default command in CI and on developer machines. `mvn -B clean verify` runs Maven in batch mode (`-B`), removes previous build output (`clean`), and executes the default build phases through `verify`. Cleaning makes the command useful for reproducing CI when your laptop already has old class files. It does not delete Maven's local repository, the directory where Maven stores downloaded dependencies and plugins.

`verify` is a useful finish line even when the current application has only unit tests. A unit test exercises a small piece of application behavior without starting an external system. In this project, `package` and `verify` run the same tests; there is no extra check bound to `verify`. The difference matters when a project later binds checks to phases after `package` through `verify`: the workflow already reaches those phases. Simply naming the phase does not create those checks.

**Key points**
- Define green in terms of a revision, a Java version, and a command.
- Keep build and test rules in `pom.xml`; let the workflow invoke them.
- `verify` reaches configured checks; it does not invent missing ones.

## Build the Smallest Useful Project

The example is an order limit from a Java backend. It is deliberately a plain Maven project: the limit does not need a Spring context, a database, or a running web server. Keeping that example small makes it clear which work Maven does and which work GitHub Actions does. You can use the same workflow command in a Spring Boot service whose POM configures more work.

```mermaid
flowchart LR
    Pom["pom.xml"] --> Maven["Maven"]
    Main["OrderLimit.java"] --> Compiler["Java compiler"]
    Test["OrderLimitTest.java"] --> Compiler
    Maven --> Compiler
    Compiler --> Classes["Compiled classes"]
    Classes --> Surefire["Surefire"]
    Maven --> Surefire
    Surefire --> Reports["Test reports"]
```

1. **pom.xml** tells **Maven** which Java release, dependencies, and plugin versions to use.
2. **OrderLimit.java** goes to the **Java compiler** as application source. **OrderLimitTest.java** goes to the same compiler as test source in a later phase.
3. **Maven** drives the **Java compiler** through its compiler plugin. The compiler produces **Compiled classes** so subsequent steps can work with bytecode rather than source text.
4. **Compiled classes** become inputs to **Surefire**, the Maven plugin that runs unit tests. **Maven** invokes **Surefire** during the `test` phase of the build.
5. **Surefire** writes **Test reports** so you can inspect which tests ran and which failed, even when Maven stops before packaging.

### Define the build

This `pom.xml` pins the compiler and test execution plugins. A Maven plugin supplies build behavior; a goal is one operation exposed by that plugin. A test dependency supplies code to the tests instead. Here the `junit-jupiter` dependency supplies the API for writing tests and the engine for running them. The `<scope>test</scope>` declaration keeps it off the application's normal runtime classpath, the list of locations from which Java loads classes.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>

  <groupId>com.example</groupId>
  <artifactId>order-rules</artifactId>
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
        <configuration>
          <failIfNoTests>true</failIfNoTests>
        </configuration>
      </plugin>
    </plugins>
  </build>
</project>
```

`maven.compiler.release` sets the compiler's target Java release. It does not install Java or switch the Java installation that launches Maven. The workflow selects a Java Development Kit, or JDK, which contains the compiler as well as the runtime. Those decisions reinforce each other: the runner provides JDK 25 and the POM explicitly compiles for release 25.

With test execution enabled, `failIfNoTests` makes this single-module project fail if no tests are found or reported. Tests reported as skipped, such as methods annotated with `@Disabled`, count toward Surefire's total, so this setting does not guarantee that a test method executed. If one recognized test remains while somebody accidentally renames another test class out of Surefire's discovery patterns, the build can still pass. Also, the setting does not override a deliberate instruction to skip tests.

### Put the boundary in code

Save the production type in `src/main/java/com/example/orders/OrderLimit.java`. The condition allows exactly twenty-four items and rejects larger counts. The lower bound keeps invalid quantities out, but the regression this lesson follows is the upper boundary.

```java
package com.example.orders;

public final class OrderLimit {
    private static final int MAX_ITEMS = 24;

    public void check(int itemCount) {
        if (itemCount < 1 || itemCount > MAX_ITEMS) {
            throw new IllegalArgumentException("An order needs 1 to 24 items");
        }
    }
}
```

Save the test in `src/test/java/com/example/orders/OrderLimitTest.java`. In JUnit Jupiter, `@Test` marks a method for execution by the test engine. `assertDoesNotThrow` and `assertThrows` describe the observed behavior. The two test inputs are adjacent because the policy changes between them.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;

class OrderLimitTest {
    private final OrderLimit orderLimit = new OrderLimit();

    @Test
    void acceptsTwentyFourItems() {
        assertDoesNotThrow(() -> orderLimit.check(24));
    }

    @Test
    void rejectsTwentyFiveItems() {
        assertThrows(IllegalArgumentException.class, () -> orderLimit.check(25));
    }
}
```

The first test catches a rule that rejects a valid twenty-four-item order. The second catches a rule that accepts a twenty-five-item order. Testing only the rejection would miss a change that lowered the limit to twenty-three. Testing only an ordinary three-item order would miss both changes. These tests specify two important examples; they do not claim to cover every possible quantity.

### Run the contract on GitHub

Put this file at `.github/workflows/java-ci.yml`. A job is the group of steps that runs on one machine. A runner is that machine, along with the GitHub Actions software that executes the steps. This job uses a GitHub-hosted Linux runner, not a developer laptop or a deployment host.

```yaml
name: Java CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  verify:
    name: Verify with Java 25
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - name: Check out the revision
        uses: actions/checkout@v7

      - name: Set up Java 25
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Show the build toolchain
        run: mvn --version

      - name: Compile, test, and verify
        run: mvn -B clean verify
```

For `pull_request`, the `branches` filter applies to the destination branch: a change proposed **into** `main` qualifies. The `push` trigger checks the revision that actually lands on `main`. Those are distinct questions, even if they often produce the same result. A passing pull request check is evidence about the tested revision, not a guarantee about a later push.

`mvn --version` records which Maven and Java the build actually uses. The example uses the Maven installation on the runner and expects Maven 3.9 or newer locally. It does not pin the Maven distribution or an exact JDK patch release. If you need to eliminate Maven version drift, use a checked-in Maven Wrapper, the project's `mvnw` script and supporting files, and invoke `./mvnw` both locally and in CI. Pinning the compiler and test plugins in the POM is still useful because the wrapper controls Maven itself, not those plugins.

**Key points**
- Use the POM to declare the Java release, test dependency, and test runner configuration.
- Test both sides of a business boundary so the failure tells you which behavior changed.
- Set up JDK 25 explicitly and log the Java and Maven versions actually in use.
- Check proposed changes and changes that land on `main`; they are not necessarily the same revision.

## Under the Hood

The line `run: mvn -B clean verify` is where responsibility passes from GitHub Actions to Maven. GitHub does not discover JUnit tests, and JUnit does not update a GitHub check. The layers communicate through command execution, files, and process status.

```mermaid
sequenceDiagram
    participant G as GitHub
    participant R as Runner
    participant M as Maven
    participant S as Surefire
    participant J as JUnit
    G->>R: Dispatch verification job
    R->>R: Checkout and set up Java
    R->>M: Run clean verify
    M->>M: Clean and compile sources
    M->>S: Run test goal
    S->>J: Discover and execute tests
    J-->>S: Return test events
    S-->>M: Report test outcome
    M-->>R: Return exit status
    R-->>G: Report job conclusion
```

1. **GitHub** dispatches the verification job to **Runner** after a matching event. The work now has a machine and a revision to build.
2. **Runner** checks out the revision into its workspace and sets up Java. The workspace gives later steps the same project files, and the Java setup makes the selected JDK available to those steps.
3. **Runner** starts **Maven** by running the shell command. Maven, not the runner, interprets `clean` and `verify`.
4. **Maven** cleans old build output and compiles production and test sources. A compile error can end the build here, before any test method runs.
5. **Maven** invokes the test goal in **Surefire** during the `test` phase. That goal has access to compiled tests and their dependencies.
6. **Surefire** asks **JUnit** to discover and execute tests. Discovery finds candidate tests; execution calls the selected test methods and evaluates their assertions.
7. **JUnit** sends test events back to **Surefire**, including the outcome of each test. This lets the build report a method name and a failure instead of only returning a number.
8. **Surefire** writes the test reports and reports the test outcome to **Maven**. Maven proceeds toward `package` and `verify` only if the test step succeeded under the project's configuration.
9. **Maven** returns an exit status to **Runner** through the step's shell. The command succeeds only if Maven completes the requested work without a build failure.
10. **Runner** reports the job conclusion to **GitHub**. That final result is what the pull request displays; it is separate from the per-test details in the build log or report files.

### From workflow file to Maven process

GitHub evaluates the workflow trigger and job configuration before the Java code runs. The runner executes the steps in order. The `uses` steps execute actions, which are packaged units of workflow behavior. Checkout writes the revision into the workspace; Java setup selects a JDK and makes it available through environment settings such as `JAVA_HOME` and `PATH`. The later `run` steps start shell processes that inherit the prepared environment. A Java object from one step does not carry over to another; files and configured environment values do.

The `mvn` launcher starts a Java Virtual Machine, or JVM, to run Maven. Maven builds an effective project model from `pom.xml` and applicable defaults and settings. That model contains the resolved configuration for the work it needs to plan. Maven resolves needed plugin and project dependencies from its local repository or remote repositories. On a fresh runner, a repository access or dependency resolution failure can stop the build before the compiler runs. That is a different failure from a test rejecting twenty-five items.

### From lifecycle phases to test events

A Maven lifecycle is an ordered set of phases. `clean` selects the clean lifecycle through its `clean` phase; `verify` selects the default lifecycle through its `verify` phase. Neither name is a shell script or a single compiler command. Maven maps the phases to plugin goals. For this JAR project, the compiler plugin's `compile` and `testCompile` goals run in `compile` and `test-compile`. The former writes application bytecode under `target/classes`; the latter writes test bytecode under `target/test-classes`. Separating those outputs lets Maven use the application classes during tests without packaging the tests into the application JAR.

In `test`, Maven invokes `surefire:test`. With this configuration, Surefire uses a forked JVM, meaning a child Java process dedicated to running tests. The Maven JVM coordinates the build while the test JVM loads the test classes, application classes, and test dependencies. There is no test parallelism configured in this example. A separate JVM is a process boundary, not a promise that methods run concurrently or that each method gets a fresh process.

Surefire selects test candidates using naming patterns; `OrderLimitTest` matches. Its JUnit Platform provider uses the Platform's `Launcher` interface to coordinate discovery and execution with a `TestEngine`, supplied here by Jupiter. The discovered test plan organizes tests into a hierarchy, so a method belongs to a class and an engine rather than being just an anonymous command. As execution proceeds, events identify tests as they start and finish. The failure of `rejectsTwentyFiveItems` can therefore be attributed to that method, not merely to `OrderLimitTest` or the entire build.

When `check(25)` returns normally, `assertThrows` fails the test because the required exception was absent. Surefire writes its reports under `target/surefire-reports` and fails the goal. Maven stops before packaging in this example. If the tests pass, the lifecycle continues: `package` creates the JAR under `target`, and Maven advances through `verify`. The phases between `package` and `verify` do not start infrastructure here because the POM has not configured goals to do so.

### See It Yourself

Run these commands from the directory containing `pom.xml`. The last command opens the per-class text report after the test has executed.

```bash
mvn --version
mvn -B clean verify
cat target/surefire-reports/com.example.orders.OrderLimitTest.txt
```

Now temporarily change `MAX_ITEMS` from `24` to `25`. Run `mvn -B clean verify` again and look for `rejectsTwentyFiveItems` in the report. The compilation still succeeds because the edit is valid Java. The test fails because the behavior changed. For more detail, use `mvn -B -X clean verify` locally and look for the compiler and Surefire goals in the debug log. Restore the constant afterward.

**Key points**
- GitHub schedules the job; the runner executes steps; Maven plans the build; JUnit runs the tests.
- Maven compiles application and test classes before invoking Surefire.
- Test reports preserve method-level evidence; process status determines whether the workflow step fails.
- If the build stops before Surefire starts, the boundary assertions did not run. Check the first error: for example, POM validation, cleanup, dependency resolution, resource copying, or compilation.

## Diagnose Slow and Misleading Builds

A CI build has two jobs for your team: reject changes that break the contract and make the reason quick to find. A red check with no useful evidence is expensive. A green check that never ran the important tests is worse because it sends people in the wrong direction.

```mermaid
flowchart TD
    Status{"Job result"} -->|Failed| Step["First failed step"]
    Step -->|No named test failure| Log["Step log"]
    Step -->|Named test failure| Report["Named test failure"]
    Status -->|Passed| Count["Test and skip counts"]
    Count -->|Unexpected| Config["Test configuration"]
    Count -->|Expected| Names["Check individual test results"]
    Names -->|Intended tests passed| Evidence["Evidence for this revision"]
```

1. **Job result** sends a failed run to **First failed step**. Begin there rather than with the final job summary, which does not identify the cause.
2. If **First failed step** points to setup or compilation, read the **Step log**. Look for the specific tool, dependency, or source file that failed before drawing a conclusion about tests.
3. If **First failed step** points to a test failure, locate the **Named test failure** in the Maven log or Surefire report. Read the first useful assertion or exception and the input that triggered it.
4. A passing **Job result** sends you to **Test and skip counts**. This example should report two tests and zero skips.
5. Unexpected counts send you to **Test configuration**. Inspect skip flags, source locations, annotations, and discovery rules.
6. Even when the counts match, **Check individual test results** to confirm that `acceptsTwentyFourItems` and `rejectsTwentyFiveItems` both passed. That gives you **Evidence for this revision** without implying that the suite is complete.

### Do not trade away the signal

A team trying to get a package quickly might replace the verification command with the first line below. That's a different command for a different purpose. It is not a faster version of the same check.

```bash
mvn -B -DskipTests package  # Wrong for CI verification: skips test execution.
mvn -B clean verify        # Right for this job: runs the configured tests.
```

`-DskipTests` still allows test compilation in this build, so a broken test import can make the first command fail. A passing result still says nothing about the assertions. Do not confuse “the tests compiled” with “the test engine executed them.” A package-only command can be appropriate when you intentionally need a local JAR without waiting for tests. Use the verification command for the check reviewers rely on.

The other common way to lose the signal is to replace build status with the status of some unrelated command. For example, the first step below prints a message after a build failure but returns the success status of `echo`. The second leaves the build result intact. These are alternatives for a single step, not steps to run together.

```yaml
- name: Wrong - print a message and lose failure
  run: mvn -B clean verify || echo 'Build failed'

- name: Right - keep the Maven exit status
  run: mvn -B clean verify
```

If reviewers need more detail, keep the failing exit status and improve the diagnostic output. Printing a message is not the problem; allowing the message to replace the failure is. A failing check tells the reviewer to stop. A useful log tells the reviewer where to start.

### Separate queue time from build time

When several pull requests are active, a long wait may be time spent waiting for a runner rather than time spent inside Maven. Compare queue time with the durations of checkout, Java setup, and verification before changing anything. A faster test will not make a queued job begin sooner. Conversely, a job that waits on dependency downloads after it starts has a problem that adding test threads will not address.

If `test` dominates verification, look at what the suite actually starts. A boundary rule like `OrderLimit` should not need a spring application context, the object container that creates and wires Spring beans. Nor should it need a database connection. Starting a server or database to exercise a plain conditional adds setup time and gives the test dependencies that can fail even when the rule is correct. Keep tests with external systems for behavior that requires those systems.

Do not add parallel execution just because a job is slow. Parallel tests compete for CPU and memory on the runner. If tests share files, ports, database data, or mutable static fields, running them together can turn a reproducible failure into an intermittent one. First identify whether the time goes to compilation, dependency resolution, or test execution. Only change test concurrency after you know the tests can run independently.

`timeout-minutes: 15` bounds the example job; it is not a prediction of its normal duration. If the job reaches that limit, inspect where it stalled before increasing it. Local success may reflect dependencies already present on disk, a different toolchain, or a process running on your machine that the job never starts. Match the Java and Maven versions from the log and rerun the same command before treating the CI failure as transient.

**Key points**
- Keep test execution enabled and preserve Maven's exit status.
- Read the first failing step, then inspect the named test or the specific build error.
- Distinguish time waiting for a runner from time spent downloading, compiling, or testing.
- Measure before tuning concurrency, and keep unit tests independent of external systems.

## What Java CI Verification Is NOT

This check makes one practical promise: the selected revision passed the configured build and tests. It is not a substitute for deciding which behaviors to test or which checks a change must pass before release.

```mermaid
flowchart LR
    Verify["Passing Maven verification"] --> Proof["Build and configured tests passed"]
    Verify --> Deploy["No deployment implied"]
    Verify --> Coverage["No coverage target implied"]
    Verify --> Replay["No identical environment implied"]
```

1. **Passing Maven verification** yields **Build and configured tests passed** for this revision, with the shown command and configuration.
2. **Passing Maven verification** also yields **No deployment implied**: making a JAR does not move it into a running environment.
3. **Passing Maven verification** yields **No coverage target implied**: executing tests does not by itself measure which lines or branches they exercised or enforce a threshold.
4. **Passing Maven verification** yields **No identical environment implied**: using the same command elsewhere does not reproduce every detail of the runner and its tools.

### Not a deployment

A deployment puts a version of the application into an environment where it can run. This workflow produces `target/order-rules-1.0.0-SNAPSHOT.jar` after a successful build. It does not upload the JAR, start a service, or update a live system. In particular, Maven's `verify` is not a publish command. Keeping those operations separate lets you run verification on every pull request without giving the job deployment credentials.

### Not a coverage guarantee

Code coverage measures which parts of the application were exercised while tests ran. This project does not configure a coverage tool or a minimum threshold. The two tests demonstrate the upper boundary, not the full behavior of `check`. Adding a coverage threshold would help detect unexercised code, but it would not prove the assertions are meaningful. A test that calls `check(24)` and ignores wrong outcomes can exercise a line without verifying the business rule you care about.

### Not an identical replay of a developer machine

The workflow specifies an OS label and Java major version, but the runner image can receive updates, and a Java selector of `'25'` does not fix an exact patch version. It also relies on the Maven distribution available on the runner. `clean` clears the project's build output, not the local dependency state or the operating system. Share the command first. If a failure depends on a specific environment, record the versions and pin the inputs that matter to that failure.

**Key points**
- A built JAR is not a deployed service.
- Passing tests neither measure coverage nor prove that the suite is complete.
- A shared command reduces drift; it does not make two machines identical.

## Putting It All Together

Start with the project, not the workflow file. Put the rule and test in the Maven source directories, set the Java release in `pom.xml`, and run `mvn -B clean verify` locally. A working local build gives you a baseline. A deliberate regression then proves whether your tests protect the behavior you care about.

```mermaid
flowchart TD
    Rule["Change and boundary test"] --> Local["Local verification"]
    Local --> Pull["Pull request verification"]
    Pull --> Decision{"Check result"}
    Decision -->|Failed| Repair["Read failure and fix"]
    Repair --> Local
    Decision -->|Passed| Review["Review and merge"]
    Review --> Main["Verification on main"]
```

1. **Change and boundary test** go together: the change edits application behavior, and the test records where that behavior must switch.
2. **Local verification** runs the full Maven command before you push. It catches a mistake without requiring a runner or a pull request.
3. **Pull request verification** repeats that command on GitHub's selected revision. It gives reviewers shared evidence independent of your working tree.
4. **Check result** tells you whether the configured job succeeded. A failure needs investigation; a success is one input to the review.
5. A **Failed** check goes to **Read failure and fix**. Reproduce the relevant failure, repair the behavior or build configuration, then return to **Local verification** before pushing again.
6. A **Passed** check goes to **Review and merge**. Review still checks that the rule, the test inputs, and the workflow match the intended change.
7. **Review and merge** leads to **Verification on main** via the push trigger. That job verifies the actual revision that landed.

For a practical first run, use this sequence with the files in the lesson:

```bash
mvn -B clean verify
mvn -B -Dtest=OrderLimitTest#rejectsTwentyFiveItems test
mvn -B clean verify
```

The first command establishes the baseline. Between the first and second commands, temporarily set `MAX_ITEMS` to `25`; the focused command should then fail at the named test. Restore `24` before running the third command. That final command checks both tests and completes the same phases that CI runs. The focused command is a way to investigate the failure quickly, not a replacement for the final check.

After you open a pull request into `main`, inspect **Verify with Java 25**. The toolchain step should identify Java 25, and the Maven test summary should show both methods executed. When investigating a deeper discrepancy, note the revision the checkout step used. If your local branch passes but the proposed merge fails, you may be comparing different code, not different Maven behavior.

If your team wants this check to prevent merges, configure the repository's merge rules to require it. The workflow file defines how the job runs; it does not by itself make the check mandatory. The useful end state is straightforward: a developer knows the command to run, a reviewer knows what green means, and a failure shows which behavior or build step needs attention.

**Key points**
- Prove that a deliberate regression makes the intended test fail.
- Use focused test commands to debug and the full verification command to finish.
- Check the toolchain, test count, and revision when local and CI results disagree.
- Require the check in repository merge rules if it must block merges.
