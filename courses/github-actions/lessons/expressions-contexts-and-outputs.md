# Expressions, Contexts and Outputs

The `orders-api` CI workflow runs `./mvnw test` when an eligible `pull_request` event triggers it. The command lives in a GitHub Actions workflow: a YAML file that defines jobs. A job is a set of steps executed in order by a worker called a runner.

Your team wants two more options for manual runs. **Full verify** should add a job that runs `./mvnw verify`. **Plan only** should show which Maven commands would run without starting either one. Pull requests should keep running the unit tests.

The first attempt puts the decision inside the Maven step. That keeps Maven from running in plan-only mode, but GitHub has already assigned a runner, checked out the repository, and installed Java. Moving the decision earlier exposes a second bug: the planning step publishes the text `false`, and GitHub treats that nonempty string as true in a condition.

The fix is to give one small job ownership of the plan and make the downstream job read it before asking for a runner. The workflow says which event started it, the planner says what to run, and the Maven job runs only when the plan explicitly permits it.

**An expression is a value or decision GitHub Actions computes from contexts, which are named groups of workflow data that can include outputs published by earlier steps or jobs.**

## Choose Where the Decision Belongs

Ask what you want to avoid. If you want to skip a command but still use the runner for other work, put the decision on a step. If there is no work for the runner at all, put the decision on the job. The distinction matters because a job condition is evaluated before GitHub assigns a runner for that job; a shell condition runs after the runner and shell have started.

```mermaid
flowchart LR
    A["Event data"] --> B["Job condition"]
    B -->|"True"| C["Runner"]
    B -->|"False"| D["Skipped job"]
    C --> E["Bash step"]
```
1. **Event data** tells GitHub how the run started and supplies any values submitted with a manual request.
2. **Job condition** reads the data available for that job and decides whether the job should run.
3. On **True**, GitHub can assign a **Runner**. On **False**, it records a **Skipped job** without assigning one.
4. The **Runner** starts the **Bash step** when the job reaches it. Bash can then read its environment or inspect files on that runner.

An expression sits inside `${{ }}`. In `github.event_name`, `github` is a context and `event_name` is a property in it. The value is `pull_request` for a pull request and `workflow_dispatch` for an event that starts the workflow manually. The `inputs` context carries manual input values. If you declare `full_verify` as a Boolean, `inputs.full_verify` is a Boolean; the corresponding value under `github.event.inputs` is a string.

A context is available only where GitHub can supply it. For example, `matrix` contains the values for one copy of a job run with different settings. It is not available in a job-level `if`, because GitHub checks the condition before creating those copies. A missing property on an available context and a context that is not allowed in that field are different problems: the former evaluates to an empty string; the latter can make the workflow invalid.

This excerpt shows the boundary. GitHub evaluates the job's `if`. The runner prepares the step's `env`, a mapping of environment variable names to values. Bash expands `"$FULL_VERIFY"` only after the step starts.

```yaml
jobs:
  explain_request:
    if: ${{ github.event_name == 'workflow_dispatch' }}
    runs-on: ubuntu-latest
    steps:
      - name: Explain the manual request
        env:
          FULL_VERIFY: ${{ inputs.full_verify }}
        shell: bash
        run: |
          if [[ "$FULL_VERIFY" == true ]]; then
            printf '%s\n' 'Full verification requested'
          else
            printf '%s\n' 'Unit tests only'
          fi
```

The same input goes through two representations. It starts as a Boolean in `inputs`. It arrives in the Bash process as the text `true` or `false`, because environment variables carry strings. Bash therefore compares the value with `true` rather than checking whether it is nonempty. Writing `$FULL_VERIFY` in the job's `if` would not perform that comparison: there is no Bash process at that point.

GitHub allows you to omit `${{ }}` in an `if` because that field already expects an expression. This lesson keeps the delimiters so you can see which language is evaluating a line. They also keep a leading `!`, as in `${{ !cancelled() }}`, from being read as YAML syntax.

**Key points**
- Put a condition on the job when a skipped run should not claim a runner.
- `${{ ... }}` is GitHub Actions syntax; `$NAME` inside a Bash script is shell syntax.
- Use `inputs` for typed manual inputs and expect strings at the shell boundary.

## Pass a Test Plan Between Jobs

The planner produces two values: `run_tests`, the permission to start the Maven work, and `lanes`, the list of Maven lifecycle phases to invoke. A lane is one copy of the downstream job with one selected phase, `test` or `verify`. GitHub Actions calls the configuration that creates those copies a *matrix*. The matrix key is named `goal`, but its values are lifecycle phases, not plugin goals.

A step output is a named string published by a step. A job output is a named string that the job declares for other jobs to read. These are separate on purpose: the planner can have several implementation steps, but consumers should depend only on the two values it publishes as its contract.

```mermaid
flowchart LR
    A["choose step"] --> B["Step outputs"]
    B --> C["plan job outputs"]
    C --> D["needs.plan"]
    D --> E["test_orders condition"]
    E -->|"Eligible: read needs.plan.outputs.lanes"| F["test_orders matrix"]
```
1. The **choose step** writes `run_tests` and `lanes` to the runner-provided output file.
2. **Step outputs** hold those strings under the step ID `choose`, so another step in `plan` can read them.
3. **plan job outputs** select which step values to expose outside the job. A step output is not exported to other jobs by default.
4. **needs.plan** makes the published values available to a job that declares `needs: plan`. That declaration also makes the consumer wait for `plan`.
5. **test_orders condition** reads `run_tests` to decide whether to proceed.
6. **test_orders matrix** reads and decodes `lanes` only if the condition allows the job to proceed.

Here is the smallest version of the producer. `id: choose` makes the step addressable; the display name that appears in the run log does not.

```yaml
jobs:
  plan:
    runs-on: ubuntu-latest
    outputs:
      run_tests: ${{ steps.choose.outputs.run_tests }}
      lanes: ${{ steps.choose.outputs.lanes }}
    steps:
      - name: Choose Maven goals
        id: choose
        shell: bash
        run: |
          printf 'run_tests=%s\n' 'true' >> "$GITHUB_OUTPUT"
          printf 'lanes=%s\n' '["test","verify"]' >> "$GITHUB_OUTPUT"
```

`GITHUB_OUTPUT` is an environment variable containing a path, not the output value itself. `>>` appends a `name=value` record to that file. Printing the same record without the redirection puts it in the log; it does not publish a step output. The quotes around the JSON keep Bash from interpreting it and are not written to the file.

The consumer reads strings through `needs.plan.outputs`. The permission is already in the format the condition wants: compare it with the string `'true'`. The matrix needs a list, so `fromJSON` parses the JSON string into an array. Without that conversion, `["test","verify"]` is text, not two values of `goal`.

```yaml
jobs:
  test_orders:
    needs: plan
    if: ${{ needs.plan.outputs.run_tests == 'true' }}
    strategy:
      matrix:
        goal: ${{ fromJSON(needs.plan.outputs.lanes) }}
    runs-on: ubuntu-latest
    steps:
      - name: Show selected Maven phase
        env:
          MAVEN_GOAL: ${{ matrix.goal }}
        run: |
          printf 'Selected goal: %s\n' "$MAVEN_GOAL"
```

`needs` exposes direct dependencies. If you insert a job called `review_plan` between these jobs, and `test_orders` needs only `review_plan`, `needs.plan` is not populated just because `review_plan` depends on it. Either declare `plan` as a direct dependency or have `review_plan` publish the result it owns. Make the data dependency visible instead of assuming it follows every edge in the job graph.

Use a planning job when it computes something the consumer cannot know from its own inputs, when several jobs need the same decision, or when you want a plan-only mode with a visible record. If all you need is to gate one job on a manual checkbox, a direct expression on that job is cheaper and easier to read.

**Key points**
- Write step outputs to `GITHUB_OUTPUT`; declare job outputs separately.
- `needs` establishes both execution order and access to a direct dependency's outputs.
- Keep output strings as strings for comparisons; decode JSON only where you need structured data.

## Under the Hood

Two systems cooperate here. The GitHub service decides which jobs are eligible and schedules them. The runner executes the steps for an assigned job. The service can establish job dependencies from YAML before the planner runs, but it cannot know the planner's outputs until the runner reports them. There is no shared file that the service watches during the script.

```mermaid
sequenceDiagram
    participant G as GitHub
    participant R as Runner
    participant B as Bash
    participant F as Output file
    participant S as Steps map
    G->>G: Build job graph
    G->>R: Assign plan job
    R->>R: Evaluate choose step condition
    R->>F: Create choose's output file
    R->>B: Run choose with file path
    B->>F: Append plan records
    B-->>R: Exit with status
    R->>F: Read plan records
    R->>S: Store outputs under choose using its execution context
    R->>S: Read choose outputs
    R-->>G: Report result and outputs
    G->>G: Check test_orders condition
    alt test_orders is eligible
        G->>G: Expand matrix and queue job copies
    else Gate denies work
        G->>G: Do not expand the matrix or start test_orders
    end
```
1. **GitHub** builds the job graph: jobs are nodes, and `needs` declarations say which nodes wait for which others. `test_orders` waits for `plan`; no `test_orders` matrix copies have been created yet.
2. **GitHub** assigns `plan` to a **Runner**. `plan` has no prerequisite, so it does not have to wait for another job's result.
3. `StepsRunner` evaluates the `choose` step's condition. Once the step is selected to run, `FileCommandManager.InitializeFiles` creates its **Output file** before the script starts. The step-specific path keeps records separate; the runner uses the step execution context to store them under `choose`.
4. For the `run` step, `ScriptHandler` prepares the script and launches **Bash** with the output file path in `GITHUB_OUTPUT`.
5. **Bash** appends two records to the **Output file**. This is an ordinary file write in the shell process. It does not change a GitHub context while the script is running.
6. **Bash** exits and returns a status to the **Runner**. The runner can then finish the step knowing both how the process ended and that the foreground script has finished writing.
7. The **Runner** reads the **Output file** during file-command processing. `SetOutputFileCommand` reads the output records and calls `ExecutionContext.SetOutput` for each parsed name and value.
8. The **Runner** stores those values in the **Steps map** managed by `StepsContext`. In this job the map has an entry for `choose`, with a nested `outputs` mapping that holds string values. Later steps can now resolve `steps.choose.outputs.lanes` without reading the file themselves.
9. At job finalization the **Runner** reads the **Steps map** again, this time to evaluate the expressions under `jobs.plan.outputs`. `JobExtension` does this after the steps have run so the declared job outputs can refer to results that did not exist when the job started.
10. The **Runner** reports the result and publishable outputs to **GitHub**. It can omit an empty output or one it detects may contain a secret. Seeing a value in a successful step does not guarantee that value was sent as a job output.
11. **GitHub** checks the `test_orders` condition with `needs.plan` populated. By default the job also requires its dependencies to succeed. If the planner failed, or the permission is not `'true'`, the flow stops at this arrow.
12. If permitted, **GitHub** parses `lanes` through the matrix expression, creates a job copy for each goal, and queues those copies for runners. Each copy gets its own `matrix.goal`.

The process boundary explains why `export LANES=...` does not publish anything. An export affects the shell process and its children. It cannot update the parent runner's environment. Writing the file works because the runner explicitly reads it after the shell exits and converts the records into entries in its own data structure.

The scheduling boundary explains why this is not a pool of Java threads. Steps within one job run in order. When a Maven step starts, Maven uses a Java process on that job's runner. Two matrix copies can run at the same time if runner capacity permits; they are separate jobs, not threads sharing a single Maven process or its environment.

### See It Yourself

Add this step immediately after `choose` in `plan`. It reads the published values through `steps`, not through the old file path. Enable runner step debug messages by setting the repository variable `ACTIONS_STEP_DEBUG` to `true` if you also want to inspect output-file processing. Use these logs only for data that is safe to print.

```yaml
      - name: Inspect the published plan
        env:
          RUN_TESTS: ${{ steps.choose.outputs.run_tests }}
          LANES: ${{ steps.choose.outputs.lanes }}
        shell: bash
        run: |
          printf 'run_tests=%s\nlanes=%s\n' "$RUN_TESTS" "$LANES"
```

Run the final workflow with **Full verify** and **Plan only** both selected. The inspection step prints `run_tests=false` and `lanes=["test","verify"]`. The downstream job is skipped. Turn **Plan only** off and run it again: the array stays the same, the permission changes, and two job copies can start. That isolates the difference between calculating a plan and scheduling its work.

**Key points**
- GitHub schedules jobs; the runner executes steps and publishes their results.
- The output file is a handoff to the runner, not a live context.
- GitHub checks the job condition before it expands the matrix.

## Keep the Control Path Predictable

Treat outputs that decide what runs as an interface. The producer must publish `run_tests` as `true` or `false` and `lanes` as a JSON array of supported Maven lifecycle phases. The consumer refuses to start when permission is missing. These are separate checks: one protects the integrity of the plan; the other protects the decision to act.

```mermaid
flowchart TD
    A["Plan result"] -->|"Failed, skipped, or cancelled"| S["Do not start test_orders"]
    A -->|"Succeeded"| B["Check run_tests"]
    B -->|"Does not match 'true'"| S
    B -->|"Matches 'true'"| C["Decode lanes"]
    C -->|"Invalid JSON or invalid matrix shape"| D["Matrix configuration error"]
    C -->|"Accepted matrix array"| E["Create job copies"]
    E --> F["Check the selected phase in each Maven step"]
```
1. **Plan result** must be successful under the default dependency status check. A failed, skipped, or cancelled planner does not satisfy it.
2. **Check run_tests** compares the published string with `'true'`.
3. A missing or nonmatching output prevents `test_orders` from starting. A match leads to **Decode lanes**.
4. **Decode lanes** parses the output and supplies it to the matrix. Invalid JSON or a value that cannot be used as the `goal` axis, such as a JSON string instead of an array, causes a **Matrix configuration error**.
5. An accepted array creates job copies subject to runner capacity and `max-parallel`. Matrix expansion does not check Maven phase names: `["package"]` can create a copy, but the Maven step rejects `package` before invoking the wrapper.

### Compare the value, not its presence

GitHub uses *truthiness* when an expression needs a Boolean decision: a nonempty string counts as true. Both `'true'` and `'false'` are nonempty strings. This is the wrong gate:

```yaml
if: ${{ needs.plan.outputs.run_tests }} # The string 'false' passes this check.
```

Compare the output to the expected string instead:

```yaml
if: ${{ needs.plan.outputs.run_tests == 'true' }} # Missing and false both skip the job.
```

GitHub's string comparisons ignore case, so this consumer check is not a validator for exact lowercase spelling. Keep the producer canonical anyway: other consumers, including Bash, need not follow the same comparison rules. You could decode a Boolean with `fromJSON`, but that also means a missing value is invalid JSON. Use a comparison when absence should skip work; make the producer fail when absence would mean a broken contract. A skipped job is not evidence that tests passed.

### Keep run data out of shell source

A pull request title is event data supplied by a person. An expression placed directly in `run` is substituted into the script before Bash parses it. Shell quotes in the YAML do not solve this problem: the substituted value can change the script that Bash sees.

```yaml
steps:
  - name: Print the pull request title
    shell: bash
    run: |
      printf '%s\n' "${{ github.event.pull_request.title }}" # Wrong: inserts data into Bash source.
```

Pass the title in the environment instead. The script remains fixed, and quoted expansion passes the value as one argument.

```yaml
steps:
  - name: Print the pull request title
    env:
      PR_TITLE: ${{ github.event.pull_request.title }}
    shell: bash
    run: |
      printf '%s\n' "$PR_TITLE" # Right: Bash expands the value as data.
```

Quoting does not make a value safe for every purpose. Before passing a phase name to Maven, check that it is one of the phases this workflow supports. Before you write a value into a one-line output record, make sure it cannot contain extra lines that become additional records. The planner in this lesson writes only fixed Boolean strings and compact JSON arrays, so the record structure cannot be changed by a pull request title or branch name.

### Bound the amount of work before it is queued

A short output can request a lot of work. Every matrix lane repeats checkout, Java setup, and Maven startup. `verify` also goes through Maven's `test` phase, so running both goals can duplicate tests. Here the duplication buys independent results for a quick unit-test lane and a fuller verification lane. If you don't need both results, choose one lane instead.

Set `max-parallel` to limit how many jobs from this matrix run at once. It does not shrink the matrix or cap work across overlapping workflow runs. Keep the producer's list bounded as well. An allowlist in the Maven step is still useful, but it runs too late to prevent excess jobs from entering the queue.

**Key points**
- A nonempty `'false'` is truthy; compare published flags explicitly.
- Use step environment variables and quoted shell expansion for event data.
- Bound the list at the producer and concurrency at the matrix.

## What Expressions, Contexts and Outputs Are NOT

```mermaid
flowchart LR
    A["Producer step"] -->|"Write an environment update to GITHUB_ENV"| B["Later step in same job"]
    A -->|"Publish a named value"| C["Dependent job"]
    A -->|"Upload a report file"| D["Stored artifact"]
```
1. The **Producer step** can write an environment update to `GITHUB_ENV`. The runner applies it to later steps in the same job; the producing shell's environment does not change.
2. The **Producer step** can publish a named value for a **Dependent job** by writing to `GITHUB_OUTPUT` and having its job declare the corresponding job output.
3. The **Producer step** can upload a report file as a **Stored artifact**. That preserves the file's contents, not just the string that names it.

### Not a Shared Environment

Use `GITHUB_ENV` when a value is useful only to later steps in the same job. The step that writes the file does not get a new variable halfway through its execution. The runner reads the file afterward and supplies the variable when it starts the next step.

```yaml
steps:
  - name: Set a build label
    shell: bash
    run: printf 'BUILD_LABEL=%s\n' orders-api >> "$GITHUB_ENV"
  - name: Read the build label
    shell: bash
    run: printf '%s\n' "$BUILD_LABEL"
```

Don't use `GITHUB_ENV` to send the label to a different job. Even if two jobs happen to run on the same machine, the workflow does not share the first job's step environment with the second. Use an output when the second job needs the value.

### Not a File Transfer

An output of `target/surefire-reports` tells the next job the name of a directory. It does not deliver the reports in it. A workflow artifact is a file or set of files uploaded from a job and stored with the workflow run. Use one when you need the report itself.

This optional step belongs after Maven in `test_orders`. The name includes the goal so the two copies of the job do not try to upload under the same name. If Maven didn't get far enough to create reports, the step has no files to upload.

```yaml
      - name: Upload unit test reports
        if: ${{ !cancelled() }}
        uses: actions/upload-artifact@v7
        with:
          name: surefire-${{ matrix.goal }}
          path: target/surefire-reports/
          if-no-files-found: ignore
```

### Not a Status Override

Publishing `run_tests=true` does not turn a failed planner into a successful one. When an `if` does not contain a status check function, GitHub adds the default `success()` requirement. That protects the Maven job from acting on a partial plan left by a failed job.

A status check function asks GitHub about execution status. The report step above uses `!cancelled()` so that it can run after a test failure, but not when the run has been cancelled. If you need a message only when the planner failed, use a separate condition that says so:

```yaml
jobs:
  diagnose_plan:
    needs: plan
    if: ${{ !cancelled() && needs.plan.result == 'failure' }}
    runs-on: ubuntu-latest
    steps:
      - run: printf '%s\n' 'The planner failed; no Maven lanes were started.'
```

This diagnostic job does not change `plan`'s result. It is optional: in this small workflow, the failed job's own log is usually enough. Use a separate diagnostic job only when it can add information the failing job could not provide.

**Key points**
- `GITHUB_ENV` serves later steps in one job; job outputs serve direct consumers.
- A path in an output does not transfer a file.
- Keep status checks separate from the values your job publishes.

## Putting It All Together

Save the workflow as `.github/workflows/verify-orders.yml`. It assumes the `orders-api` repository has an executable Maven Wrapper at `./mvnw` and builds on Java 25. For the manual run option to be available, put the workflow on the default branch.

```mermaid
flowchart TD
    A["Pull request"] --> C["Choose test lane"]
    B["Manual run"] --> D["Read manual inputs"]
    D -->|"Full verify off"| C
    D -->|"Full verify on"| E["Choose test and verify lanes"]
    C --> F["Publish plan"]
    E --> F
    F -->|"Plan only"| G["Skip test orders"]
    F -->|"Run tests"| H["Run Maven for each selected phase"]
```
1. A **Pull request** goes to **Choose test lane** because the extra verification lane is a manual option.
2. A **Manual run** goes to **Read manual inputs**. **Full verify off** goes to **Choose test lane**; **Full verify on** goes to **Choose test and verify lanes**.
3. Both **Choose test lane** and **Choose test and verify lanes** lead to **Publish plan**, which records the selected phases and whether to invoke Maven for them.
4. From **Publish plan**, **Plan only** leads to **Skip test orders** even if two lanes were selected. **Run tests** leads to **Run Maven for each selected phase**, with one job copy per phase.

```yaml
name: Verify orders-api

on:
  pull_request:
  workflow_dispatch:
    inputs:
      full_verify:
        description: Add a Maven verify lane
        type: boolean
        required: true
        default: false
      plan_only:
        description: Publish the plan without running Maven
        type: boolean
        required: true
        default: false

permissions:
  contents: read

jobs:
  plan:
    runs-on: ubuntu-latest
    outputs:
      run_tests: ${{ steps.choose.outputs.run_tests }}
      lanes: ${{ steps.choose.outputs.lanes }}
    steps:
      - name: Choose Maven goals
        id: choose
        env:
          FULL_VERIFY: ${{ github.event_name == 'workflow_dispatch' && inputs.full_verify }}
          PLAN_ONLY: ${{ github.event_name == 'workflow_dispatch' && inputs.plan_only }}
        shell: bash
        run: |
          lanes='["test"]'
          if [[ "$FULL_VERIFY" == true ]]; then
            lanes='["test","verify"]'
          fi

          run_tests=true
          if [[ "$PLAN_ONLY" == true ]]; then
            run_tests=false
          fi

          printf 'run_tests=%s\nlanes=%s\n' "$run_tests" "$lanes" >> "$GITHUB_OUTPUT"
          printf 'run_tests=%s\nlanes=%s\n' "$run_tests" "$lanes"

  test_orders:
    name: Maven ${{ matrix.goal }}
    needs: plan
    if: ${{ needs.plan.outputs.run_tests == 'true' }}
    strategy:
      fail-fast: false
      max-parallel: 2
      matrix:
        goal: ${{ fromJSON(needs.plan.outputs.lanes) }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - name: Run Maven
        env:
          MAVEN_GOAL: ${{ matrix.goal }}
        shell: bash
        run: |
          case "$MAVEN_GOAL" in
            test|verify) ;;
            *) printf 'Unsupported Maven lane: %s\n' "$MAVEN_GOAL" >&2; exit 1 ;;
          esac
          ./mvnw -B -ntp "$MAVEN_GOAL"
```

The planner prints its two public values for inspection as well as writing them to the output file. It does not need repository checkout or Java because it computes the plan from event data alone. The Maven job uses `-B` for batch mode and `-ntp` to omit download progress. Invoking `verify` runs Maven's default lifecycle through the `verify` phase, including goals bound to that phase and earlier phases. Selecting `verify` does not configure integration tests by itself.

`fail-fast: false` lets one lane finish even if the other fails. That costs runner time but preserves both results, which helps when comparing the unit-test and verification lanes. Keep it only if those independent results are worth the extra work.

Check the workflow with a pull request, a manual full-verify run, and a manual plan-only run. Expect one Maven job copy, two copies, and no Maven job copies, respectively. Read the planner's two log lines first when a result surprises you. If the lines show the wrong plan, inspect the event and its inputs. If they show the right plan but the wrong work runs, inspect the published outputs, the job condition, and the matrix in that order.

**Key points**
- Keep the event, the plan, and the Maven command separate so each decision can be inspected.
- Gate the downstream job before decoding and expanding its matrix.
- Read the planner's values first when the workflow runs too much, too little, or nothing at all.
