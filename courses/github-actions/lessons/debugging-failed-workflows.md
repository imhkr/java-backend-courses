# Debugging Failed Workflows

On pull request 482, the Orders team changes how its Java application normalizes order references. The build runs a test that expects `" ab-42 "` to become `"AB-42"`. Maven reports a failed assertion, but GitHub shows the check as passed. A check is the result GitHub displays against a commit; this one is required for merging.

The team opens the GitHub Actions workflow, the YAML file that defines what GitHub runs. Its verification command pipes Maven’s output through `tee`, a program that copies output to both the log and a file. Maven fails, `tee` succeeds, and the shell reports the success of the last command. GitHub never receives Maven’s failure.

The team removes the pipe. Now the check goes red, but the step that uploads test reports is skipped. Its condition asks whether verification failed without telling GitHub that the step is allowed to run after a failure.

With both fixes in place, the check stays red and the failed assertion is available in a small downloadable report. Nobody has to broaden the job’s permissions, print its environment, or rerun it until the badge changes.

**Workflow debugging is tracing a GitHub Actions result back to the first event, decision, or process that explains it.**

## Find the First Failure

Start with the result you expected: “Pull request 482 should have a `verify-java` check for this commit.” A *run* is a particular execution of a workflow. A *job* is a unit of work scheduled on a *runner*, the machine and agent that execute it. A *step* is one command script or reusable unit called an *action* within a job. A missing run and a failed step are different problems. Only one can have a Maven log.

```mermaid
flowchart TD
    A["Expected check"] --> B{"Run exists?"}
    B -->|"No"| C["Inspect event and filters"]
    B -->|"Yes"| D{"Did the job start?"}
    D -->|"No"| E["Read job status and investigate the cause"]
    D -->|"Yes"| F["Read steps in order"]
    F --> G{"Any failed step?"}
    G -->|"Yes"| H["Find first causal error"]
    G -->|"No"| I["Check executed work"]
```
1. Start at **Expected check** by naming the workflow, commit, and job you expected to see.
2. At **Run exists?**, look for an execution associated with the event that should have triggered the workflow.
3. If no run exists, **Inspect event and filters**. A workflow that did not match the event cannot produce step logs.
4. If a run exists, ask **Did the job start?**. A run can contain jobs that never execute.
5. If the job did not start, **Read job status and investigate the cause**. For a skipped job, inspect its `if` and `needs`; for a waiting or queued job, check environment protection or runner availability.
6. If the job did start, **Read steps in order**, including the runner’s setup steps before your own commands.
7. At **Any failed step?**, check both the recorded step results and what the commands actually reported.
8. If a step failed, **Find first causal error**. A Maven summary at the bottom may only repeat a test, compiler, or dependency error from earlier in the log.
9. If no step failed, **Check executed work**. A command may have been skipped, or a wrapper may have discarded its failure.

Record the run ID and attempt number before anyone reruns the job. The run ID identifies the run; the attempt number distinguishes its original execution from reruns. Also record the triggering event and, if the job reached checkout, the commit it actually tested. On a `pull_request` run, the default checkout can test a GitHub-generated merge commit rather than the contributor’s branch tip. The checked-out commit is the one you need when reproducing a failure.

With the GitHub CLI authenticated for the repository, start with the run summary. The example ID is a placeholder; use the ID from the run you are investigating.

```bash
gh run list --workflow verify.yml --limit 10
RUN_ID=123456789
gh run view "$RUN_ID" --json event,headSha,status,conclusion,url
gh run view "$RUN_ID" --attempt 1 --log-failed
```

The last command is a shortcut, not a complete record. It cannot find a Maven failure inside a step that GitHub marked successful. Use `gh run view "$RUN_ID" --attempt 1 --log` when work appears to have passed incorrectly or when a setup message provides context for the failure.

If an expected job is skipped, inspect its `if` condition and its `needs` dependencies. By default, a job that depends on a failed or skipped job does not run. If the job is queued, check the requested runner labels and whether a matching runner is available. If the run shows a deployment approval wait, check the environment’s protection rules. Changing the Maven command fixes none of those conditions.

**Key points**
- Classify the result before opening application logs: missing, waiting, skipped, failed, or falsely green.
- Record the run ID, attempt, event, and actual checked-out commit.
- Find the first causal error, not just the last error line.

## Make Failures Visible

Use a small Java project to separate a real test failure from the workflow’s handling of it. This example uses Maven, Java 25, and JUnit. The Spring Boot parent manages the build’s dependency and plugin versions; the test itself does not need to start Spring.

Save this as `pom.xml`:

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>orders</artifactId>
    <version>1.0.0-SNAPSHOT</version>
    <properties>
        <java.version>25</java.version>
        <junit-jupiter.version>6.1.0</junit-jupiter.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
            <scope>test</scope>
        </dependency>
    </dependencies>
</project>
```

In `src/main/java/com/example/orders/OrderReference.java`, strip surrounding whitespace and uppercase the reference without depending on the machine’s default locale.

```java
package com.example.orders;

import java.util.Locale;

public final class OrderReference {

    private OrderReference() {
    }

    public static String normalize(String reference) {
        return reference.strip().toUpperCase(Locale.ROOT);
    }
}
```

In `src/test/java/com/example/orders/OrderReferenceTest.java`, assert the exact value, including the absence of spaces.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class OrderReferenceTest {

    @Test
    void stripsSurroundingWhitespaceAndUppercasesReference() {
        assertEquals("AB-42", OrderReference.normalize(" ab-42 "));
    }
}
```

To reproduce the regression locally, temporarily remove `.strip()` and run the focused test. Then run the same command the workflow uses. Maven’s `verify` phase includes earlier phases such as compilation and unit testing. Both commands should fail with the regression and succeed when you restore `.strip()`.

```bash
mvn -B -ntp -Dtest=OrderReferenceTest test
mvn -B -ntp verify
```

### Two Ways to Lose the Evidence

This is the original verification step. On a GitHub-hosted Linux runner with no shell override, the default Bash invocation does not enable `pipefail`. That Bash option makes a pipeline fail when a command in it fails, rather than reporting only the last command’s status.

```yaml
steps:
  - name: Verify
    id: verify
    run: mvn -B -ntp verify | tee verify.log # Without pipefail, tee can hide Maven's failure.
```

Once the verification step propagates Maven’s exit status, the next mistake becomes visible. The upload step below has a condition, but it does not contain a *status-check function*, a function that tests execution state. GitHub applies an implicit `success()` to such a condition, so the step is skipped after verification fails.

```yaml
steps:
  - name: Upload failed test reports
    if: ${{ steps.verify.outcome == 'failure' }} # Implicit success() still blocks this step.
    uses: actions/upload-artifact@v7
    with:
      path: target/surefire-reports/TEST-*.xml
```

### Keep the Failure and the Report

Use the following `.github/workflows/verify.yml`. An *artifact* is a file GitHub stores separately from the job log. Here the upload contains only XML reports from Maven Surefire, the plugin that runs the unit tests. The workflow does not need a second copy of the console log.

```yaml
name: Verify Java

on:
  push:
  pull_request:

permissions:
  contents: read

jobs:
  verify-java:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - name: Check out source
        uses: actions/checkout@v7
        with:
          persist-credentials: false

      - name: Set up Java
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Record toolchain
        id: toolchain
        shell: bash
        run: |
          tested_sha=$(git rev-parse HEAD)
          printf 'Tested commit: %s\n' "$tested_sha"
          printf 'tested_sha=%s\n' "$tested_sha" >> "$GITHUB_OUTPUT"
          java -version
          mvn -version

      - name: Verify
        id: verify
        shell: bash
        run: mvn -B -ntp verify # Give the runner Maven's exit status directly.

      - name: Upload failed test reports
        if: ${{ failure() && steps.verify.outcome == 'failure' }} # Run after Verify fails.
        uses: actions/upload-artifact@v7
        with:
          name: "surefire-${{ github.run_attempt }}-${{ steps.toolchain.outputs.tested_sha }}"
          path: target/surefire-reports/TEST-*.xml
          if-no-files-found: warn
          retention-days: 3
```

```mermaid
flowchart TD
    A["Verify runs Maven"] --> B{"Maven exits zero?"}
    B -->|"Yes"| C["Skip report upload"]
    B -->|"No"| D["Record Verify failure"]
    D --> E["Try report upload"]
    E --> F["Keep the job failed"]
```
1. **Verify runs Maven** without a pipeline or wrapper that could replace Maven’s exit status.
2. At **Maven exits zero?**, the shell status tells the runner whether the command succeeded.
3. On zero, **Skip report upload** because this upload is only for a failed verification.
4. On nonzero, **Record Verify failure** so that the check reflects what Maven reported.
5. Next, **Try report upload** because `failure()` permits the step to run and the `outcome` filter selects this specific failure. If compilation failed before tests ran, there may be no XML to upload.
6. **Keep the job failed** even when the upload succeeds. Collecting evidence does not repair the build.

`Record toolchain` gives you the tested commit, the Java version, and the Java runtime Maven actually uses. It also writes a *step output*, a named value later steps can read. Including the tested commit and attempt in the artifact name makes the report identifiable after a rerun. The workflow uses version tags for readability; in a production repository, use reviewed full commit SHAs where your action-pinning policy requires them.

**Key points**
- Let the required command’s exit status reach the runner.
- Use `failure()` and the specific step outcome for post-failure diagnostics.
- Upload only the evidence you need; not every build failure produces test reports.

## Under the Hood

Two systems make decisions here. The GitHub Actions service decides whether there is a job to run and which runner can take it. The runner prepares that job, runs the steps, and reports their results. Keeping those responsibilities separate tells you where to look when the expected evidence does not exist.

```mermaid
sequenceDiagram
    participant S as Service
    participant L as Listener
    participant W as Worker
    participant H as Handler
    participant B as Bash
    S->>L: Assign verify-java
    L->>W: Start worker and pass job
    W->>W: Prepare actions and steps
    W->>H: Run shell step
    H->>B: Start Bash with script
    B->>B: Run commands and write output
    B-->>H: Return exit status
    H-->>W: Return from handler
    W->>W: Import files and record result
    loop For each remaining step
        W->>W: Evaluate its condition and execute or skip it
    end
    W-->>S: Report final job result
```
1. **Service** assigns `verify-java` to **Listener** after the job is eligible and a matching runner can accept it.
2. **Listener** starts **Worker** and passes it the job request, separating job execution from receiving assignments.
3. **Worker** prepares actions and steps so it knows what to run before it starts your script.
4. **Worker** hands a `run:` step to **Handler**, the runner’s `ScriptHandler`.
5. **Handler** starts **Bash** with the temporary script generated from the step’s `run:` text.
6. **Bash** runs the commands. `Record toolchain` writes `tested_sha` to the output file; `Verify` runs Maven.
7. **Bash** returns its exit status to **Handler**. The toolchain step can return zero and the later verification step can return nonzero.
8. **Handler** returns control to **Worker**, with a failed result recorded for a nonzero exit.
9. **Worker** imports the step’s file commands and records its result so subsequent steps can use the output and outcome.
10. **Worker** checks the next step’s condition against the state it now has. After `Verify` fails, the upload condition matches.
11. **Worker** reports the final job result to **Service**. The successful upload does not cancel the failed verification.

### Before a Script Starts

A matching event and filters do not guarantee a run: for example, a disabled workflow will not start. Once GitHub creates a run, it determines which jobs are eligible. Trigger filters apply before a job is assigned. Job dependencies and job-level conditions can prevent assignment even when a run exists. The scheduler also needs a runner that matches the job’s `runs-on` selection. There is no local Bash process to inspect at any of these points.

On the runner, the `Runner.Listener` process receives the assignment. Its `JobDispatcher` starts the separate `Runner.Worker` process and passes it the job request. In the worker, `JobRunner` initializes the job’s `ExecutionContext`, which carries state such as variables, expression data, and the job result. `JobExtension.InitializeJob` prepares the steps and the actions the job needs. An action download can fail at this stage, before your checkout or verification step ever executes.

The job gets a fresh environment on the standard GitHub-hosted Linux runner used here. The repository checkout, the selected JDK, and the workflow’s step outputs do not come from the previous job’s workspace. They are established by this job. A rerun, therefore, can start at the same commit and still encounter a different runner image or a temporary dependency outage.

### From `run:` to an Exit Status

`StepsRunner` walks the steps in order within the job. Before a step runs, it evaluates the step’s `if` expression against the currently available *contexts*, which are named sets of data. For example, the `steps` context contains earlier steps’ results and named outputs. It does not contain a future step’s output just because that step appears in the YAML.

For a `run:` step, `ActionRunner` delegates to `ScriptHandler`. The handler writes the script to a temporary file and launches the chosen shell in a separate process. With `shell: bash`, the runner’s Bash invocation enables both `-e`, which stops the script on an unhandled command failure, and `pipefail`. In the corrected workflow, Maven is the only command in the verification script, so its nonzero status becomes the shell’s nonzero status without any pipeline rules to interpret.

The runner collects standard output and standard error while the shell process runs. Those streams carry evidence, not the result. Maven can print an assertion failure while a later pipeline command makes the shell exit zero. Conversely, a process can exit nonzero without printing a useful explanation. The runner records a failed shell step from the nonzero exit status; it does not scan Maven’s text to decide whether the build passed. `JobServerQueue` queues log and timeline updates for delivery to GitHub, which is why the service can display progress before the worker reports the final result.

### From a File to the Next Step’s Condition

Before the step’s handler runs, `ActionRunner` uses `FileCommandManager` to prepare step-specific files in the runner’s temporary directory. `GITHUB_OUTPUT` points to the file for step outputs. The `printf` in `Record toolchain` appends a `name=value` line to that file. It does not update a GitHub expression as the shell writes it.

After the handler finishes, `FileCommandManager` processes the files. `SetOutputFileCommand` reads the output entries and passes them to `ExecutionContext.SetOutput`. The worker stores the result in its `StepsContext`, keyed by step and output name. When the upload step later reads `steps.toolchain.outputs.tested_sha`, it gets the string read from the file, not a value extracted from the console log.

That step state also distinguishes `outcome` from `conclusion`. The `outcome` is the result before applying `continue-on-error`; the `conclusion` is the result after it. If you set `continue-on-error: true` on a failing step, its outcome can be `failure` while its conclusion is `success`. For the top-level steps here, `failure()` tests whether the job is already in a failed state. It is not a search across all prior `outcome` values. That is why the example leaves error continuation off `Verify` and uses both tests in the upload condition.

### See It Yourself

Open `Record toolchain`, `Verify`, and `Upload failed test reports` in the same run attempt. On a temporary branch with `.strip()` removed, look for the tested commit in the first step, the assertion in the second, and that commit in the uploaded artifact’s name. On a passing run, the upload is skipped. These observations verify three different boundaries: checkout identity, process failure, and conditional evidence collection.

To inspect the step state directly, insert this step after `Verify` in a new run. Enable step debug logging for the diagnostic run or rerun. The `::debug::` prefix is a workflow command: the runner treats the line as a debug message instead of ordinary command output.

```yaml
- name: Trace verification state
  if: ${{ !cancelled() }}
  env:
    VERIFY_OUTCOME: ${{ steps.verify.outcome }}
    TESTED_SHA: ${{ steps.toolchain.outputs.tested_sha }}
  shell: bash
  run: |
    printf '::debug::verify=%s tested_sha=%s\n' "$VERIFY_OUTCOME" "$TESTED_SHA"
```

`!cancelled()` lets the trace run after a failure without asking it to run after cancellation. The two selected values show the recorded Verify outcome and, if checkout was recorded, the checked-out commit. Use the Verify log to confirm whether Maven reached the tests. You do not need to print the whole context.

**Key points**
- GitHub schedules jobs; the runner executes steps and reports results.
- The shell’s exit status tells the runner whether the script succeeded. Runner-side errors, such as invalid file commands, can still fail the step.
- Step outputs are read from files after execution, before later steps use them.
- `outcome`, `conclusion`, and `failure()` answer different questions.

## Diagnose Production Failures Safely

Once you know the failing boundary, choose a diagnostic that can disprove one explanation. More logging is useful only if it answers a question the existing logs cannot. “Did Maven reach the test?” calls for different evidence than “Did the runner receive the job?” or “Was this job allowed to publish?”

```mermaid
flowchart TD
    A["First failing boundary"] --> B{"What does the evidence show?"}
    B -->|"Test or compile error"| C["Repeat the build command"]
    B -->|"Setup or transport error"| D["Compare runner setup logs"]
    B -->|"Access denied"| E["Check event and permissions"]
    C --> F["Verify one change"]
    D --> F
    E --> F
```
1. Start at **First failing boundary**, the earliest point where actual behavior differs from expected behavior.
2. At **What does the evidence show?**, classify the failure using that boundary, not the job’s final red badge.
3. For a test or compile error, **Repeat the build command** at the tested commit with the recorded Java and Maven versions.
4. For a setup or transport error, **Compare runner setup logs** with a passing attempt to identify changes in the image, action setup, or external dependency.
5. For access denied, **Check event and permissions** before deciding whether the denial is expected or a permission is missing.
6. All three paths end at **Verify one change**. Change the input, fix the identified fault, or run one controlled comparison so you can attribute the result.

### Choose the Smallest Useful Debug Log

For a rerun, GitHub’s **Enable debug logging** option is a practical starting point when ordinary logs are insufficient. `ACTIONS_STEP_DEBUG` exposes additional step-level messages, including messages emitted with `::debug::`. `ACTIONS_RUNNER_DEBUG` adds runner and worker diagnostic logs to the downloadable log archive. Step debug is useful when a condition or action is unclear. Runner diagnostics are more useful when assignment succeeded but setup or execution did not behave as expected.

Rerunning does not apply workflow edits from a later commit. If you added `Trace verification state`, you need a new run that includes the edit. A rerun uses the original `GITHUB_SHA` and `GITHUB_REF` and the original triggering actor’s privileges, not those of the person who clicked rerun. It is a comparison at the same code revision and trigger identity, not a guarantee that every external input stayed fixed.

For example, if a burst of pull requests coincides with failures, check whether jobs are waiting for runners or have already started. A queue calls for a capacity or scheduling investigation. Started jobs that all fail fetching dependencies point you toward setup logs and the dependency service. On a self-hosted runner, check disk space or memory pressure if the worker or build process is terminated. A sudden log cutoff is reason to inspect the runner, not proof that the JVM ran out of memory.

### Treat Logs and Reports as Data You Publish

Log selected facts such as the event name, commit, step outcome, and tool versions. Do not dump all environment variables or serialize entire contexts. Some contexts contain credentials or contributor-controlled text. If you need to inspect contributor-controlled data, pass the selected value as data and quote it in the shell; do not interpolate it into the script body as executable text.

Do not rely on log masking to make a diagnostic safe. A credential can appear in an altered form that is not masked, and log masking does not sanitize artifact contents. Surefire XML can include Java system properties, captured test output, and assertion messages. The example test has no credential inputs. Before copying its upload rule into an integration-test job, check what those tests write and whether the intended artifact audience should see it.

If a credential appears in a log or artifact, treat it as exposed. Revoke or rotate it first, remove the affected material, and investigate who could access it. Deleting a run does not invalidate a credential someone already copied.

**Key points**
- Compare attempts at the first failing boundary, not just their final status.
- Use step debug for step behavior and runner diagnostics for runner behavior.
- Reruns keep the original revision and actor privileges, not every external input.
- Review reports as published data; log masking does not sanitize artifacts.

## What Workflow Debugging Is NOT

```mermaid
flowchart TD
    A["Tempting shortcut"] --> B["Rerun until green"]
    A --> C["Grant broader access"]
    A --> D["Ignore the failure"]
    B --> E["Compare attempts"]
    C --> F["Check the trust boundary"]
    D --> G["Preserve the required result"]
```
1. **Tempting shortcut** is the decision point when restoring a green check feels more urgent than explaining the failure.
2. **Rerun until green** can hide an intermittent problem. **Compare attempts** to identify what differed between the first failure and the later pass.
3. **Grant broader access** may erase a denial that was doing its job. **Check the trust boundary** to determine what the triggering code and actor should be allowed to do.
4. **Ignore the failure** changes the meaning of the check. **Preserve the required result** and let diagnostics run separately.

### A Rerun Loop

One rerun can test whether a failure persists at the same revision. If it passes, you have evidence that the failure was not reproduced, not evidence that it was fixed. Compare the first failing operation in both attempts. A download that timed out and later completed supports a different investigation from an assertion that fails only when the whole suite runs.

The latter case is where a focused test can mislead you: the single test might not encounter shared state left by an earlier test. Keep the full `verify` command as the final reproduction check even when the focused command is faster for iterating on a fix.

### A Permission Upgrade

A *trust boundary* separates code and callers that may use a privilege from those that may not. A fork pull request normally receives restricted credentials: its `GITHUB_TOKEN` is typically read-only, and repository secrets are not passed to it. If a fork run cannot publish a package, first ask whether the job should publish anything in that event. Verification in this lesson requires only source read access.

Do not switch to `pull_request_target` and then check out and execute the contributor’s code to get around the denial. That event runs in the base repository’s context and has a different trust model. Keep contributor verification unprivileged, and run privileged checks only in a workflow and event authorized for that work.

### A Green Badge at Any Cost

`continue-on-error: true` is a policy choice for work you explicitly do not require to pass. It is not a diagnostic switch for a required Maven build. Adding it to `Verify` would allow the check to pass despite the broken assertion. Printing an error annotation is not a substitute either: annotations help a reader locate an error, but a message does not replace the shell’s exit status.

Keep the required check strict and make the diagnostic operation tolerant of missing evidence. In this workflow, a report upload can warn when compilation fails too early to produce XML. Maven’s failure still reaches the check.

**Key points**
- A successful rerun means “not reproduced,” not “fixed.”
- A permission denial can be the intended security behavior.
- Make diagnostics optional without making verification optional.

## Putting It All Together

On pull request 482, the first clue was the contradiction between the check and the log: a passed check next to a failed assertion. That tells you to investigate the status that reached the runner before rewriting the test. After removing `tee`, the second clue was the skipped upload. That tells you to inspect step conditions before rewriting the report path.

```mermaid
flowchart LR
    A["Green check with failed test"] --> B["Remove the pipeline"]
    B --> C["Red check with skipped upload"]
    C --> D["Add the failure condition"]
    D --> E["Red check with test report"]
    E --> F["Restore normalization"]
    F --> G["Green check with passing test"]
```
1. **Green check with failed test** means Maven reported an assertion failure but the runner received a successful shell status.
2. **Remove the pipeline** so Maven’s exit status reaches the runner directly.
3. **Red check with skipped upload** confirms the required check is honest but the diagnostic step still cannot run after failure.
4. **Add the failure condition** so GitHub evaluates the upload after the specific `Verify` step fails.
5. **Red check with test report** proves the workflow keeps the failure and preserves the evidence needed to diagnose it.
6. **Restore normalization** by putting `.strip()` back, then run the focused test and full `verify` command.
7. **Green check with passing test** confirms the fix on the new commit. The failure-only upload skips because it is no longer needed.

Verify both paths before you trust the workflow change. On a temporary branch, introduce the known regression and confirm the run fails with the expected report. Restore the fix and confirm the next run passes without uploading failure evidence. A passing run alone cannot prove that a future failure will block merging or leave usable evidence.

Leave a short handoff in the pull request: the run ID and attempt where the problem was observed, the checked-out commit, the first failing command, and the result after the fix. That gives the next engineer enough to reconstruct the incident without access to sensitive logs or a broader credential.

**Key points**
- Use contradictions between the check, log, and artifacts to find the broken boundary.
- Prove the failure path as well as the success path.
- Record enough context for another engineer to reproduce the result safely.
