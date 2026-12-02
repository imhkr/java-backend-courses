# Code Quality Gates with SonarQube

Your team ships a Java order service. A pull request changes how it calculates delivery fees. Maven passes because the existing tests still pass, but none of them exercise the new free-delivery branch. The pull request merges, and the next release charges a customer for an order that should ship free.

You add SonarQube analysis to GitHub Actions. The first attempt still lets the change through: the scanner uploads its report and exits successfully, but the server has not finished calculating the result. The workflow treats “report uploaded” as “change approved.”

You separate those outcomes. Maven runs the tests and writes a coverage report. SonarQube evaluates the report against the project's rules. GitHub requires the workflow job that waits for that verdict, so an upload alone can no longer satisfy the merge requirement.

You also agree on what the rule should protect. The order service has older code with gaps in its tests, but a developer changing one fee calculation should not have to test every historical branch. You apply the coverage rule to new code: for a pull request, that means the code changed relative to its target branch.

**A quality gate is a set of conditions that SonarQube evaluates on a completed analysis to decide whether the analyzed change meets the project's quality policy.**

## Choose What the Gate Protects

A test answers a behavioral question: did the code do what the test expected? Coverage answers a different question: which executable lines and branches did the tests exercise? The delivery-fee bug can slip through when the answer to the first question is yes and the new branch never ran. Coverage gives you a reason to inspect that gap; it does not tell you whether the assertions are any good.

SonarQube also performs static analysis, which examines code without running the application. A *quality profile* selects the analysis rules for a language, such as Java. A *quality gate* evaluates conditions on the resulting measures. Changing the Java profile changes what the analyzer looks for. Changing the gate changes what the project accepts. Keep those decisions separate so you can tell whether a pull request failed because the analyzer found something new or because the acceptance policy changed.

```mermaid
flowchart LR
    A["Pull request changes"] --> B["Java analysis"]
    C["Java quality profile"] --> B
    D["Test coverage report"] --> B
    B --> E["New-code measures"]
    E --> F["Project quality gate"]
    F --> G["Pass or fail"]
```

1. **Pull request changes** are the code under review. **Java analysis** examines the checkout and uses pull request context to identify the changes being evaluated.
2. The **Java quality profile** tells **Java analysis** which rules to run. It is not the pass threshold.
3. The **Test coverage report** gives **Java analysis** the execution data produced by tests. The analyzer does not run those tests itself.
4. **Java analysis** supplies findings and imported coverage data for the server to calculate **New-code measures**, such as coverage on changed code.
5. The **Project quality gate** compares **New-code measures** with its configured conditions and produces **Pass or fail**. That verdict has no effect on merge permissions until GitHub is configured to enforce it.

For this lesson, use a SonarQube Server edition that supports pull request analysis and a release that supports analysis of Java 25. Those are separate prerequisites. Create a SonarQube project with key `order-service`, assign a gate to it, and start with a condition of at least 80% coverage on new code. That percentage is an example policy, not a claim that 80% makes a service ready to ship.

Check the gate's small-change behavior before planning a demonstration. SonarQube can ignore new-code coverage and duplication conditions for small changes. With that behavior enabled, a tiny change may pass even if its new branch has no coverage. If your policy must apply to tiny changes, review that setting deliberately. Otherwise, use a large enough change when verifying the coverage condition. A rule with exceptions can be useful; a rule with surprises is hard to trust.

Set the new-code definition for the default branch as well. Pull request analysis evaluates the change against its target branch; a default-branch analysis uses the new-code definition effective for that branch. A reference branch or a release-based baseline answers a different question from “what did this pull request change?” Decide which question the default-branch gate should answer before treating a difference between those verdicts as a bug.

Do not require a legacy service to cross an arbitrary overall coverage threshold on its first day with a gate. Use overall trends to prioritize work on risky areas, and use the new-code gate to stop adding avoidable gaps. If your profile reports a recurring false positive, review the rule with the owning team rather than teaching developers to work around it in each pull request.

**Key points**
- A quality profile selects analysis rules; a quality gate decides whether the resulting measures meet policy.
- New-code conditions let a legacy service improve without requiring a cleanup in every pull request.
- Check the baseline and small-change behavior before interpreting a gate verdict.

## Produce Evidence and Require the Verdict

Start with an executable behavior. In the order service, totals are stored in cents so the shipping rule compares integers. An order for 5,000 cents or more ships free; a smaller valid order costs 499 cents to ship. Negative totals are rejected.

```java
package com.example.orders;

public final class ShippingFee {

    public int forSubtotal(int subtotalCents) {
        if (subtotalCents < 0) {
            throw new IllegalArgumentException("Subtotal must not be negative");
        }
        return subtotalCents >= 5_000 ? 0 : 499;
    }
}
```

The boundary is the useful part of the test: one case just below the threshold and one exactly at it would catch a developer changing `>=` to `>`. A test well above the threshold would exercise the free-delivery branch but would not catch that mistake. The negative case checks the input contract separately.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class ShippingFeeTest {

    private final ShippingFee shippingFee = new ShippingFee();

    @Test
    void chargesForAnOrderBelowTheThreshold() {
        assertEquals(499, shippingFee.forSubtotal(4_999));
    }

    @Test
    void shipsForFreeAtTheThreshold() {
        assertEquals(0, shippingFee.forSubtotal(5_000));
    }

    @Test
    void rejectsANegativeSubtotal() {
        assertThrows(IllegalArgumentException.class,
                () -> shippingFee.forSubtotal(-1));
    }
}
```

JaCoCo is a Java coverage tool. Its agent records which parts of compiled code execute during the tests, and its Maven report goal turns those measurements into a report SonarQube can import. Add these plugins under `build/plugins` in the service's `pom.xml`. The Maven build must already target Java 25 and include JUnit Jupiter for tests; if a Spring Boot parent already manages Surefire, keep that management rather than duplicating its version. Surefire is the Maven plugin that runs the unit tests.

```xml
<plugins>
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
    <plugin>
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-surefire-plugin</artifactId>
        <version>3.5.4</version>
    </plugin>
</plugins>
```

Run `mvn --batch-mode clean verify` locally with JDK 25. For this single-module build, the XML report is at `target/site/jacoco/jacoco.xml`, a standard path SonarQube checks. Running only `mvn test` can execute every test successfully without reaching the `verify` phase that writes the report. If the project customizes Surefire's `argLine`, preserve the JaCoCo argument with `@{argLine}` in that configuration; replacing the argument can start the test JVM without the agent.

```mermaid
flowchart LR
    A["Maven verify"] --> B["JaCoCo XML and compiled classes"]
    B --> C["Maven scanner"]
    C --> D["SonarQube verdict"]
    D --> E["sonar-quality-gate job"]
    E --> F["GitHub merge rule"]
```

1. **Maven verify** compiles the service, runs its tests, and reaches the phase that produces **JaCoCo XML and compiled classes** for analysis.
2. The **Maven scanner** reads **JaCoCo XML and compiled classes** along with the source checkout. Keeping them in one job avoids accidentally mixing files from different revisions.
3. The **Maven scanner** uploads the report and waits for the **SonarQube verdict** because the workflow explicitly sets a wait property.
4. The **SonarQube verdict** feeds the **sonar-quality-gate job** conclusion through the Maven command's exit status. A scanner error or a timeout also fails the job, but neither is a policy rejection.
5. The **GitHub merge rule** requires **sonar-quality-gate job** to succeed. Without that repository setting, a red job is visible but does not by itself prevent a merge.

Put this workflow in `.github/workflows/sonar.yml`. It assumes a private repository where the order-service team opens pull requests from branches in the same repository. It also assumes the hosted runner can reach your SonarQube Server over HTTPS. Set `SONAR_HOST_URL` as a repository variable and `SONAR_TOKEN` as a repository secret. Use a project analysis token scoped to `order-service`, not a personal administrator token. Keep the default-branch `push` trigger so SonarQube also records the code that actually lands on `main`.

```yaml
name: SonarQube

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened]

permissions:
  contents: read

jobs:
  sonar-quality-gate:
    name: sonar-quality-gate
    runs-on: ubuntu-latest
    timeout-minutes: 20
    env:
      SONAR_MAVEN_PLUGIN_VERSION: '5.5.0.6356'
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha || github.sha }}
          persist-credentials: false
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - name: Build, test, and write coverage
        run: mvn --batch-mode clean verify
      - name: Analyze and wait for the quality gate
        env:
          SONAR_HOST_URL: ${{ vars.SONAR_HOST_URL }}
          SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}
        run: |
          mvn --batch-mode \
            "org.sonarsource.scanner.maven:sonar-maven-plugin:${SONAR_MAVEN_PLUGIN_VERSION}:sonar" \
            -Dsonar.projectKey=order-service \
            -Dsonar.qualitygate.wait=true \
            -Dsonar.qualitygate.timeout=300
```

The scanner version is pinned in the workflow so a Maven plugin update does not get bundled silently into an application change. Review scanner, server, and Java compatibility together when upgrading. Full Git history gives the scanner the information it needs about the target branch and line history. The explicit checkout ref analyzes the pull request's head commit, the version being proposed. GitHub's default pull request checkout can instead use a synthetic merge commit, a temporary combination of the head and target branches. If you also need tests against that combined tree, run them as a separate check rather than uploading coverage from one tree alongside the source from another.

In a ruleset or branch protection rule for `main`, require the `sonar-quality-gate` status check as GitHub displays it after a run. Use a unique job name so another workflow cannot accidentally become the source of a check with the same name. If you need pull requests to be current with `main` before merging, configure that separately; a green analysis does not prove the target branch stayed unchanged.

**Key points**
- Run `verify` before scanning so the tests, compiled classes, and coverage XML describe the same checkout.
- `sonar.qualitygate.wait=true` makes the scanner wait for a verdict instead of stopping at a successful upload.
- Make the job a required check on `main`; a workflow file cannot establish that rule by itself.

## Under the Hood

The important boundary is the handoff between uploading an analysis report and computing the verdict. Maven and the scanner run on a GitHub Actions runner, the machine assigned to the job. SonarQube receives the report through its web process, then processes it asynchronously in its Compute Engine, the server component that executes background tasks. Unlike a test assertion, the gate does not run inside the Java process that issued the command.

```mermaid
sequenceDiagram
    participant R as Runner
    participant T as Test JVM
    participant S as Scanner
    participant W as Sonar web
    participant C as Compute Engine
    R->>T: Start tests with agent
    T-->>R: Exit and write coverage data
    R->>S: Start scan and wait
    S->>W: Fetch analysis settings
    W-->>S: Return settings
    S->>W: Upload analysis report
    W-->>S: Return task ID
    S->>W: Poll task ID
    W-->>S: Task pending or running
    C->>C: Process report and apply gate
    S->>W: Poll task ID again
    W-->>S: Return analysis ID
    S->>W: Request gate by analysis ID
    W-->>S: Return gate verdict
    S-->>R: Exit with command status
```

1. **Runner** invokes Maven. Surefire starts **Test JVM** with JaCoCo's Java-agent argument, which JaCoCo prepared before the tests. The agent can instrument code as classes are loaded.
2. **Test JVM** exits after the tests and writes binary execution data, normally to `target/jacoco.exec`. **Runner** continues Maven's `verify` build, where the JaCoCo report goal combines that data with compiled classes and source information to write XML.
3. **Runner** starts **Scanner** in a new Maven invocation. The compiled classes and reports are still on the same runner filesystem; the scanner does not have to rebuild them.
4. **Scanner** asks **Sonar web** for analysis settings. **Sonar web** returns the settings for the authenticated project, including the rules the scanner needs for analysis. The scanner also reads local source, bytecode, coverage XML, and Git metadata.
5. **Scanner** uploads the analysis report to **Sonar web**. **Sonar web** accepts it for asynchronous processing and returns a task ID. The ID proves acceptance of the report, not success of the eventual analysis or gate.
6. **Compute Engine** takes the queued task, processes the report, computes the analysis results, and evaluates the project's gate independently of the scanner's polling.
7. **Scanner** polls **Sonar web** for the task status. If the task is pending or in progress, **Scanner** waits and polls again within its configured timeout.
8. A poll that returns `SUCCESS` also returns the analysis ID for the task. This can happen on the first poll. A failed or canceled task does not provide a successful analysis on which to base a passing verdict.
9. **Scanner** asks **Sonar web** for the gate result for that specific analysis ID. **Sonar web** returns the verdict. Looking up the project's latest result instead could pick up a result from a different run.
10. **Scanner** reports the outcome through Maven's command exit status to **Runner**. GitHub uses the step and job conclusions to evaluate the required check. **Compute Engine** does not directly change the conclusion of this Actions job.

There are three different representations of the coverage evidence. The JaCoCo agent records execution of *probes*, small markers inserted into bytecode to track execution. The report goal maps that data back to source lines and branches. The scanner imports the XML for the source files being analyzed, so SonarQube can calculate coverage on the changed code. An XML file that lists a class under a different source layout, or that was produced from a different revision, is not a substitute for coverage on the current change.

There are also three distinct clocks. The Maven `verify` invocation includes running the tests and then generating the JaCoCo XML report. SonarQube's server time includes time waiting for a Compute Engine worker as well as processing time. The scanner's `sonar.qualitygate.timeout` controls how long it waits for the verdict; the job's `timeout-minutes` caps the job as a whole. A runner can therefore be idle between polls while the server is saturated. Adding more runners does not create more Compute Engine capacity.

### See It Yourself

Open the scanner log and find the Compute Engine task URL. The Maven scanner normally writes the link and identifiers to `target/sonar/report-task.txt`. To inspect a failed run, read the scanner log or preserve that metadata as a diagnostic. The following commands run in the project directory after a scan, with `SONAR_HOST_URL` set to the server URL and `SONAR_TOKEN` set securely in the environment. They use `curl` for HTTP requests and `jq` to extract fields from JSON.

```bash
task_url=$(sed -n 's/^ceTaskUrl=//p' target/sonar/report-task.txt)
task_json=$(curl --fail --silent --show-error \
  --header "Authorization: Bearer ${SONAR_TOKEN}" "$task_url")
printf '%s\n' "$task_json" | jq '.task | {status, analysisId}'

# Query the gate only after the task has produced a successful analysis.
if [ "$(printf '%s\n' "$task_json" | jq -r '.task.status')" = "SUCCESS" ]; then
  analysis_id=$(printf '%s\n' "$task_json" | jq -r '.task.analysisId')
  curl --fail --silent --show-error \
    --header "Authorization: Bearer ${SONAR_TOKEN}" \
    --get "${SONAR_HOST_URL%/}/api/qualitygates/project_status" \
    --data-urlencode "analysisId=${analysis_id}" |
    jq '.projectStatus | {status, conditions}'
fi
```

Use credentials with permission to read the task and analysis if your analysis token cannot inspect them; do not widen the CI token merely for an operator's diagnostic. Run the commands without shell tracing so the token does not appear in debug output. A task status of `SUCCESS` means the server processed the report. Compare it with the separate `projectStatus.status`, which can be `ERROR` because a condition failed. The task view in SonarQube's Background Tasks page gives you another way to see whether an analysis was queued, processed, or failed.

**Key points**
- The test JVM records coverage; the scanner imports it; the Compute Engine computes the verdict.
- A task ID refers to background work; an analysis ID identifies the result to query.
- Waiting consumes runner time even when the work is queued on the server.

## Diagnose Failures Without Weakening the Gate

The main mistake is giving the same meaning to an upload success, a completed analysis, and a passing gate. A subtler mistake is configuring the correct wait flag and then telling GitHub to ignore the step failure. This YAML fragment is the wrong way to handle temporary server problems:

```yaml
- name: Analyze and wait
  continue-on-error: true # Wrong: the required job can still pass.
  run: mvn --batch-mode sonar:sonar -Dsonar.qualitygate.wait=true
```

The corrected step has no error suppression. In the full workflow, retain the pinned plugin invocation and step-scoped token; the fragments isolate the difference in failure handling.

```yaml
- name: Analyze and wait
  # A nonzero scanner exit must fail the required job.
  run: mvn --batch-mode sonar:sonar -Dsonar.qualitygate.wait=true
```

Do not put `|| true` on that command or make the analysis an optional step inside the required job. If you add a diagnostic step, let it run after a failure without changing the analysis conclusion. The gate should fail closed: if the job cannot confirm a passing result, it cannot satisfy the merge rule. That does not mean every red check belongs to the same team.

```mermaid
flowchart TD
    A["Required job is red"] --> B{"First failing step"}
    B -->|"Build or test"| C["Inspect Maven failure"]
    B -->|"Scan or wait"| D{"Task ID present"}
    D -->|"No"| E["Inspect scanner error and verify submission"]
    D -->|"Yes"| F{"Task and gate result"}
    F -->|"Failed condition"| G["Inspect policy measure"]
    F -->|"No verdict at timeout"| H["Inspect queue and connectivity"]
    F -->|"Task failed"| I["Inspect Background Tasks"]
```

1. **Required job is red** is the symptom. Find the **First failing step** before assuming a SonarQube rule rejected the change.
2. If **First failing step** identifies **Build or test**, **Inspect Maven failure**. The `verify` invocation never completed, so the scanner may not have run at all.
3. If **First failing step** identifies **Scan or wait**, check whether a **Task ID** is available. An ID confirms accepted submission; a missing ID does not rule it out.
4. If no ID is available, **Inspect scanner error and verify submission**. Check the project key, credentials, reachability, and TLS trust as appropriate. If the upload outcome is unclear, check the server's Background Tasks for the submission.
5. If an ID is available, look up **Task and gate result** for that submission. Do not substitute the latest verdict on the project dashboard.
6. If **Task and gate result** shows a **Failed condition**, **Inspect policy measure**. Look at the new-code lines or findings behind the condition and fix the change or the evidence.
7. If **Task and gate result** shows **No verdict at timeout**, **Inspect queue and connectivity**. Determine whether the server is still processing the task or the scanner could not poll it.
8. If **Task and gate result** shows **Task failed**, **Inspect Background Tasks** for the processing error. The server did not produce a normal gate rejection.

Missing coverage deserves special attention because it can look like untested code. Verify that `target/site/jacoco/jacoco.xml` exists immediately after `verify`, inspect whether it contains the relevant classes, and find the scanner's coverage import messages. If tests run in another job or module, prove that the scanner receives a report for the same revision and that its paths match the source under analysis. The existence of an XML file proves neither that it contains the right data nor that SonarQube imported it.

A busy Compute Engine queue causes a different failure. Several teams can finish their Maven builds together and upload reports faster than the server can process them. Raising the wait limit may help for a brief burst, but it also holds runners longer and does not fix sustained overload. Measure the time from report submission to task start separately from processing time. Use that distinction to decide whether to reduce redundant analyses, adjust server capacity where your edition permits it, or change how the required verdict is delivered.

Keep the workflow's trust boundary explicit. A commit that can change `pom.xml`, test code, or scanner configuration can change what executes in CI. Setting the token only on the scan step limits accidental exposure in the test step; it does not turn an untrusted checkout into trusted code. Fork pull requests normally do not get repository secrets. Do not switch to `pull_request_target` and then check out and execute fork code to regain them. For a repository that accepts outside contributions, design a separately reviewed path for analyses that need credentials before making this exact job mandatory. A required check that never reports for fork contributions leaves those contributions blocked.

**Key points**
- Never suppress the scanner's failure in the job GitHub requires.
- Triage by phase: build, submission, server processing, verdict, then merge enforcement.
- Treat missing coverage, a failed condition, and a queue timeout as different incidents.
- A secret-bearing analysis workflow must not execute untrusted fork code.

## What a Quality Gate Is NOT

```mermaid
flowchart LR
    A["SonarQube verdict"] --> B["Configured policy result"]
    B -->|"Still needs"| C["Behavior tests"]
    B -->|"Still needs"| D["Change review"]
    B -->|"Still needs"| E["Merge rule"]
```

1. The **SonarQube verdict** gives a **Configured policy result**. Its meaning is limited to the conditions evaluated on the completed analysis.
2. A **Configured policy result** **Still needs** **Behavior tests**. Those tests check outcomes such as whether an order at the exact threshold ships free.
3. A **Configured policy result** **Still needs** **Change review**. Reviewers judge the intended behavior and can challenge a change that technically meets the thresholds.
4. A **Configured policy result** **Still needs** a **Merge rule**. That rule is what makes a passing job a prerequisite to merging.

### A Substitute for Behavioral Tests

Coverage counts exercise, not correctness. Consider this test for the same service. JUnit will fail if the call throws, but the test passes with either a fee of 499 cents or a fee of zero. It can make a branch look covered while leaving the customer-facing bug undetected.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

class ShippingFeeCoverageOnlyTest {

    @Test
    void callsTheFeeCalculatorAtTheThreshold() {
        new ShippingFee().forSubtotal(5_000); // No fee is checked.
    }
}
```

Prefer the earlier test that asserts a zero fee at 5,000 cents. When a coverage failure sends you to a line, ask what wrong result a test should catch. If you cannot name one, adding another method call just to raise the percentage is not useful evidence.

### A Replacement for Change Review

A gate cannot decide whether the business wants free delivery at 5,000 cents before or after discounts. A test could encode the wrong interpretation, and the analyzer could find nothing objectionable about its implementation. Review the contract, side effects, and failure modes with the people who own the service. Use the gate to catch recurring, measurable problems consistently, not to delegate judgment about the change.

Review changes to the evidence as carefully as changes to application code. For example, a pull request that adds `sonar.coverage.exclusions` for the entire order package might move the number without improving a single test. If code is excluded for a legitimate reason, such as being generated, keep the exclusion narrow and review it as a policy change.

### A Merge Rule or Deployment Approval

A green badge in SonarQube, or a summary shown on the pull request through a SonarQube integration, is not necessarily the check GitHub requires. In this design, the authoritative check is the named Actions job. If you choose to require an integration-reported check instead, verify how it reports failures and binds them to commits, and avoid accidentally requiring two checks whose results arrive through different paths.

A passing check is also not a decision to deploy. It says that a particular analysis met a policy, not that a database migration is compatible, that capacity is sufficient, or that someone has approved a production change. If you want a release workflow to enforce the same policy, tie its decision to the commit being released. Do not query whichever analysis happens to be latest when the release job starts.

**Key points**
- Coverage shows what ran; assertions show which outcomes the tests checked.
- Review the business contract and changes to what the gate measures.
- Require a named check for merging and make deployment decisions separately.

## Putting It All Together

Roll out the order-service gate in two steps. First, run the workflow without making it required. Confirm that `main` and an internal pull request are analyzed in the right contexts and that SonarQube imports coverage. Check the expected status name in GitHub. Then make the job required and test enforcement itself; a policy that has never rejected a merge has not yet been demonstrated.

```mermaid
flowchart LR
    A["Open internal pull request"] --> B["Build and analyze revision"]
    B --> C{"Required job succeeds"}
    C -->|"No"| D["Merge blocked"]
    D --> E["Fix and push new commit"]
    E --> B
    C -->|"Yes"| F["Gate requirement satisfied"]
    F --> G["Review and merge"]
    G --> H["Analyze main"]
```

1. **Open internal pull request** triggers the workflow for a same-repository branch targeting `main`.
2. **Build and analyze revision** creates the evidence from the checked-out commit and submits it. GitHub receives the job conclusion after the scanner finishes.
3. **Required job succeeds** is the decision enforced by the rule on `main`. If the answer is **No**, **Merge blocked** is the expected result for someone subject to the rule.
4. From **Merge blocked**, **Fix and push new commit** addresses the failing condition or underlying build problem. The new commit triggers **Build and analyze revision**, so the decision uses new evidence rather than reusing the previous run.
5. If **Required job succeeds** is **Yes**, **Gate requirement satisfied** means only that this check passed. **Review and merge** still depends on the repository's other rules and required approvals.
6. **Review and merge** updates `main`. **Analyze main** records the merged revision using the default branch's analysis context.

Use a disposable pull request with a known policy violation to verify the negative path. For a coverage test of the gate, choose a change not exempted by the small-change behavior. Confirm that the tests pass, the analysis task succeeds, the configured gate condition fails, and GitHub blocks the merge. Then add tests that assert the missing behavior and verify that the next commit satisfies the check. If an authorized maintainer can bypass the rule, test with an account subject to it; the presence of a red icon is not proof of enforcement.

During an outage, keep the distinction between “rejected” and “unknown.” A broken connection did not fail your coverage policy, but it also did not prove compliance. Decide in advance who can authorize an exception, how it is recorded, and which changes qualify. Do not edit the workflow to ignore failures as an incident workaround. Once the server recovers, inspect the affected runs and make sure the revisions that landed receive an analysis.

The useful operational measure is not how many dashboards show green. It is whether a developer can tell why their revision is blocked and whether the repository can prove that a specific revision met the policy before merge. Keep the chain traceable from the test assertion to the report, from the task to the analysis, and from the verdict to the required check.

**Key points**
- Verify a deliberate rejection and a corrected pass before relying on the merge rule.
- Analyze `main` as well as pull requests so the merged code has its own record.
- Keep exceptions explicit, and never treat an unavailable verdict as a passing one.
