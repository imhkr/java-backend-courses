# Artifacts and Test Reports

A pull request changes how a Java order service calculates totals. GitHub Actions marks the build red. You can see that Maven exited with an error, but the failing assertion is buried in the log. By the time you open the run, the machine that executed the build is gone.

On a healthy run, a teammate has a different problem: they want the exact JAR that passed the build, not a fresh build of the same commit. A JAR is the archive that holds the compiled Java application. Building it again gives you a new file, not the file the earlier job produced.

Give each reader a different output. Save the JAR only after Maven succeeds. Save the test reports even when Maven fails, as long as it wrote them. A test report is a file that records which tests ran and how they ended; in this lesson, Maven writes those records as XML.

Now a failed run gives you evidence to investigate, and a successful run gives your teammate a file to download. Neither reader needs access to the machine that built it.

**A GitHub Actions artifact is a named collection of files uploaded by a job and kept with its workflow run so people or other jobs can retrieve it after the producing step ends.**

## Decide What to Keep

A workflow is the automation defined in a YAML file. A workflow run is one execution of that definition. A job is a group of steps assigned to a runner, the machine that carries out those steps. A step can run a command or invoke an action, a reusable unit of automation.

The runner’s workspace is where the job checks out the repository and writes build files. Treat it as scratch space. Even if a particular runner keeps its disk, a later job must not assume it will land on that machine or see the same files. If a file matters outside the producing job, give it an explicit destination.

```mermaid
flowchart LR
    Build["Maven verify"] -->|"Surefire completes a test set"| Reports["Test report XML"]
    Build --> Jar["Application JAR"]
    Reports --> Evidence["Test reports artifact"]
    Jar --> Binary["Application artifact"]
```

1. `Maven verify` runs the project’s build through Maven’s `verify` phase. The sample uses that command as the decision point for whether the application may be handed off.
2. The arrow to `Test report XML` represents the report Surefire writes when the test set completes. A failed assertion can produce a useful report even though Maven returns a failure.
3. The arrow to `Application JAR` represents the package Maven creates if it reaches the packaging phase. Packaging occurs before `verify` finishes, so the JAR can exist even when a later check fails.
4. The arrow from `Test report XML` to `Test reports artifact` is a separate upload step. Its condition allows the upload after a failed build so that the failure can be investigated.
5. The arrow from `Application JAR` to `Application artifact` is a success-only upload. The file’s presence is not enough; Maven must also finish successfully.

Separate the two uploads because they answer different questions. For reports, the question is “What happened?” For the JAR, it is “What did this build approve for handoff?” Putting both under one artifact name forces you to pick one upload condition for two different purposes.

In this lesson, “approved for handoff” means that this workflow’s Maven command succeeded. It does not mean the file is approved for production, signed, or safe to execute in a privileged environment. Keep the claim as narrow as the check that supports it.

**Key points**
- A file in the workspace is not automatically available outside its job.
- Keep test evidence and application binaries in separate artifacts.
- Publish a JAR based on the build result, not just the existence of the file.

## Build, Report, and Hand Off

Use this small Maven project to make the workflow concrete. `OrderTotals` accepts prices in cents, so its arithmetic uses integers. Its test has a deliberate failure you can introduce by changing one expected value. The Maven Surefire Plugin runs the unit test and writes its XML report under `target/surefire-reports/`.

Put this in `pom.xml`. The `<finalName>` fixes the build output at `target/order-service.jar`, so the workflow does not have to guess which JAR to upload. The manifest entry identifies the class that `java -jar` should start.

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example.orders</groupId>
  <artifactId>order-service</artifactId>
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
    <finalName>order-service</finalName>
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
        <groupId>org.apache.maven.plugins</groupId>
        <artifactId>maven-jar-plugin</artifactId>
        <version>3.4.2</version>
        <configuration>
          <archive>
            <manifest>
              <mainClass>com.example.orders.OrderTotals</mainClass>
            </manifest>
          </archive>
        </configuration>
      </plugin>
    </plugins>
  </build>
</project>
```

Place the application in `src/main/java/com/example/orders/OrderTotals.java`.

```java
package com.example.orders;

public final class OrderTotals {

    private OrderTotals() {
    }

    public static int totalInCents(int subtotalInCents, int shippingInCents) {
        return Math.addExact(subtotalInCents, shippingInCents);
    }

    public static void main(String[] args) {
        System.out.println(totalInCents(1_500, 250));
    }
}
```

Place the test in `src/test/java/com/example/orders/OrderTotalsTest.java`.

```java
package com.example.orders;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class OrderTotalsTest {

    @Test
    void addsShippingToSubtotal() {
        assertEquals(1_750, OrderTotals.totalInCents(1_500, 250));
    }
}
```

With Java 25 and Maven 3.9 or later installed, run the same build command locally. The XML filename follows the test class’s fully qualified name.

```bash
mvn --batch-mode clean verify
ls target/surefire-reports/TEST-com.example.orders.OrderTotalsTest.xml
java -jar target/order-service.jar
```

The final command prints `1750`. Change the expected value to `1_749` and rerun `mvn --batch-mode clean verify`: Maven fails, but the XML still records the assertion failure. Restore `1_750` before trying the success path. The `clean` phase removes old build outputs, so an earlier JAR or report cannot be mistaken for something the current command produced.

```mermaid
flowchart TD
    Verify["Run Maven"] --> Result{"Maven succeeded?"}
    Result -->|"yes"| ReportsOK["Upload XML if present"]
    Result -->|"no"| ReportsFail["Upload XML if present after failure"]
    ReportsOK -->|"step succeeds"| Binary["Upload JAR"]
```

1. `Run Maven` compiles the project and runs its test before packaging. The shell step returns Maven’s exit status to the runner.
2. `Maven succeeded?` separates the normal path from the failure path. The report upload accepts both; the binary upload does not.
3. On `yes`, `Upload XML if present` saves the reports. If the path has no matches, the action warns rather than failing this example’s upload step.
4. On `no`, `Upload XML if present after failure` runs the same report upload step. It can preserve files already written, but it cannot produce a report for tests that never ran. Maven’s failure remains a failure.
5. `Upload JAR` runs on the normal path after the report upload step succeeds. If that upload step fails, the JAR upload is skipped too. This workflow treats a failed evidence upload as an incomplete handoff.

Put the workflow in `.github/workflows/java-artifacts.yml`. The trigger names tell GitHub to run it on pushes and pull requests. `contents: read` grants the job’s GitHub token read access to repository contents for checkout; the example does not ask for repository write access.

```yaml
name: Java build artifacts

on:
  push:
  pull_request:

permissions:
  contents: read

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Build and test
        run: mvn --batch-mode clean verify

      - name: Upload test reports
        if: ${{ !cancelled() }} # An ordinary Maven failure still reaches this step.
        uses: actions/upload-artifact@v7
        with:
          name: order-service-test-reports
          path: target/surefire-reports/TEST-*.xml
          if-no-files-found: warn
          retention-days: 7

      - name: Upload application
        if: ${{ success() }} # A JAR on disk does not override a failed check.
        uses: actions/upload-artifact@v7
        with:
          name: order-service-jar
          path: target/order-service.jar
          if-no-files-found: error
          retention-days: 7
```

Change the assertion as described and open the resulting run. The failed Maven step should be visible, and the run’s artifact list should contain `order-service-test-reports` but not `order-service-jar`. Download the report archive and open its XML to find the failing test. On a passing run, download `order-service-jar`, extract it, and run `java -jar order-service.jar` from the extracted directory. That command uses the downloaded binary, not a locally rebuilt one.

The two missing-file policies express different promises. A compile error can prevent Surefire from running, so a missing report is plausible on a red build. A successful build with no JAR at the declared path breaks the handoff contract, so that upload must fail. If test XML is also mandatory on green builds in your project, add an explicit check after Maven succeeds rather than assuming the diagnostic upload enforces it.

**Key points**
- `clean verify` gives the workflow one clean build result to evaluate.
- `!cancelled()` admits a normally failed run without requesting an upload after cancellation.
- `success()` gates the binary, and `if-no-files-found: error` enforces its expected path.

## Under the Hood

Reading `uses: actions/upload-artifact@v7` in the workflow does not register a directory for continuous backup. It schedules an action step. When that step is reached, it can find only files that already exist on the runner and match the paths you supplied.

```mermaid
sequenceDiagram
    participant Runner
    participant Maven
    participant Surefire
    participant Upload
    participant Store
    Runner->>Maven: Run clean verify
    Maven->>Surefire: Run unit tests
    Surefire->>Workspace: Write test XML
    Surefire-->>Maven: Complete or fail the test goal
    Maven-->>Runner: Return exit status
    Runner->>Upload: Run report step if allowed
    Upload->>Store: Create named artifact
    Store-->>Upload: Return signed upload URL
    Upload->>BlobStorage: Stream archive bytes using signed URL
    Upload->>Store: Finalize artifact
    Store-->>Upload: Return artifact ID
    Upload-->>Runner: Report result and outputs
```

1. `Runner` starts `Maven` in a shell with the checked-out repository as the working directory. `clean` removes prior outputs, then `verify` runs the build phases through verification.
2. In the `test` phase, `Maven` invokes `Surefire`, the plugin responsible for running the unit tests. The sample test is discovered and executed through JUnit.
3. `Surefire` writes XML to the workspace. The plugin goal then completes normally or, for the sample’s failed assertion, signals a build failure to `Maven`. The XML stays on disk.
4. `Maven` exits, and `Runner` uses the shell exit code to determine the step’s outcome. The resulting job status, not the raw exit code, XML, or log contents, drives later status checks.
5. `Runner` evaluates `!cancelled()` for the report step. If the step is eligible, it starts `Upload`, which resolves the configured path against the workspace and gathers matching files.
6. With matches present, `Upload` asks `Store`, GitHub Actions’ artifact service, to create a named artifact for this run. The service returns a signed upload URL. No matching files means the action applies `if-no-files-found` instead of following the upload path shown.
7. `Upload` reads the matched files and streams the ZIP archive to `BlobStorage` using the signed URL. The runner compresses the files as it generates the archive stream.
8. `Upload` asks `Store` to finalize the artifact after the transfer. A created record and a partially transferred archive are not a completed upload.
9. `Store` returns the artifact identifier to `Upload`. The identifier refers to the uploaded artifact, not a path on the runner.
10. `Upload` reports its result and outputs to `Runner`. A successful upload does not alter the earlier Maven step’s outcome.

### What Exists Before the Job Runs

GitHub has the workflow definition, the job graph, and the step conditions. A job graph describes which jobs can run and which depend on others. In this workflow there is just one job. The artifact names are input values in the definition, not precreated archive objects. The XML files, the JAR, and their remote artifacts do not exist yet.

Once the job starts, checkout materializes the repository on the runner’s disk and Java setup selects the JDK. The Maven step runs in a shell process. Surefire normally runs tests in a forked JVM, a separate Java process launched for test execution. The test method runs there; the upload action runs later in its own action process. You do not need a thread or memory reference shared between the two. The filesystem is the boundary.

### What Happens at the Condition

GitHub Actions normally applies a success check to a step condition unless the condition contains a status-check function. `success()` and `cancelled()` are such functions. Writing `!cancelled()` explicitly is what lets a failed build reach the report action. Writing a condition that is always true in your application’s terms, such as checking a file-related option, would not by itself remove the default success check.

There is a limit to that promise. If Maven starts a test JVM and the host dies before the reports are written, there is nothing to upload. If the runner disconnects after the XML is written but before the upload finishes, the remote artifact may never be available. The condition controls whether the step is eligible; it does not keep a runner alive.

### What the Upload Has to Do

A path like `target/surefire-reports/TEST-*.xml` is an action input. The upload action expands the wildcard; a shell does not expand it as part of executing the Maven command. That distinction matters when debugging: confirm the files exist under the expected working directory, then check the action input, not the quoting of a shell glob in some earlier step.

Matching files become entries in an archive. Compression uses runner CPU, and the network transfer takes time. XML can be inexpensive to compress; a JAR is already a ZIP-format archive, so spending more CPU to compress it again may buy little. If artifact handling becomes a measurable bottleneck, compare actual upload duration and sizes before changing compression settings.

The service holds the completed result independently of the runner. The artifact name is how a reader recognizes the collection in the run; the artifact ID identifies the uploaded object. A successful upload creates an immutable artifact: you do not use another upload to append a directory of XML to that same object.

### See It Yourself

Run the failing assertion experiment and open the run’s `build` job. Expand `Build and test`, then `Upload test reports`. You can see the order without inferring it from archive timestamps: Maven reports failure, and the upload step runs separately. Turn on step debug logging with `ACTIONS_STEP_DEBUG` set to `true` if the ordinary logs do not give you enough detail.

After extracting the downloaded report archive into a directory, search for the failure element:

```bash
find . -name 'TEST-*.xml' -exec grep -n '<failure' {} +
```

Then make an error before the test phase, such as referencing a nonexistent method in `OrderTotals`, and run again. Compare the upload step’s missing-file warning with the earlier upload’s result. The condition is the same in both runs; what changed is whether Maven reached the code that produces the files.

**Key points**
- Maven’s exit status and Surefire’s XML are separate outputs.
- The runner evaluates the condition before the upload action resolves paths.
- Only a completed remote upload survives the loss of the runner’s workspace.
- Failure-tolerant collection does not turn a failed build green.

## Design for Failure and Load

The most common mistake is leaving the report upload subject to the default success check and trying to compensate by letting the build step continue on error. That saves some reports but changes what a red test means to the rest of the workflow. Preserve the signal and adjust the consumer of that signal instead.

```mermaid
flowchart TD
    Build["Maven returns failure"] --> Default["Default success check"]
    Default --> Skipped["Report upload skipped"]
    Build --> Explicit["Not cancelled check"]
    Explicit --> Match{"XML matches?"}
    Match -->|"yes"| ReportUpload{"Upload and finalization succeed?"}
    ReportUpload -->|"yes"| Saved["Report artifact saved"]
    ReportUpload -->|"no"| UploadFailed["Report upload failed"]
    Match -->|"no"| Warning["Missing files warning"]
```

1. `Maven returns failure` is the starting point for both alternatives. The build should stay red whether or not any report is recovered.
2. `Default success check` rejects the report step after the build fails, leading to `Report upload skipped` even if Surefire wrote useful XML.
3. `Not cancelled check` allows the report step on an ordinary failure, so the upload action reaches `XML matches?` and inspects the specified paths.
4. On `yes`, `Report artifact saved` is the expected result if the upload itself succeeds. The stored evidence is now independent of the runner.
5. On `no`, `Missing files warning` says the path matched nothing. It is not a claim that there were zero failures: compilation may have stopped the build before testing.

Wrong: this fragment finds reports on green builds but skips the action on the failure you were trying to investigate.

```yaml
steps:
  - name: Build and test
    run: mvn --batch-mode clean verify

  - name: Upload test reports
    uses: actions/upload-artifact@v7 # No condition means the default success() gate applies.
    with:
      name: order-service-test-reports
      path: target/surefire-reports/TEST-*.xml
```

Right: put the status condition on the diagnostic step and keep Maven’s failure intact. The binary still uses a success check, as in the complete workflow.

```yaml
steps:
  - name: Build and test
    run: mvn --batch-mode clean verify

  - name: Upload test reports
    if: ${{ !cancelled() }} # Collect evidence without changing Maven's result.
    uses: actions/upload-artifact@v7
    with:
      name: order-service-test-reports
      path: target/surefire-reports/TEST-*.xml
      if-no-files-found: warn
```

### Keep Names Unique Across Producers

A matrix is a set of job variants, for example one job on Linux and one on Windows. Reusing the same artifact name across those jobs in one run is not a way to merge reports. Give each producer its own name. Otherwise a second upload can encounter a name conflict, and an overwrite is not a merge.

These are two valid name inputs for the same upload step. The first collides across producers. The second separates producers if there is one job per OS, and `github.run_attempt` separates attempts within the run. If several jobs share an OS, include the other distinguishing matrix values in the name too.

```yaml
name: order-service-test-reports
```

```yaml
name: order-service-test-reports-${{ matrix.os }}-attempt-${{ github.run_attempt }}
```

If a later job collects several artifacts, preserve the producer directories while extracting them. Both operating systems may generate `TEST-com.example.orders.OrderTotalsTest.xml`. Flatten them into a single directory and you risk replacing one result with another even though the uploads had distinct names.

### Bound the Transfer and Retention

Use narrow paths. Uploading all of `target/` might collect compiled classes, multiple copies of the application, debug dumps, and logs that no one asked for. As your build gains parallel jobs, each runner pays for its own compression and transfer. The uploads lengthen the jobs even when the tests finish quickly.

Keep files as long as their readers need them, within repository and organization limits. Seven days is an example for short-lived review evidence, not a recommendation for release retention. If an incident responder needs the exact binary months later, store the approved binary in your release or package system rather than relying on the artifact lifetime of a CI run.

Treat XML as data that can contain application output. An assertion message can contain a customer identifier; captured test output can contain credentials your application mistakenly logged. Uploading a report makes its contents available to people who can access that artifact. Fix the source of sensitive output rather than relying on a filename pattern or a short retention window to protect it.

**Key points**
- Let Maven fail and make the evidence upload eligible after failure.
- Give each parallel producer a distinct artifact name and preserve provenance on extraction.
- Upload the smallest useful set of files and choose retention for the reader’s needs.
- A missing artifact can indicate a build failure, a path error, or a failed transfer.

## What Artifacts and Test Reports Are NOT

```mermaid
flowchart LR
    Output["Build and test output"] -->|"Upload selected files"| Archive["Stored run artifact"]
    Archive -->|"Download and extract"| Files["Retrieved files"]
    Output --> Summary["Rendered job summary"]
    Output --> Release["Release publication"]
```

1. `Build and test output` is whatever Maven and the tests produce: files, terminal output, and the result of the command. Each destination needs an explicit operation.
2. Uploading selected files creates a `Stored run artifact`. Downloading and extracting it retrieves those files from the run.
3. `Rendered job summary` is a small, formatted view in the workflow run. It requires a step that writes Markdown; storing XML does not create the view.
4. `Release publication` is the separate act of putting an approved binary in its distribution destination. Uploading the build artifact does not publish a release.

### Not a Dependency Cache

A dependency cache is reusable input for future builds. For example, Maven can use cached dependencies instead of downloading them again. A cache miss should make a build slower, not make it impossible to retrieve an approved JAR from a particular run.

The artifact in this workflow has the opposite purpose: it is an output of one build, and the run matters to its identity. Caching `target/` to hand a binary to a later job couples the handoff to cache selection and restoration. Use a run artifact when the question is which file a particular build produced.

### Not a Rendered Test Report

Uploading Surefire XML does not turn it into test annotations, which are messages attached to a check or a source location. It also does not generate a pass/fail table in the run summary. A reporting step must read the XML and explicitly produce those views. The upload action treats the report as a file, not a test protocol.

If all you need is a signpost, write a summary with the path and artifact name. The runner exposes `GITHUB_STEP_SUMMARY` as the path for writing the current step’s Markdown summary. This small step does not claim a test count or a successful upload.

```yaml
steps:
  - name: Add report instructions
    if: ${{ !cancelled() }}
    shell: bash
    run: |
      {
        printf '%s\n' '### Test evidence' ''
        printf '%s\n' 'Look for `order-service-test-reports` in this run.'
        printf '%s\n' 'No report may be available if Maven stopped before tests ran.'
      } >> "$GITHUB_STEP_SUMMARY"
```

Add the step after the uploads in the full workflow if readers benefit from it. If you need counts, parse XML with an XML parser and handle missing files separately from zero tests. A summary that says “0 failed” when no report was generated is worse than no summary.

### Not a Release or a Trust Decision

Anyone consuming the JAR needs to know what produced it. A passing pull request build means the workflow’s checks passed for that code. It does not mean an artifact produced from a contributor’s code should run with deployment credentials. Downloading an archive and executing its contents are different decisions.

For an actual release, choose a trusted build, verify that the file comes from that build, and publish it through the release process your service uses. Don’t pick an artifact just because its display name matches. The same name can appear in many workflow runs.

**Key points**
- A cache accelerates a build; an artifact preserves an output.
- Report XML, a rendered summary, and check annotations are separate deliverables.
- A downloadable JAR is neither a release nor authorization to run it with secrets.

## Putting It All Together

The two uploads serve different purposes. If the job is not cancelled, the report step tries to preserve any XML Maven wrote, even after a build failure. The JAR step runs only if the job is still successful, so a failed report upload blocks it but a missing-report warning does not. Once the JAR step runs, the exact path and `if-no-files-found: error` enforce that the expected binary is present.

```mermaid
flowchart TD
    Run["Open workflow run"] --> Status{"Build result?"}
    Status -->|"failed"| Evidence{"Report artifact present?"}
    Evidence -->|"yes"| Inspect["Inspect XML; check Maven logs if tests passed"]
    Evidence -->|"no"| Log["Inspect Maven and upload logs"]
    Status -->|"passed"| Handoff{"JAR artifact present?"}
    Handoff -->|"yes"| Extract["Extract exact JAR"]
    Handoff -->|"no"| UploadLog["Inspect upload step"]
```

1. `Open workflow run` means select the run and attempt you actually want. A similarly named artifact from another run is not evidence for this one.
2. `Build result?` asks about the Maven step first. This distinguishes a code or verification failure from a later failure to publish files.
3. On `failed`, `Report artifact present?` asks whether evidence made it off the runner.
4. On `yes`, download and extract the reports, then look for test failures or errors. If the reports show passing tests, check the Maven log for the phase or plugin that actually failed.
5. On `no`, `Inspect Maven and upload logs` means check whether Maven reached the test phase and whether the action found any files or failed to transfer them.
6. On `passed`, `JAR artifact present?` checks that verification was followed by a successful handoff. A green Maven step alone does not guarantee that any upload ran.
7. On `yes`, `Extract exact JAR` gives you the archive member created by that run, without invoking Maven again.
8. On `no`, `Inspect upload step` means check whether the preceding report upload failed, the binary path did not match, or the transfer did not finish. If the artifact was previously available, check whether its retention period expired.

Try three runs before treating the workflow as complete. Make the assertion fail and confirm the report is available without a JAR. Make compilation fail and confirm the missing report does not hide the compiler error. Restore the code and confirm the downloaded JAR prints `1750`. Those three runs test different promises; one green run tests only the easiest path.

For “Which test broke?”, look for the report artifact from the failed build. For “Which binary passed?”, retrieve the JAR artifact from the build that verified and uploaded it. In both cases, use the artifact from the attempt you are investigating.

**Key points**
- Verify the workflow with a passing test, a failing assertion, and a compile error.
- Investigate the Maven step and the upload step as separate sources of failure.
- Retrieve binaries and diagnostic files from the exact run that produced them.
