# Matrix Builds

On Monday, the `parcel-api` pull request is green. GitHub Actions runs `mvn verify` on Linux with Java 25. On Tuesday, a developer runs the same tests on Windows and finds that the label exporter leaves a file open. Linux let the test delete the open file. Windows did not.

The team supports both operating systems. Their workflow, the YAML file that tells GitHub Actions what to run, tests only one. Adding a second job by copying the first would catch this bug, but now every change to the test command or Java setup has to land in two places.

Instead, the team keeps one job definition and gives it two operating system values. GitHub Actions schedules one run of that job for Linux and another for Windows. Each gets its own status, so the next failure tells the author where to look.

Later, the team adds a second Java distribution, a vendor’s build of the JDK. They have to decide whether it belongs on both operating systems or just one. That decision is the real work: choose the combinations that support a promise you make to users, not every combination the YAML can generate.

**A matrix build uses one job definition to create separate job runs, each with a chosen combination of inputs such as operating system and JDK distribution.**

## Choose What to Vary

Start with a question you can answer from a job result: “Does `parcel-api` pass its tests on both supported operating systems when it runs on Java 25?” Keep the Java version fixed because that is the application’s baseline. Vary the operating system because file handling, process execution, and shell behavior are part of the support promise.

An *axis* is a named input with a list of values, such as `os` with Linux and Windows. A *row* is one complete set of values for a job run. If you give the matrix two operating systems and two JDK distributions, the default is to pair every operating system with every distribution. That is the *Cartesian product*: two times two gives four rows.

```mermaid
flowchart TD
    A["Support promise"] --> B["Operating system axis"]
    A --> C["JDK distribution axis"]
    B --> D["Candidate rows"]
    C --> D
    D --> E["Published combinations"]
    D --> F["Exploratory combinations"]
```
1. **Support promise** starts with what users can rely on: the Java application runs on the operating systems and JDK distributions you claim to support.
2. **Operating system axis** translates the operating system part of that promise into values the workflow can select.
3. **JDK distribution axis** supplies the JDK builds to evaluate while the Java feature version stays at 25.
4. Both axes feed **Candidate rows**. With two values on each axis, there are four pairings to consider.
5. **Published combinations** are the pairings you intend to defend on every change. A failure on one should matter to the merge decision.
6. **Exploratory combinations** answer a narrower question, such as whether to support a new JDK distribution on Windows. You can run them separately without making them part of the current promise.

Suppose the team supports Temurin on Linux and Windows, plus Corretto on Linux. There are three required rows, not four. If Corretto on Windows is interesting but not supported, add it only when you know what you will do with the result. Otherwise you are paying for another run and teaching the team to ignore one more check.

Be precise about what a green row means. `mvn verify` tests what the project binds to the Maven lifecycle through the `verify` phase. It does not automatically test the container image, a production database, or a service your tests never start. A matrix multiplies the tests you already have; it does not expand what those tests assert.

Do not add a Java version axis just because the syntax makes it easy. A project compiled for Java 25 cannot validate execution of those class files on an older JVM by swapping the JDK in one row. That would be a test of an unsupported configuration, not another useful signal about `parcel-api`.

**Key points**
- Give each axis a question that can change an engineering decision.
- Multiply the lengths of independent axes to count the default rows.
- Keep support promises distinct from experiments, and do not confuse more rows with better tests.

## Write the Workflow

Put the first matrix in `.github/workflows/java-ci.yml`. It assumes `parcel-api` has a root `pom.xml` and commits both Maven Wrapper launchers, `mvnw` and `mvnw.cmd`, along with their configuration. The wrapper selects the project’s Maven version rather than relying on whichever version is preinstalled on the runner. Commit the Unix launcher with its executable bit set.

A *runner* is the machine and agent that execute a job. `runs-on` selects a runner label, such as `ubuntu-24.04` or `windows-2025`. An *expression* such as `${{ matrix.os }}` reads the value that GitHub Actions assigned to the current row. That value is available before a runner starts, so it can determine which machine the job needs.

```yaml
name: Java CI

on:
  pull_request:

permissions:
  contents: read

jobs:
  verify:
    name: Verify Java 25 / ${{ matrix.os }}
    runs-on: ${{ matrix.os }}
    strategy:
      fail-fast: false
      matrix:
        os:
          - ubuntu-24.04
          - windows-2025
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - name: Verify on Linux
        if: runner.os == 'Linux'
        run: ./mvnw --batch-mode verify
      - name: Verify on Windows
        if: runner.os == 'Windows'
        run: .\mvnw.cmd --batch-mode verify
```

The two final steps spell out the platform difference rather than relying on a shell to find the right launcher. Each row runs one launcher and skips the other. Both invoke the same Maven phase. `--batch-mode` makes Maven run without interactive prompts, which is what you want on a runner with nobody at the keyboard.

```mermaid
flowchart LR
    A["Java CI"] --> B["Verify job template"]
    B --> C["Linux row"]
    B --> D["Windows row"]
    C --> E["Linux Maven launcher"]
    D --> F["Windows Maven launcher"]
    E --> G["Linux result"]
    F --> H["Windows result"]
```
1. **Java CI** is the workflow that starts for the pull request.
2. **Verify job template** is the single `verify` definition containing checkout, JDK setup, and test steps.
3. **Linux row** binds `matrix.os` to `ubuntu-24.04`; **Windows row** binds it to `windows-2025`. Each row goes to a matching runner.
4. **Linux Maven launcher** is `./mvnw`; **Windows Maven launcher** is `.\mvnw.cmd`. The conditions select the appropriate step after checkout and JDK setup.
5. **Linux result** records the outcome of the Linux job, and **Windows result** records the Windows outcome. Neither row needs the other’s workspace or build output.

`fail-fast: false` keeps the remaining matrix runs from being canceled just because one fails. If Linux fails first, you still want to find out whether Windows hits the same assertion or fails on a different operation. That extra information costs runner time. On a much larger matrix, stopping early can be the better trade.

When the support list grows to three combinations, replace the expansion rule with an explicit list. `include` can define the rows on its own. The following is the replacement for the top of the `verify` job; keep the steps from the complete workflow and change the `distribution` input of `actions/setup-java@v6` from `temurin` to `${{ matrix.distribution }}`.

```yaml
name: Verify Java 25 / ${{ matrix.os }} / ${{ matrix.distribution }}
runs-on: ${{ matrix.os }}
strategy:
  fail-fast: false
  matrix:
    include:
      - os: ubuntu-24.04
        distribution: temurin
      - os: windows-2025
        distribution: temurin
      - os: ubuntu-24.04
        distribution: corretto
```

Include the distribution in the job’s display name as soon as it distinguishes rows. Otherwise two Linux jobs can look alike in the pull request even though they run different JDKs. The `verify` job identifier in YAML is still the same; the display name identifies a row to a human reading the checks.

Use independent axes when you want every pairing, `exclude` when you need to remove a small number of pairings from that product, and an `include`-only list when you want readers to see exactly what runs. With both axes and `include`, an entry can merge into existing eligible combinations when it does not overwrite their original axis values. If it cannot merge into any original combination, it creates a new one. That behavior is useful, but it is not the same as “append this exact row” in every case.

**Key points**
- Keep the Maven command the same where possible and vary the inputs that matter.
- Give each row a display name you can distinguish without opening its log.
- Prefer independent axes for a full grid and explicit rows for a short support list.

## Under the Hood

The line `runs-on: ${{ matrix.os }}` has to be resolved before a runner is chosen. GitHub Actions does not send one job to Linux and ask that runner to start a Windows job. Matrix expansion and runner selection happen in the service. The runner receives work for a particular row.

The sequence here uses the concrete boundaries a developer can observe: the GitHub Actions service, the job queue, a runner, and the shell process that starts Maven. It does not depend on a particular service class or an undocumented scheduler implementation.

```mermaid
sequenceDiagram
    participant Event as Pull request
    participant Actions as Actions
    participant Queue as Job queue
    participant Runner as Runner
    participant Maven as Maven
    Event->>Actions: Trigger Java CI
    Actions->>Actions: Expand rows and bind values
    Actions->>Queue: Queue one job per row
    Queue->>Runner: Assign a matching job
    Runner->>Runner: Check out code and set JDK
    Runner->>Maven: Start wrapper and verify
    Maven-->>Runner: Return process exit status
    Runner-->>Actions: Report logs and job result
```
1. **Pull request** triggers **Actions** through `on: pull_request`. The service evaluates the workflow for that event; there is no runner evaluating the YAML on the author’s machine.
2. **Actions** expands the matrix into rows. Each row carries key-value data, such as `os: windows-2025` and `distribution: temurin`. Expressions read that row’s data when resolving the job name, runner label, or an action input.
3. **Actions** makes a separate job eligible for scheduling for each row. **Job queue** represents the waiting work. A row may wait for a matching runner or for a concurrency slot. Eligibility does not mean all rows start together.
4. **Job queue** assigns a matching job to **Runner**. The Linux and Windows jobs are separate units of work, not two threads in a shared Java process. They cannot read each other’s checkout or `target` directory.
5. **Runner** runs checkout and sets up the JDK before it reaches the Maven steps. It evaluates the step condition for its own operating system. The step for the other system is skipped.
6. **Runner** starts the selected wrapper using the step’s shell. The wrapper starts **Maven** with the configured JDK, and Maven runs the phases through `verify`, including the tests enabled by the project.
7. **Maven** finishes, and its exit status propagates through the wrapper and shell to **Runner**. An ordinary nonzero exit makes that step fail. A successful command is only a step result; later steps, if present, can still fail the job.
8. **Runner** reports logs and the job result to **Actions**. The service displays the row separately and applies workflow policy, such as whether a failure should cancel other rows.

There are two kinds of configuration in that sequence. Job-level inputs such as `runs-on` must be known to the service before a job can be assigned. Step-level work, such as reading the checked-out `pom.xml` or printing `java -version`, happens on the assigned runner. A step cannot alter the matrix that created its job; by the time the step runs, that row already exists.

The same ordering explains why a job-level `if` is the wrong tool for discarding a row by `matrix.os`. GitHub Actions evaluates that condition before applying the matrix. Use `exclude` or explicit `include` rows to prevent job creation. A step-level `if`, like the Windows launcher condition, is appropriate when the row must exist but a particular operation should run only within some rows.

Parallelism is another boundary. Actions can schedule independent rows on different runners. Inside a row, workflow steps run in order. Maven and its test plugins decide whether to run tests on multiple threads or in forked JVMs. Adding a matrix axis does not make any one Maven invocation run more threads or divide your tests among rows. The same tests run more than once unless you explicitly change the test selection.

### See It Yourself

Add this temporary step after `actions/setup-java@v6` in the three-row workflow. `bash` makes the diagnostic script use the same shell syntax on both GitHub-hosted operating systems in the example. The `env` entries pass resolved values as data instead of inserting them into the shell script.

```yaml
- name: Show row and Java version
  shell: bash
  env:
    ROW_OS: ${{ matrix.os }}
    ROW_JDK: ${{ matrix.distribution }}
    AGENT_OS: ${{ runner.os }}
  run: |
    printf 'Matrix OS: %s\n' "$ROW_OS"
    printf 'Matrix distribution: %s\n' "$ROW_JDK"
    printf 'Runner OS: %s\n' "$AGENT_OS"
    java -version
```

Push the change to the pull request and open the workflow run. First count the three job names. Then open both Linux jobs: their matrix operating system will match, but their distribution values will differ. Finally, open the Windows job and compare its configured label with the runner operating system. A label selects the image; the runner context reports the operating system as `Linux` or `Windows`. Remove the diagnostic step when you no longer need it.

**Key points**
- The service expands the matrix and resolves the runner label before a runner executes a step.
- Rows have separate job executions, logs, and results. The GitHub-hosted runners in this example also give each row a fresh filesystem.
- Control row creation in the matrix; use step conditions to control work inside a row.

## Control Cost and Failure

A matrix often reduces the time a developer waits for multiple checks by running them in parallel. It does not reduce total work. Three rows each checkout the code, prepare Java, and run Maven. If the runners are busy, the last row can spend more time waiting than executing. On a self-hosted runner pool, matrix work can delay unrelated jobs competing for the same machines.

A second bottleneck can sit outside the runner. If each row sends integration traffic to the same test database, all three can hit it together. Even a single slow database operation can then turn several rows red. Concurrency control lowers the number of simultaneous jobs, but does not fix tests that share mutable state. If rows can touch the same record or schema, isolate that state or keep the shared-resource test in a separate job.

```mermaid
flowchart TD
    A["Three selected rows"] --> B["Parallel limit of two"]
    B --> C["First two rows run"]
    B --> D["Third row waits"]
    C --> E["A row finishes"]
    E --> F["Third row can run"]
    D --> F
```
1. **Three selected rows** are the required combinations in the support list. None is removed to control load.
2. **Parallel limit of two** caps how many jobs from this matrix can run at once. Runner availability can lower actual parallelism further.
3. **First two rows run** illustrates the case where two matching runners are available. The diagram does not prescribe which combinations start first.
4. **Third row waits** because the two slots are occupied. It has not failed or been excluded.
5. **A row finishes** and releases a slot. With fail-fast disabled, even a failure leaves the remaining row eligible to run.
6. **Third row can run** once it has both a slot and a matching runner. The result arrives later than it would with three available slots.

Here is a common wrong fix for capacity pressure, shown as a replacement `strategy` for the original Temurin matrix. This has a legitimate use when Windows is outside the support policy. It is wrong when the aim is to run both checks without overlap.

```yaml
strategy:
  fail-fast: false
  matrix:
    os:
      - ubuntu-24.04
      - windows-2025
    exclude:
      - os: windows-2025 # Wrong for capacity: this removes the Windows check.
```

Use `max-parallel` to limit simultaneous work without deleting a supported combination. This replacement preserves both operating systems and runs at most one row at a time.

```yaml
strategy:
  fail-fast: false
  max-parallel: 1 # Limits overlap without removing either row.
  matrix:
    os:
      - ubuntu-24.04
      - windows-2025
```

Set the limit on the job whose matrix creates the load. `max-parallel` does not serialize other workflows or repositories. If ten pull requests each start this matrix, each workflow run has its own limit. Treat the cap as a local control, not a reservation system for the whole organization.

Decide what a failure means separately from how many rows run. `fail-fast` decides whether a failure should stop other matrix work. `continue-on-error` at job level decides whether a row’s failure is allowed to be non-blocking. Neither fixes a flaky test. For a short-lived JDK experiment, job-level `continue-on-error: ${{ matrix.experimental }}` is reasonable if every row explicitly sets that flag and only the experiment sets it to `true`. Never apply the same allowance to a supported row just to keep the pull request green.

Watch for two quieter failures. First, every row in a workflow run must not publish a report under the same artifact name if those rows upload independent artifacts. Include both the operating system and the distribution in the name so a Windows failure cannot be confused with a Linux report. Second, if repository rules require a named check before merging, changing the matrix’s job names can leave the rules waiting for a name you no longer emit. Coordinate renames with the rule change, or make a stable summary job the required check.

**Key points**
- Use `max-parallel` to cap simultaneous work and `exclude` to change coverage.
- Decide independently whether a failed row stops other work and whether its result blocks a merge.
- Keep shared test resources isolated, and give per-row reports distinct names.

## What Matrix Builds Are NOT

```mermaid
flowchart TD
    A["What changed"] --> B["Environment"]
    A --> C["Test subset"]
    A --> D["Order of work"]
    B --> E["Compatibility matrix"]
    C --> F["Test sharding"]
    D --> G["Job dependencies"]
```
1. **What changed** asks why you need another job before you write another matrix value.
2. **Environment** means the same tests need to run under another operating system, JDK, or other supported configuration. That calls for a **Compatibility matrix**.
3. **Test subset** means a row gets a different portion of the test suite. That is **Test sharding**, which needs an explicit rule for assigning tests to jobs.
4. **Order of work** means one job cannot proceed until another has finished. That calls for **Job dependencies**, expressed with `needs`, not a particular order of rows.

### Not Automatic Test Sharding

A *shard* is a subset of the suite assigned to one worker. Duplicate `mvn verify` across three rows and you run three full suites, not one suite split into thirds. If the bottleneck is a slow suite on a single supported environment, first confirm where the time goes. Three additional environments may increase cost without getting that first result back sooner.

You can use a matrix to carry shard numbers, but the test runner still needs a rule that maps each test to exactly one shard. Without that rule, a shard number is just a value in the job configuration.

### Not a Job Dependency Graph

A job dependency says “this job waits for that job.” Matrix rows are independent. Listing Linux before Windows in YAML does not mean Windows waits for a successful Linux run. Even `max-parallel: 1` limits overlap rather than expressing a success prerequisite between rows.

Use `needs: verify` on a separate job when it must wait for the matrix. A deployment job, for example, should depend on a successful verification result rather than run once for every operating system. Making deployment itself a matrix step would run it in every eligible row.

### Not a Shared Build Directory

These GitHub-hosted jobs do not share a `target` directory. If the Linux row compiles the application, the Windows row cannot pick up those files by using the same local path. Do not assume this isolation on self-hosted runners: they can retain workspace files or use shared storage.

If the question is “does this exact release JAR run on both systems?”, build that JAR once and pass it explicitly as an artifact, a file preserved by the workflow service for later use. That is a different test from building the same source on both systems. Pick the one that matches how you ship the software.

**Key points**
- Compatibility matrices repeat checks across configurations; shards split the work.
- Use `needs` for ordering between jobs, not row order or a parallelism cap.
- Decide whether to verify repeated builds from source or one specific release artifact.

## Putting It All Together

For `parcel-api`, keep the three explicit rows: Linux with Temurin, Windows with Temurin, and Linux with Corretto, all on Java 25. Keep `fail-fast: false` so a broken pull request can still tell you whether the failure is platform-specific. Set a parallel limit only if runner capacity or shared dependencies warrant it.

The team also wants one check name to require before merging, even if it changes the support list. A *summary job* is an ordinary job that depends on verification and reports one pass or failure. Give it a stable display name and have it fail if verification failed, was canceled, or was skipped. This workflow treats every verification row as required; it does not allow any of them to fail.

```mermaid
flowchart LR
    A["Linux Temurin"] --> D["Verify result"]
    B["Windows Temurin"] --> D
    C["Linux Corretto"] --> D
    D --> E["Java compatibility"]
    E -->|Pass| F["Merge check satisfied"]
    E -->|Fail| G["Inspect failed row"]
```
1. **Linux Temurin**, **Windows Temurin**, and **Linux Corretto** each run `verify` with Java 25 in a separate job. These are the three supported combinations.
2. **Verify result** is the dependency result exposed to a job that names `verify` in `needs`. That job waits for the matrix rather than selecting one of its rows.
3. **Java compatibility** checks that dependency result and exposes a stable check name. It does not run Maven again.
4. On **Pass**, **Merge check satisfied** means this check no longer blocks the merge. Other repository requirements still apply.
5. On **Fail**, **Inspect failed row** means opening the individual verification logs to see which combination failed. If a run was canceled or skipped, inspect its status rather than assuming it reached Maven.

Add this job under `jobs`, alongside `verify`. The normal dependency behavior would skip the summary after a verification failure. `always()` makes the summary eligible to evaluate the dependency result instead. It cannot guarantee a runner will finish the summary if someone cancels the entire workflow.

```yaml
compatibility:
  name: Java compatibility
  needs: verify
  if: ${{ always() }}
  runs-on: ubuntu-24.04
  steps:
    - name: Require successful verification
      shell: bash
      env:
        VERIFY_RESULT: ${{ needs.verify.result }}
      run: |
        if [[ "$VERIFY_RESULT" != success ]]; then
          printf 'Verification result: %s\n' "$VERIFY_RESULT"
          exit 1
        fi
```

After a run has published the check, configure the repository’s merge rule to require `Java compatibility`. Keep the row checks visible for diagnosis. To verify the arrangement, use a pull request that deliberately fails a test on a supported row, confirm that the other rows still finish, and confirm that the summary fails. Revert the intentional failure and check that the same summary name turns green. That tests the merge policy as well as the YAML.

The next time a developer changes the label exporter, Linux and Windows both run the same tests. If Windows finds an open file, the author gets a specific failing row before merge. If the team later adds another supported combination, it changes the coverage list without copying the job or renaming the check that protects the branch.

**Key points**
- Keep the matrix small enough that every required row has a clear purpose.
- Use a stable summary check for merge policy and per-row checks for diagnosis.
- Verify the failure path as well as the green path before relying on a new required check.
