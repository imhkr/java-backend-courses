# CI and CD Explained

On Monday, Priya changes the number of books a customer can borrow from three to five. The Java code compiles on her laptop. A teammate merges the change, then discovers that a test still expects the fourth book to be rejected. The team learns that the change is broken only after it reaches the branch everyone builds on.

On Tuesday, the team makes GitHub run the same Maven command for every proposed change. A pull request, which asks reviewers to merge one branch into another, now shows a failed check before anyone merges it. Priya updates the test to reflect the new rule, and a reviewer checks that the sixth book is still rejected.

After the merge, a separate run builds the application from the exact revision on `main`. It saves the JAR, the file containing the compiled Java application. The team can now point to the file it intends to ship instead of asking someone to rebuild from whatever happens to be on their laptop.

There is still a decision to make: should a person approve the move to production, the environment real customers use, or should a passing change go there automatically? Both models can use the same tests and the same JAR. The difference is where the automation stops.

**Continuous integration (CI) is the practice of merging small changes frequently and verifying them automatically; continuous delivery (CD) keeps verified changes ready for an on-demand production deployment, while continuous deployment (also CD) automatically deploys each change that passes the required checks.**

## The Problem CI Solves

The question is not “Does Priya’s code work?” It is “Does Priya’s code work with the changes everyone else is making?” If two developers pass their tests on separate branches, their combined changes can still break a rule. One changes the loan limit; the other changes when a loan counts toward that limit. Neither laptop necessarily sees both changes.

CI makes that integration problem smaller. Developers bring changes together frequently, and an automated build checks a known revision, meaning a specific version of the files recorded by Git. A build compiles source code, runs the checks the project defines, and can package the result. A build does not understand which behavior the business intended. That is why the test should name the rule and why a reviewer still matters.

```mermaid
flowchart LR
    A["Small change"] --> B["Pull request"]
    B --> C["Automated check"]
    C -->|"Fails"| D["Fix the change"]
    D --> B
    C -->|"Passes"| E["Review and merge"]
    E --> F["Check main"]
```
1. **Small change** is one reviewable change to the loan rule. A narrow change makes it easier to trace a failure to its cause.
2. **Pull request** gives reviewers a proposed change and gives GitHub an event on which to start verification.
3. **Automated check** compiles the project and runs its tests. A pass means those checks passed for that run, not that every possible behavior is correct.
4. On **Fails**, **Fix the change** means finding and correcting the failure, then pushing the correction to the same **Pull request** so it can be checked again.
5. On **Passes**, **Review and merge** means a person can review the intent and merge once the repository’s requirements are met. The passing check does not merge the change by itself.
6. **Check main** verifies the revision that actually landed. That revision is the one from which the example will package a candidate.

Use the two checks for different decisions. The pull request check answers whether the proposed change is safe enough to keep reviewing or merge. The `main` check answers whether the revision that actually landed can produce a candidate. Require the verification check in the repository’s merge rules if a failing result must block a merge. If the check must also cover the latest changes on `main`, require the pull request branch to be up to date before merging.

The `main` check is worth keeping even with a required pull request check. The branch can move while reviews are in progress, and the final merged revision can differ from the one an earlier run checked. Finding that difference before packaging is cheaper than finding it during a production incident.

**Key points**
- CI tests changes together; passing tests on separate branches cannot prove the combination works.
- A check reports a result; repository rules decide whether that result blocks a merge.
- Package from the checked revision on `main`, not from a developer’s working copy.

## Build a Java Candidate

A candidate is a packaged version you may choose to deploy. This example uses a bare Java application so you can see the difference between verifying a rule and packaging a program without starting a web server. In a Spring Boot repository, the same workflow can call the project’s Maven build, and the build can package the application as a Boot JAR.

Put `LoanPolicy` in `src/main/java/com/example/library/LoanPolicy.java`. The limit counts active loans before the customer attempts to borrow another book. Four active loans allow a fifth; five active loans do not allow a sixth.

```java
package com.example.library;

public final class LoanPolicy {

    private static final int MAX_ACTIVE_LOANS = 5;

    private LoanPolicy() {
    }

    public static boolean canBorrow(int activeLoans) {
        return activeLoans < MAX_ACTIVE_LOANS;
    }

    public static void main(String[] args) {
        System.out.println(canBorrow(Integer.parseInt(args[0])));
    }
}
```

Put the boundary checks in `src/test/java/com/example/library/LoanPolicyTest.java`. A boundary is the point at which the answer changes. Testing both sides catches a change from `<` to `<=` as well as an accidental return to the old limit.

```java
package com.example.library;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class LoanPolicyTest {

    @Test
    void allowsTheFifthLoan() {
        assertTrue(LoanPolicy.canBorrow(4));
    }

    @Test
    void rejectsTheSixthLoan() {
        assertFalse(LoanPolicy.canBorrow(5));
    }
}
```

The root `pom.xml` is Maven’s project file. It selects Java 25 for compilation, gives the candidate a predictable filename, and declares the JUnit dependency for test code. The Compiler Plugin compiles the Java sources; Surefire runs the unit tests, which exercise a small piece of behavior without an external service. The plugin versions here are pinned examples, not claims about the newest releases.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <groupId>com.example</groupId>
    <artifactId>library</artifactId>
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

Run the build from the repository root with JDK 25 and Maven 3.9 or later. The Maven Wrapper is a set of project files that selects a Maven distribution. Generate it once and commit the resulting `mvnw`, `mvnw.cmd`, and `.mvn/wrapper` files, with `mvnw` executable. Thereafter, local builds and CI use the same wrapper command. The last two lines run the actual JAR on the two inputs; they print `true` and `false`, respectively.

```bash
mvn wrapper:wrapper -Dmaven=3.9.11
./mvnw -B -ntp clean verify
java -cp target/library-1.0.0.jar com.example.library.LoanPolicy 4
java -cp target/library-1.0.0.jar com.example.library.LoanPolicy 5
```

In `.github/workflows/library.yml`, define a workflow, GitHub Actions’ configuration for automated work. An event such as a push requests a workflow run. A job is a group of steps assigned to one runner, the machine that executes them. A step either runs a shell command or invokes an action, a reusable unit of work. The example uses a runner hosted by GitHub and grants the job read access to repository contents; it does not give the job production credentials.

```yaml
name: Library CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  verify:
    name: Verify Java 25
    runs-on: ubuntu-latest
    steps:
      - name: Check out the run revision
        uses: actions/checkout@v7

      - name: Set up Java 25
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Build and test
        run: ./mvnw -B -ntp clean verify

      - name: Store the candidate
        # Upload only on a main push if the preceding steps succeeded.
        if: ${{ success() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}
        uses: actions/upload-artifact@v7
        with:
          name: library-${{ github.sha }}
          path: target/library-1.0.0.jar
          if-no-files-found: error
```

```mermaid
flowchart TD
    A["Pull request or main push"] --> B["Check out revision"]
    B --> C["Set up Java 25"]
    C --> D["Run Maven verify"]
    D -->|"Fails"| E["Failed check"]
    D -->|"Passes"| F["Main push"]
    F -->|"No"| G["Pass without upload"]
    F -->|"Yes"| H["Upload candidate"]
```
1. **Pull request or main push** starts the same workflow in two contexts: a proposal targeting `main`, or a new revision pushed to `main`.
2. **Check out revision** places the files selected for that run in the runner’s workspace. It does not simply take whatever is newest on `main`.
3. **Set up Java 25** makes that JDK available to subsequent steps so Maven uses the intended compiler and runtime.
4. **Run Maven verify** compiles, tests, and packages the project. The `clean` in the command removes earlier build output before verification starts.
5. On **Fails**, **Failed check** records the unsuccessful run. There is no candidate upload.
6. On **Passes**, **Main push** is the decision expressed by the upload step’s condition. Passing Maven is necessary but not sufficient to publish a candidate.
7. On **No**, **Pass without upload** means the pull request was verified and Maven may have produced a local JAR, but that run does not publish it as a candidate.
8. On **Yes**, **Upload candidate** stores the JAR as a workflow artifact, a file attached to the run for later retrieval. If the file is missing or the upload fails, the job does not report success.

That last step is a handoff, not a deployment. An operator can download the run’s candidate to inspect it, and a delivery process could pick it up for further checks. Nothing in this workflow starts or updates a production application.

**Key points**
- Use the same wrapper command locally and in CI.
- Verify pull requests; upload candidates on `main` pushes only after the preceding steps succeed. Check the producer run’s final result separately if delivery requires it.
- An uploaded JAR is a stored result, not a live application.

## Under the Hood

The line `run: ./mvnw -B -ntp clean verify` looks like the whole build. It is actually the handoff from GitHub Actions to your process. To understand a failure, separate what GitHub decides when it creates a run, what the runner prepares before Maven starts, and what Maven and the JVM do once the command is running.

```mermaid
sequenceDiagram
    participant G as GitHub
    participant R as Runner
    participant M as Maven
    participant J as Test JVM
    G->>R: Assign verify job
    R->>G: Fetch run revision
    G-->>R: Return repository objects
    R->>R: Prepare Java 25
    R->>M: Start clean verify
    M->>J: Run loan policy tests
    J-->>M: Return test result
    M-->>R: Return exit status
    opt Main push and preceding steps succeeded
        R->>G: Upload candidate JAR
    end
    R->>G: Report job result
```
1. **Assign verify job:** **GitHub** matches the event to the workflow and schedules its `verify` job. When a compatible **Runner** is available, it receives the job. No Maven process exists while the job is waiting.
2. **Fetch run revision:** **Runner** executes the checkout action, which asks **GitHub** for the Git data needed for the revision selected by the run.
3. **Return repository objects:** **GitHub** supplies that data; checkout uses it to populate the workspace. Later steps read those files, not the files on Priya’s laptop.
4. **Prepare Java 25:** **Runner** executes the setup action. It makes the selected JDK available to subsequent steps, even though each `run` step starts its own shell.
5. **Start clean verify:** **Runner** invokes the wrapper from a shell. The wrapper selects the project’s Maven distribution, and **Maven** reads the project file and starts the build.
6. **Run loan policy tests:** **Maven** compiles the application and test classes. Surefire launches the **Test JVM** to run the tests.
7. **Return test result:** In **Test JVM**, JUnit invokes the test methods and records their outcomes. Surefire receives the results in **Maven**. A failed test normally fails this build before packaging.
8. **Return exit status:** **Maven** exits with a success or failure status. The wrapper and the step shell pass that status to **Runner**. A successful run has already packaged the JAR on disk.
9. In **Main push and preceding steps succeeded**, **Upload candidate JAR** takes the file from **Runner**’s workspace and sends it to **GitHub**’s artifact storage. The runner evaluates the condition before the upload; the job’s final result is not yet known. Pull request runs and failed builds skip the upload.
10. **Report job result:** **Runner** reports the final result to **GitHub**. The job result includes the upload if it ran, not just Maven’s exit status.

At run creation, GitHub records the event and its associated revision and evaluates the workflow’s event filters. The pull request branch filter refers to the target branch, not the contributor’s branch. For a mergeable pull request, the default checkout for this event uses GitHub’s proposed merge revision. For a push to `main`, checkout uses the revision associated with that push. A later push does not turn an earlier run into a build of the new commit.

At job startup, checkout writes the source tree to the job’s workspace. Java setup prepares the JDK before the build step begins. Step shells are separate processes, but steps in the job can share files in the workspace. That is why the upload step can read `target/library-1.0.0.jar` without repeating the build. A later job should not assume it has that same workspace; persist the file and retrieve it explicitly.

At build time, Maven reads `pom.xml` into a project model: the project identity, dependencies, and build configuration. As Maven plans and executes the requested phases, it resolves dependencies and plugins when needed, using the local repository and downloading artifacts as necessary. `clean` clears the build output. On the way to `verify`, compilation produces `.class` files, the test phase runs Surefire, and the package phase creates the JAR. `verify` reaches any checks the project binds to the verification phase; it does not discover new tests just because the phase has that name.

Surefire normally runs tests in a separate JVM process. Surefire finds `LoanPolicyTest` as a candidate test class and supplies it to the JUnit Platform. The Jupiter engine discovers and executes its two `@Test` methods. This example does not enable parallel execution, so its test methods run sequentially. Two workflow runs may still execute at the same time on different runners. Parallel workflow runs and parallel test methods are different sources of concurrency.

Maven’s result is an operating-system exit status: zero means success, nonzero means failure. The runner uses that status to record the step result. It does not scan the log for the word `ERROR` to decide whether the step failed. If you rewrite the shell command so that it returns zero after Maven fails, you can turn a genuine test failure into a passing check.

### See It Yourself

Open a run in GitHub Actions and expand **Check out the run revision**, **Set up Java 25**, and **Build and test** in order. Look for the checked-out revision and the Maven compilation, test, and packaging phases. Compare a pull request run with a `main` push run: the former skips **Store the candidate**, and a successful latter run attaches a downloadable JAR.

To inspect the same build locally, run:

```bash
./mvnw -B -ntp clean verify
printf 'Maven exit status: %s\n' "$?"
```

Run it once unchanged and once with a deliberate local mistake: change `<` to `<=` in `LoanPolicy`. The sixth-loan assertion should fail, and the exit status should be nonzero. Look in `target/surefire-reports` for the test report. Restore `<` before committing. This experiment shows the chain from a wrong business answer to a failed CI check without needing to push a broken change.

**Key points**
- GitHub selects the run revision; the runner prepares an executable workspace from it.
- Maven and the test JVM do the build work; the runner observes its exit status.
- Files survive between steps in the same job; upload the files you need outside it.

## Keep the Signal Trustworthy

A CI signal is trustworthy when a failure stays visible and a pass means the checks you intended actually ran. Under load, the pressure to get a green check grows: reviews queue up, a slow test blocks a merge, or a shared test service is noisy. If people learn to ignore red checks or rerun until they see green, automation no longer protects the branch.

```mermaid
flowchart TD
    A["Failed job"] --> B["Inspect job setup and steps"]
    B -->|"Test assertion"| C["Fix code or test"]
    B -->|"Setup, runner, or network failure"| D["Fix environment or build inputs"]
    C --> E["Verify again"]
    D --> E
    E -->|"Fails"| B
    E -->|"Passes"| F["Return to review"]
```
1. **Failed job** is the symptom. Open the run rather than assuming the code broke.
2. **Inspect job setup and steps** means checking the job-level error if no step started, or finding the first failing step if steps ran.
3. On **Test assertion**, **Fix code or test** means checking the intended loan rule and correcting whichever side is wrong. Do not change the expectation just to match the current output.
4. On **Setup, runner, or network failure**, **Fix environment or build inputs** means investigating the reported blocker, such as a runner startup problem or an unreachable Maven repository.
5. **Verify again** runs the intended checks after a correction or after a known infrastructure problem clears.
6. On **Fails**, return to **Inspect job setup and steps**. The second run may have failed for a different reason. On **Passes**, **Return to review** means the automated evidence is available again, not that human review is unnecessary.

A particularly costly mistake is hiding a failure to keep later diagnostics running. In this wrong version, the shell executes `true` when Maven fails, so the overall command returns zero.

```yaml
- name: Build and test
  # Wrong: true replaces Maven's nonzero result with success.
  run: ./mvnw -B -ntp clean verify || true
```

The right version keeps the build failure and runs a separate diagnostic step. `failure()` lets that step run despite an earlier failure. The directory check matters because a dependency or compilation failure might have prevented Surefire from creating any reports.

```yaml
- name: Build and test
  # Right: preserve Maven's exit status.
  run: ./mvnw -B -ntp clean verify

- name: List test reports on failure
  if: ${{ failure() }}
  run: |
    if [ -d target/surefire-reports ]; then
      ls target/surefire-reports
    fi
```

Treat time spent waiting for a runner separately from time spent building. If a burst of pushes means jobs wait before the first step, speeding up a unit test will not fix the wait already in the queue. If jobs start promptly but the test phase drags, measure that phase. For example, tests that share an external database can pass in isolation and interfere when runs overlap. Isolate their data or their database rather than teaching the team to accept intermittent failures.

Keep delivery permissions separate from verification. A pull request can change a test or build script, and that code executes during verification. It does not need access to credentials that can change production. The workflow shown here reads repository contents and stores a candidate from `main`; the authority to deploy belongs in a separate, restricted stage.

**Key points**
- Diagnose the job setup error or first failing step before changing code or retrying.
- Collect diagnostics without replacing the build’s failure status.
- Measure queue time and execution time separately, and keep production credentials out of CI.

## What CI and CD Are NOT

```mermaid
flowchart LR
    A["Verified candidate"] --> B["Delivery checks"]
    B -->|"Fails"| C["Stop"]
    B -->|"Passes with approval required"| D["Wait for approval"]
    D -->|"Approved"| F["Deploy candidate"]
    B -->|"Passes with automatic release"| F
```
1. **Verified candidate** is the file produced by a passing build. It can be retrieved, but no production process has changed yet.
2. **Delivery checks** decide whether that specific candidate is eligible to deploy. For a real service, one check might start it in a test environment and verify that it responds.
3. On **Fails**, **Stop** means leave production on its current version and investigate the candidate or environment.
4. On **Passes with approval required**, **Wait for approval** means the candidate is ready, but a person must authorize the production change. On **Approved**, **Deploy candidate** uses that same verified file.
5. On **Passes with automatic release**, the process goes straight from **Delivery checks** to **Deploy candidate** without a person approving each release. That is continuous deployment.

### CI Is Not a Nightly Build

A nightly build can run checks that are too costly to run for every proposed change, but it does not replace prompt feedback on integration. If three changes merge before midnight and the build fails, you have three places to look and a branch people may already be building on. Keep a fast check on pull requests and `main` even if you also schedule slower checks.

### Continuous Delivery Is Not an Artifact Upload

The example proves that a JAR can be built and retrieved. It does not prove that the JAR can run with production configuration or that the team knows how to deploy it. Continuous delivery adds a repeatable path from the checked candidate to production. A human approval can be part of that path; rebuilding the application manually after approval should not be.

### Continuous Deployment Is Not Deploying Every Push

Continuous deployment removes a per-release manual decision after checks pass. It does not remove the checks, make pull request builds eligible for production, or turn a failed build into a release. It also does not make deployment risk disappear: an application can pass the tests and still fail to start or misbehave under real traffic. Automatic deployment makes it more important to detect a bad rollout and know how to restore the prior working version.

**Key points**
- Nightly checks can complement frequent integration; they cannot supply its feedback timing.
- Continuous delivery means you can deploy on demand, not merely that a JAR exists.
- Continuous deployment automates the production decision after eligibility checks pass.

## Putting It All Together

Start with the question the team can answer today: “Can we trust this change to join `main`?” Put `./mvnw -B -ntp clean verify` in the pull request check and make that check required. Run it again on `main`. For a successful `main` run, attach the candidate with the revision in its name. You now know which run built it and which tests that run executed.

```mermaid
flowchart LR
    A["Verified main revision"] --> B["Stored JAR"]
    B --> C["Test environment"]
    C -->|"Healthy"| D["Production decision"]
    C -->|"Unhealthy"| E["Keep current version"]
    D -->|"Release allowed"| F["Deploy same JAR"]
    D -->|"Wait"| G["Retain candidate"]
```
1. **Verified main revision** is the exact revision Maven compiled and tested after the change landed.
2. **Stored JAR** is the output of that build. Save the run and revision identity so a later step knows which file it retrieved.
3. **Test environment** is a nonproduction place to run that candidate with realistic dependencies and configuration. Retrieve the stored file instead of rebuilding it.
4. On **Healthy**, **Production decision** applies the team’s release policy. On **Unhealthy**, **Keep current version** means no production change is attempted.
5. On **Release allowed**, **Deploy same JAR** moves the checked bytes to production. On **Wait**, **Retain candidate** means the team can reconsider that version later without compiling it again, provided it remains available.

When you retrieve a candidate, you can record a digest, a fingerprint calculated from the file’s bytes. The commit identifies the source revision; the digest identifies the retrieved file. Compare the candidate against a digest recorded by the trusted build if you need to check that a later stage received the same bytes. Running the digest command alone calculates a value; it does not authenticate the file.

```bash
# Run from the directory containing the downloaded candidate.
sha256sum library-1.0.0.jar
java -cp library-1.0.0.jar com.example.library.LoanPolicy 5
```

This example’s second command prints `false`. It is a small runtime check of the packaged class, not proof that a web service can start or handle traffic. For a service, the corresponding check would start the retrieved candidate with the test environment’s configuration and make a request with a known expected result.

When you add delivery, keep enough history to identify the deployed revision and recover the prior working candidate. An Actions artifact is useful for learning and for handing off a file, but its retention is finite. If you need older versions for recovery, keep them in storage with a retention policy that matches that need. Otherwise, a rollback plan can point to a file that no longer exists.

Start with a human production decision if the team still needs to watch the first few releases and learn how they fail. Automate that decision only when the checks and recovery path justify it. The first improvement is much smaller: when Priya proposes a new rule, the team sees the test result before merging and knows exactly which file it would ship afterward.

**Key points**
- Start with a fast, required pull request check and a separate verification of `main`.
- Build once and carry the same candidate through later checks and deployment.
- Choose manual approval or automatic deployment deliberately, and keep a usable recovery path.
