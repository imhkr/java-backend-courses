# Workflows, Jobs and Steps

You change the free-shipping threshold in a Java application from $50 to $60. The code compiles, so you open a pull request, a proposal to merge your change. But a test still expects a $50 order to ship for free.

Your teammate finds the failing test after starting the review. They had to check out your change, select the right Java version, and run Maven themselves. You want that same check to happen before anyone spends time reviewing the code.

You add a file to the repository for GitHub Actions, GitHub’s service for running repository automation. The next time you push to the pull request, GitHub starts a run, one execution of those instructions. It gets the code, selects Java 25, and runs Maven. The failing test is now visible on the pull request.

The next decision is less obvious: should compiling, testing, and running the packaged application all happen together? If you put two operations on separate machines, one cannot simply open the file the other wrote. The structure of the file determines where that boundary falls.

**A GitHub Actions workflow is an automation triggered by an event and organized into jobs. A job that defines steps runs them in order on one runner. A job can also call a reusable workflow instead of defining its own steps.**

## Choose Where the Work Runs

Start with the result you want: one check that tells a reviewer whether the proposed Java change builds and passes its tests. A pull request update is the *event*, the occurrence that starts the automation. The workflow describes what to do in response.

A *runner* is the environment that executes a job. It includes both a machine and the GitHub Actions runner software on it. In this lesson, GitHub supplies the machines. Put operations in the same job when they need the same files or tools. Give work its own job when it needs a different environment, a separate result, or the opportunity to run independently.

```mermaid
flowchart TD
    A["Pull request update"] --> B["Java CI workflow"]
    B --> C["verify job"]
    C --> D["One runner"]
    C --> E["Ordered steps"]
```
1. **Pull request update** starts a run of the **Java CI workflow** because the workflow subscribes to that event.
2. **Java CI workflow** contains the **verify job**, which groups the work needed to check the Java project.
3. **verify job** is assigned **One runner**, so its operations can use the same files and tools.
4. **verify job** has **Ordered steps**, so it can obtain the source and select Java before it invokes Maven.

The useful boundary is not “one job per verb.” Checking out code, selecting a Java version, and building are three different operations, but they belong in one job. Maven needs both the source files and the Java installation that the earlier steps make available. Splitting them into jobs introduces a handoff without solving a problem.

Jobs also give you a place to express dependencies. A *dependency* says one job must wait for another. By default, a dependent job waits for its prerequisite to succeed. Without that relationship, two jobs can run at the same time if runners are available. The order you write their names in the file does not determine which starts first.

That gives you a practical starting point: use one job for one coherent check. Add a second when you can name what it buys you. For example, running your application on Windows requires a different environment from the Linux one, while inspecting the archive Maven just built does not.

**Key points**
- A workflow responds to an event and groups jobs into one run.
- A job is the unit assigned to a runner; its steps share that runner’s files.
- Step order is written as a list; job order comes from dependencies.

## Write the First Workflow

Use a small Maven application so you can see exactly what the workflow is checking. It calculates a shipping fee in cents. An order under `5_000` cents pays `499` cents; an order at or above the threshold pays nothing. The project uses plain Java because no web server or database is needed to demonstrate how a job runs.

The `pom.xml` is Maven’s project descriptor. It names the project, selects Java 25 as the compilation target, and supplies JUnit for the tests.

`pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>shipping</artifactId>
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
            </plugin>
        </plugins>
    </build>
</project>
```

`src/main/java/com/example/shipping/ShippingApplication.java`:

```java
package com.example.shipping;

public final class ShippingApplication {

    private ShippingApplication() {
    }

    public static void main(String[] arguments) {
        System.out.println(standardFeeInCents(4_900));
    }

    public static int standardFeeInCents(int orderTotalInCents) {
        return orderTotalInCents >= 5_000 ? 0 : 499;
    }
}
```

`src/test/java/com/example/shipping/ShippingApplicationTest.java`:

```java
package com.example.shipping;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ShippingApplicationTest {

    @Test
    void chargesShippingBelowTheFreeShippingThreshold() {
        assertEquals(499, ShippingApplication.standardFeeInCents(4_900));
    }

    @Test
    void waivesShippingAtTheFreeShippingThreshold() {
        assertEquals(0, ShippingApplication.standardFeeInCents(5_000));
    }
}
```

From the project root, run the command you want GitHub to run. Use Java 25 and Maven 3.9 or later locally. `--batch-mode` avoids interactive prompts, and `--no-transfer-progress` suppresses dependency download progress lines without hiding build failures.

```bash
mvn --batch-mode --no-transfer-progress verify
```

Maven’s `verify` phase runs the earlier phases needed to compile, test, and package this project. On success, you get `target/shipping-1.0.0.jar`, a Java archive containing the compiled application. On test failure, Maven exits with a nonzero status, the operating system’s signal that the command failed.

Now write the workflow in YAML, an indented notation for named fields and lists. GitHub looks for workflow files in `.github/workflows/`. The file below uses continuous integration, or CI, to build and test the project on qualifying pull request activity. By default, `pull_request` covers opening, reopening, and updating the pull request’s head branch. It does not trigger a run for a pull request with a merge conflict.

`.github/workflows/java-ci.yml`:

```yaml
name: Java CI
on: pull_request

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Set up Java 25
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Verify with Maven
        shell: bash
        run: mvn --batch-mode --no-transfer-progress verify
```

The top-level `name` labels the workflow in GitHub. The `on` field selects the event, and `permissions` lets the job’s GitHub token read repository contents for checkout. Under `jobs`, `verify` is the job’s identifier. `runs-on` selects the runner environment; `ubuntu-latest` is a label for a GitHub-hosted Ubuntu environment, not a pin to one fixed machine image.

Notice the two kinds of step. `uses` invokes an *action*, a packaged implementation of a task. For example, `actions/setup-java@v6` chooses an action and its version reference, and `with` supplies its inputs. In contrast, `run` tells the runner to execute your command with a *shell*, a program that interprets commands. Here that shell is Bash.

```mermaid
flowchart LR
    A["Empty project workspace"] --> B["Checkout"]
    B --> C["Source files"]
    C --> D["Set up Java 25"]
    D --> E["Java 25 selected"]
    E --> F["Verify with Maven"]
    F --> G["Test result and JAR on success"]
```
1. **Empty project workspace** is the fresh working area for this job. **Checkout** places the proposed code there.
2. **Checkout** leaves **Source files** in that working area, including `pom.xml` and the Java sources.
3. Once **Source files** are present, **Set up Java 25** runs next. It does not need to read those files; the workflow puts both prerequisites before Maven.
4. **Set up Java 25** leaves **Java 25 selected** for the steps that follow.
5. With **Java 25 selected**, **Verify with Maven** runs from the project workspace and reads the `pom.xml`.
6. **Verify with Maven** records the **Test result and JAR on success**: the logs show the test outcome, and a successful build leaves the archive on this runner.

The workflow adds no second build script. If a test fails in GitHub, you can start by running the same Maven command from the same revision on your laptop. That does not make the environments identical, but it gives you one build entry point to investigate.

**Key points**
- Put the workflow file in `.github/workflows/` and choose a runner with `runs-on`.
- Use `uses` for a packaged action and `run` for a shell command.
- Keep the local and CI build commands the same unless you have a concrete reason to differ.

## Under the Hood

When you write `on: pull_request`, that line is a rule for GitHub’s service, not a command sent to Bash. GitHub matches a repository event to the workflow, creates a run, and determines which jobs are eligible to start. The `verify` job has no prerequisite, so it can wait for a runner matching `ubuntu-latest` without waiting for another job’s result.

Once a runner receives the assignment, the open-source runner software takes over. It has a listener that receives work and a separate worker process that executes the job. In the diagram, **Step process** means the process executing the current action or command. It is not one process reused for all three steps. The diagram shows the successful path for the three declared steps.

```mermaid
sequenceDiagram
    participant G as GitHub
    participant D as Dispatcher
    participant J as JobRunner
    participant S as StepsRunner
    participant P as Step process
    G->>G: Match event and plan jobs
    G->>D: Assign verify job
    D->>J: Start worker with job
    J->>J: Prepare workspace and steps
    J->>S: Run queued steps
    S->>P: Run Checkout
    P-->>S: Return checkout status
    S->>P: Run Set up Java 25
    P-->>S: Return Java setup status
    S->>P: Run Verify with Maven
    P-->>S: Return shell exit code
    S-->>J: Finish step processing
    J-->>G: Report job result
```
1. **GitHub** matches the pull request event to the workflow and plans its jobs. This is when the `jobs` definition becomes work for this particular run.
2. **GitHub** assigns `verify` to a matched runner. The runner listener’s **Dispatcher**, implemented by `JobDispatcher`, handles that assignment.
3. **Dispatcher** starts a separate `Worker` process and passes it the job request. The worker calls **JobRunner**; the arrow combines those two parts of the handoff.
4. **JobRunner** uses `JobExtension` to prepare the workspace and initialize the steps. The runner prepares the referenced actions and builds the job’s step queue before executing the declared build steps.
5. **JobRunner** hands the queue to **StepsRunner**, which processes the steps in order. In this workflow, a normal step proceeds only if the preceding work succeeded.
6. **StepsRunner** runs **Checkout** through the runner’s action machinery. The **Step process** makes the source files available in the workspace and returns its status.
7. **StepsRunner** next runs **Set up Java 25**. The **Step process** makes the JDK available to subsequent steps and returns its status.
8. **StepsRunner** next runs **Verify with Maven** in a shell. The **Step process** waits for Maven and returns the shell’s exit code.
9. **StepsRunner** finishes processing and returns control to **JobRunner**. The runner can also perform action cleanup as part of finishing the job.
10. **JobRunner** reports the job result to **GitHub**, which records it and uses it to decide whether dependent jobs can proceed.

There are two kinds of state to keep straight. The *workspace* is a directory on the runner. Files written into it, such as the source files and the JAR, remain available to subsequent steps in the same job. A process’s *environment* is different: it is the set of named values that process receives when it starts. Exporting a variable from Bash does not update the runner’s environment for future steps.

That distinction explains why Java setup works across steps. The runner exposes files through `GITHUB_ENV` and `GITHUB_PATH` that actions can use to request environment and executable search path changes for later steps. The Java setup action arranges for later steps to get the selected `JAVA_HOME`, the JDK’s location, and to find its executables on `PATH`. Maven does not inherit an old shell from the setup step; it starts in a newly prepared environment.

For the Maven step, the runner’s `ActionRunner` dispatches the command to `ScriptHandler`. The handler writes the `run` text to a temporary script and starts Bash to execute it. Bash invokes Maven, which runs the build and tests. The runner isn’t interpreting JUnit assertions. It records the script’s output and uses its exit status to determine the step result. That is why a failing assertion becomes a failed Maven step, and why you look at the Maven log for the assertion rather than the job summary alone.

### See It Yourself

Temporarily insert this step after **Set up Java 25** and before **Verify with Maven** in `jobs.verify.steps`:

```yaml
- name: Inspect the job environment
  shell: bash
  run: |
    printf 'Runner OS: %s\n' "$RUNNER_OS"
    printf 'Workspace: %s\n' "$GITHUB_WORKSPACE"
    java -version
    test -f pom.xml
```

Open the run in the repository’s **Actions** tab, select `verify`, and expand the step logs in order. The inspection step is a separate shell, yet it can find both Java 25 and the project file. Then, on a branch you can discard, change `5_000` to `6_000` in the application without changing the tests. Checkout, Java setup, and the inspection still pass. **Verify with Maven** is where the failing assertion is reported.

**Key points**
- GitHub decides when a job can run; the runner executes that job’s step queue.
- Workspace files persist within a job; each `run` step starts a new shell.
- The runner records the command’s result; Maven’s log explains which test failed and why.

## Keep Handoffs Explicit

Suppose you want one more check after Maven succeeds: start the main class from the packaged JAR. This is a *smoke check*, a small execution that confirms the packaged application can start. It does not replace the unit tests. The `-cp` option sets the *classpath*, the locations where Java looks for compiled classes. Pointing it at the JAR checks the packaged class, not the copy in the compiler’s output directory.

```mermaid
flowchart TD
    A["Maven writes the JAR during package"] --> B["Keep the check in verify"]
    A --> C["Move the check to another job"]
    B --> D["Read target on the same runner"]
    C --> E["Start with a fresh workspace"]
    E --> F["Transfer or rebuild the JAR"]
```
1. **Maven writes the JAR during package**, before the `verify` phase. In either layout, the smoke check waits for the Maven command to succeed.
2. **Keep the check in verify** and it can **Read target on the same runner**, because the build and the check share a workspace.
3. **Move the check to another job** and it will **Start with a fresh workspace** on the hosted runner. The prerequisite’s success does not populate that directory.
4. With an empty workspace, **Transfer or rebuild the JAR** before attempting to run it. Transfer is the choice if the check must use the exact file the first job built.

Here is the wrong job layout. The fragment replaces `jobs` in the first workflow. Both jobs have Java 25, so Java setup is not the problem. The second job cannot load the main class from a JAR it never received.

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - run: mvn --batch-mode --no-transfer-progress verify

  run-jar:
    needs: verify # Waits for verify but does not copy target/.
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - run: java -cp target/shipping-1.0.0.jar com.example.shipping.ShippingApplication
```

Here is the simpler fix. Keep the original one-job layout and append this step to `jobs.verify.steps`. It starts the application, which prints `499` for its example order. A later test might assert something about that output; here the check is simply that the packaged main class can run.

```yaml
- name: Run packaged application
  shell: bash
  run: java -cp target/shipping-1.0.0.jar com.example.shipping.ShippingApplication # Reads the JAR built in this job.
```

If a real constraint makes a separate job necessary, have the producing job publish an *artifact*, a file saved outside its runner for retrieval, and have the consuming job download it. That is a data handoff. Keep `needs` as well if the consumer must wait for the producer; the dependency and the transfer solve different problems.

Under load, job boundaries affect both waiting time and work done. Independent jobs can shorten the time to get all results, but each job needs a runner slot and may repeat checkout, tool setup, and dependency downloads. A burst of pull request updates can turn an unnecessary split into more jobs waiting for capacity, even though the Java tests themselves are no slower.

When a workflow feels slow, separate time waiting for a runner from time spent inside steps. If most of the job is spent preparing to run a ten-second check, splitting that check into another job may repeat the most expensive part. If two long checks are independent, running them in parallel may be worth the extra setup. Use the run’s timing to decide rather than treating more jobs as an automatic improvement.

**Key points**
- `needs` orders jobs and gates them on results; it does not move files.
- Keep a check next to its build when it needs the exact local output and no separate environment.
- Split jobs when isolation or parallel execution is worth the extra runner setup.

## What a Workflow Is NOT

### One Shell Session

Sharing a workspace does not mean sharing a shell. A shell variable you export is available to commands started by that shell, not to a later shell started by the runner.

```mermaid
flowchart LR
    A["Build shell"] --> B["JAR on disk"]
    B --> C["Next shell"]
    A --> D["Exported variable"]
    D --> E["Gone when build shell exits"]
```
1. **Build shell** runs Maven, which leaves the **JAR on disk** in the job’s workspace.
2. **JAR on disk** is still available to **Next shell** because both shells use the same workspace.
3. **Build shell** also sets an **Exported variable**. That value belongs to the shell’s process environment, not to the workspace.
4. **Exported variable** is **Gone when build shell exits** as far as the next step is concerned: the runner did not receive a request to pass it on.

This pair of steps is wrong even though both are in the same job. Substitute it for the Maven and packaged-application steps after checkout and Java setup:

```yaml
- name: Build the JAR
  shell: bash
  run: |
    mvn --batch-mode --no-transfer-progress verify
    export SHIPPING_JAR=target/shipping-1.0.0.jar # Only this shell and its child processes receive it.

- name: Run the JAR
  shell: bash
  run: |
    test -n "${SHIPPING_JAR:-}" # Fails because the new shell does not have the variable.
    java -cp "$SHIPPING_JAR" com.example.shipping.ShippingApplication
```

Remove the `export` from the first step. If the next step needs a named value, supply it with `env`, which tells the runner what to put in that step’s environment:

```yaml
- name: Run the JAR
  shell: bash
  env:
    SHIPPING_JAR: target/shipping-1.0.0.jar # The runner supplies this to the new shell.
  run: java -cp "$SHIPPING_JAR" com.example.shipping.ShippingApplication
```

### A Top-to-Bottom List of Jobs

Steps use YAML list entries, each marked by a dash, and the runner processes them in order. Jobs use named entries. Moving `run-jar` below `verify` in the file does not make it wait. In `needs: verify`, `verify` is the identifier beneath `jobs`, not the display name a reviewer sees. If the order matters, write the dependency explicitly.

### A Deployment or Merge Rule

A passing build is evidence that this revision passed the checks you wrote. It does not make the check mandatory for merging, publish the JAR, or deploy a running application. A repository rule can require the check before merge. Publishing or deploying requires steps that actually send the build output somewhere. None of those effects is implied by the name `Java CI`.

**Key points**
- Share files through the workspace within a job; supply shell variables explicitly.
- Use job identifiers in `needs`; visual order in the file does not schedule jobs.
- A passing workflow reports a result; repository policy and delivery are separate decisions.

## Putting It All Together

The shipping example needs only one job. Now suppose this project is a command-line application you support on both Linux and Windows. You want a Linux failure to stop the run before it spends time on Windows. That requirement earns a second job: it uses a different runner environment, checks out the same proposed change, and builds it there.

Replace `.github/workflows/java-ci.yml` with the following to try that layout. Each job has a `timeout-minutes` limit so a stuck command does not occupy its runner indefinitely. Fifteen minutes is an initial limit for this example, not a target build duration; set the limit for a real project after observing normal runs.

```yaml
name: Java CI
on: pull_request

permissions:
  contents: read

jobs:
  verify:
    name: Linux verify
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Set up Java 25
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Verify with Maven
        shell: bash
        run: mvn --batch-mode --no-transfer-progress verify

      - name: Run packaged application
        shell: bash
        run: java -cp target/shipping-1.0.0.jar com.example.shipping.ShippingApplication

  verify-windows:
    name: Windows verify
    needs: verify # Run only after the Linux job succeeds.
    runs-on: windows-latest
    timeout-minutes: 15
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Set up Java 25
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Verify with Maven
        run: mvn --batch-mode --no-transfer-progress verify

      - name: Run packaged application
        run: java -cp target/shipping-1.0.0.jar com.example.shipping.ShippingApplication
```

```mermaid
flowchart TD
    A["Pull request update"] --> B["Linux verify"]
    B -->|success| C["Windows verify"]
    B -->|failure| D["Windows verify skipped"]
    C --> E["Windows job result"]
```
1. **Pull request update** starts the workflow, and **Linux verify** is eligible to run first because it has no prerequisite.
2. If **Linux verify** succeeds, **Windows verify** becomes eligible for a Windows runner. It obtains its own source and tools and produces its own JAR.
3. If **Linux verify** fails, **Windows verify skipped** is the result of the default dependency rule. A skip here does not mean the Windows tests failed; they did not run.
4. When **Windows verify** runs, it produces a **Windows job result** from its own build, tests, and packaged-application check.

Try the threshold change again with this workflow. Locate the failed test under **Linux verify**, then confirm that **Windows verify** was skipped. Restore the threshold and watch both jobs run. Both logs have a step named **Checkout** because each job needs its own copy of the source, not because GitHub retried the first checkout.

The staged layout saves a Windows run when Linux fails. It also delays Windows feedback on a passing change. If both operating-system results matter as soon as possible, remove `needs: verify` and let the jobs run independently when capacity is available. If Windows support is not a requirement, keep the original one-job workflow. In either case, leave the packaged-application check next to the build that produces its JAR.

**Key points**
- Start with one job, then add a job when you can name the boundary it serves.
- Use `needs` when an earlier job’s success should decide whether later work starts.
- Keep steps that consume local build output on the runner that produced it.
