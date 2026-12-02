# Reusable Workflows and Composite Actions

The orders service and the billing service both build with Java 25. Each repository has a GitHub Actions workflow that checks out its code, sets up Java, runs `./mvnw verify`, and saves the JAR. When the platform team changes how builds name their artifacts, it has to find and edit every copy.

The team extracts the repeated commands into a composite action: a named bundle of steps that runs inside an existing job. That helps when two jobs already agree on which machine to use and what access they need. It does not stop one repository from skipping tests or choosing a different machine.

The team then moves the build job into a reusable workflow: a workflow file another workflow can call as a job. The shared file now owns the machine selection, the build steps, and the artifact upload. Each service still owns the event that starts its build, such as opening or updating a pull request.

Orders also has a diagnostic job that needs Java and Maven but does not produce a JAR. It uses the same composite action without calling the shared build workflow. One level of reuse keeps setup consistent; the other keeps the build procedure consistent.

**A composite action reuses steps inside a job, while a reusable workflow reuses one or more complete jobs through a callable workflow file.**

## Choose the Boundary

A workflow is a YAML file that defines jobs and how they start. A job is a unit of work assigned to a runner, the machine that executes it. A step is a command or action that runs inside that job. Where you put `uses` tells GitHub which kind of work you want to reuse.

Put `uses` under `steps` when the caller should keep control of the job. The caller chooses the runner, grants access, and decides what to do before and after the action. For example, a diagnostic job can set up Java, print Maven’s version, and stop. Requiring it to call the full build workflow would make it run work it doesn’t need.

Put `uses` directly under a job identifier when the shared file should define the jobs. The caller can say when the build should run and which inputs it receives, but the called workflow defines the runner and steps. This is the better fit when checkout, verification, and artifact upload should change together.

```mermaid
flowchart TD
    A["Repeated CI work"] --> B["Reuse steps on the caller runner?"]
    B -->|Yes| C["Composite action"]
    B -->|No| D["Reuse complete jobs?"]
    D -->|Yes| E["Reusable workflow"]
    D -->|No| F["Keep the work local"]
```
1. **Repeated CI work** is the starting point: two or more callers perform the same operations.
2. **Reuse steps on the caller runner?** asks whether callers should keep control of their jobs. If yes, choose **Composite action** and insert the shared steps into each job.
3. If the caller should not own those steps as part of its own job, **Reuse complete jobs?** asks whether runner selection and job structure belong in the shared file. If yes, choose **Reusable workflow**.
4. If neither boundary fits, **Keep the work local**. Two commands that happen to look alike are not worth sharing if the teams need to change them independently.

A useful rule is to share the smallest contract that should change together. Java setup takes a Java version and prepares tools. A Maven build takes a Java version, verifies the project, and publishes an artifact under a known name. Treating these as separate contracts lets the diagnostic job share setup without also inheriting artifact policy.

That separation does not make the shared build mandatory. A repository can still define another workflow or omit the call. Reuse gives you one place to maintain the procedure; merge requirements are a separate control.

**Key points**
- Use step-level `uses` for a composite action and job-level `uses` for a reusable workflow.
- A composite action inherits the caller job’s runner and access.
- A reusable workflow defines its own jobs, but reuse alone does not enforce their use.

## Build the Shared Java Pipeline

The `orders-service` example assumes a single-module Spring Boot application with `pom.xml`, an executable `mvnw`, and its Maven Wrapper files committed. The Maven Wrapper is the repository’s launcher for the Maven distribution it declares. The build writes a JAR directly under `target/`. A multi-module repository needs a different artifact path rather than assuming the root `target/` contains every module’s output.

Start with three files in the same repository. This makes the example usable without a second repository or cross-repository access configuration.

```mermaid
flowchart TD
    A["Pull request"] --> B["Orders CI"]
    B --> C["Maven build workflow"]
    B --> D["Toolchain diagnostic job"]
    C --> E["Java setup action"]
    D --> E
    C --> F["Orders JAR artifact"]
```
1. A **Pull request** starts **Orders CI**, the caller workflow.
2. **Orders CI** calls the **Maven build workflow** and schedules the independent **Toolchain diagnostic job**. Neither waits for the other.
3. The **Maven build workflow** invokes the **Java setup action** before running Maven. The **Toolchain diagnostic job** invokes the same action in its own job, then prints version information.
4. After verification succeeds, the **Maven build workflow** uploads the **Orders JAR artifact**, a named set of files stored with the run.

### Define the Composite Action

Create `.github/actions/setup-java/action.yml`. The `runs.using` value declares a composite action. Its `runs.steps` are the steps that GitHub’s runner executes when it reaches the action.

```yaml
name: Set up Java for Maven
description: Install the requested Java version
inputs:
  java-version:
    description: Java version to install or select
    required: true
runs:
  using: composite
  steps:
    - name: Set up Java
      uses: actions/setup-java@v6
      with:
        distribution: temurin
        java-version: ${{ inputs.java-version }}
    - name: Print Java version
      shell: bash # Composite run steps declare their shell.
      run: java -version
```

The composite exposes one input and fixes the distribution to Temurin. That is a deliberate contract: callers can select the version without deciding which distribution every job installs. Composite action inputs are strings, so the workflow passes `"25"` as a quoted value.

The action does not check out the repository, invoke Maven, or upload files. Those decisions belong to the job. A local action must be present at the specified path under `GITHUB_WORKSPACE` before the step runs. In this example, checking out the caller repository puts it there.

### Define the Reusable Workflow

Create `.github/workflows/maven-build.yml`. The `workflow_call` trigger makes this file callable. It also declares the input and output contract. A workflow output is a named value passed back to the caller; here, it is the name of the uploaded artifact, not the contents of the JAR.

```yaml
name: Maven build
on:
  workflow_call:
    inputs:
      java-version:
        description: Java version for the build
        type: string
        default: "25"
      artifact-name:
        description: Name to give the uploaded JAR artifact
        type: string
        required: true
    outputs:
      artifact-name:
        description: Name of the uploaded artifact
        value: ${{ jobs.verify.outputs.artifact-name }}

jobs:
  verify:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      artifact-name: ${{ steps.publish-name.outputs.artifact-name }}
    steps:
      - name: Check out the service
        uses: actions/checkout@v7

      - name: Set up Java
        uses: ./.github/actions/setup-java
        with:
          java-version: ${{ inputs.java-version }}

      - name: Verify with Maven
        shell: bash
        run: ./mvnw -B verify

      - name: Upload the JAR
        uses: actions/upload-artifact@v7
        with:
          name: ${{ inputs.artifact-name }}
          path: target/*.jar
          if-no-files-found: error # An empty upload is a build failure.

      - name: Publish artifact name
        id: publish-name
        shell: bash
        env:
          ARTIFACT_NAME: ${{ inputs.artifact-name }}
        run: printf 'artifact-name=%s\n' "$ARTIFACT_NAME" >> "$GITHUB_OUTPUT"
```

Invoking `verify` runs Maven’s default lifecycle through the `verify` phase, including `test` and `package`. The project’s goal bindings and skip settings determine which tests, packaging goals, and other checks actually run. The upload catches a separate problem: a successful Maven invocation that leaves no JAR at the agreed path. The last step publishes the name only after the upload succeeds. This example uses fixed, single-line names supplied by the caller.

### Call Both Forms of Reuse

Create `.github/workflows/ci.yml`. The `build` job calls a workflow; the `toolchain` job invokes an action from its `steps` list. The `report` job uses `needs` to wait for `build` and read its output.

```yaml
name: Orders CI
on:
  pull_request:

permissions:
  contents: read

jobs:
  build:
    uses: ./.github/workflows/maven-build.yml
    with:
      java-version: "25"
      artifact-name: orders-service-jar

  toolchain:
    runs-on: ubuntu-latest
    steps:
      - name: Check out the service
        uses: actions/checkout@v7
      - name: Set up Java
        uses: ./.github/actions/setup-java
        with:
          java-version: "25"
      - name: Print Maven version
        shell: bash
        run: ./mvnw -B --version

  report:
    needs: build
    runs-on: ubuntu-latest
    steps:
      - name: Report build result
        shell: bash
        env:
          ARTIFACT_NAME: ${{ needs.build.outputs.artifact-name }}
        run: |
          printf 'Uploaded artifact: %s\n' "$ARTIFACT_NAME"
```

On a successful run, `report` prints `Uploaded artifact: orders-service-jar`. The report job does not have the JAR on disk. It has the output string, and the JAR is in the run’s artifact storage. A real consumer that needs the file must download the artifact. If you only want a human-readable message, put it in the build job instead of paying for a separate runner as this example does to demonstrate the output contract.

**Key points**
- Put composite action metadata in `action.yml` and reusable workflows directly in `.github/workflows`.
- Check out the caller repository before using an action by local path.
- Publish small values as outputs and transfer files as artifacts.
- Fail the job if its promised artifact is missing.

## Under the Hood

Consider two lines: `uses: ./.github/workflows/maven-build.yml` at job level and `uses: ./.github/actions/setup-java` at step level. The first changes which jobs GitHub schedules. The second changes what an already assigned runner executes. A rejected workflow call can fail before any runner is assigned. If no steps ran, check the run’s reported error and job status before deciding whether the problem was workflow validation, scheduling, or runner initialization.

```mermaid
sequenceDiagram
    participant Event as PR
    participant Service as GitHub
    participant Runner as Runner
    participant Setup as Setup
    participant Store as Artifacts
    Event->>Service: Start Orders CI
    Service->>Service: Resolve build workflow
    Service->>Runner: Assign verify job
    Runner->>Runner: Check out service
    Runner->>Setup: Run local action
    Setup-->>Runner: Java ready
    Runner->>Runner: Run Maven verify
    Runner->>Store: Upload JAR
    Store-->>Runner: Upload succeeds
    Runner->>Service: Return job result
    Service->>Service: Map workflow output
```
1. **PR** sends a pull-request event to **GitHub**. The matching trigger starts **Orders CI**.
2. **GitHub** resolves the local reusable workflow reference and validates the call against the declared inputs. This is a scheduling operation, not a shell command.
3. **GitHub** assigns the **verify** job to a **Runner** that matches the called workflow’s `runs-on` value.
4. The **Runner** runs checkout, which puts the service repository in the job workspace. That supplies the source, `mvnw`, and the local composite action file.
5. The **Runner** reads and invokes **Setup**, the local composite action. Its embedded action selects Java and its shell step prints the Java version. **Setup** returns control to the runner with Java available to later steps.
6. The **Runner** executes Maven in the same workspace. Maven reads the project and produces the JAR there.
7. The **Runner** runs the upload action, which sends the matching JAR to **Artifacts**. A successful upload lets the subsequent output step run.
8. The **Runner** returns the job result and its output to **GitHub**. **GitHub** maps the job output to the workflow output so dependent caller jobs can read it.

### Before a Runner Is Assigned

GitHub starts from the caller workflow and its event. It resolves a same-repository call such as `./.github/workflows/maven-build.yml` from the same commit as the caller workflow. An external call instead names the repository, workflow path, and Git reference. This resolution happens before checkout: checking out a different branch inside a job cannot change the reusable workflow that defined the job.

GitHub binds the caller’s `with` values to the called workflow’s `workflow_call` inputs. A missing required input or an undeclared input is a contract problem, not a Maven problem. GitHub also uses job dependencies such as `needs` to decide when each job can run. Think of this as a dependency graph: `report` is eligible after `build` succeeds, while `toolchain` has no dependency on either one.

The `build` entry is a call, not an extra runner waiting while `verify` runs. The runnable job is `verify`, and the called workflow’s `runs-on` chooses its runner. If the called workflow has multiple jobs, those jobs follow their own dependencies and runner selections.

The called workflow still runs in the caller’s context. For this example, checkout defaults to the orders repository and the event’s ref or commit; it does not switch to the repository containing the reusable workflow. This distinction becomes important when the build workflow moves into a central repository but its local action reference stays unchanged.

### Inside the Runner

The workspace is the directory where checkout places the project and steps do their work. Within `verify`, the runner processes steps in order. When it reaches the local action, it finds the metadata relative to the workspace and executes the declared steps as part of the current job. The composite does not reserve a new runner, create a second job, or transfer files to another machine.

The shell commands are not all evaluated by one long-lived Bash process. Each `run` step starts its own shell, so an ordinary `export` in the Java version step would not configure a later Maven step. Actions can make changes available to later steps through runner-managed files, such as `GITHUB_PATH` for path entries and `GITHUB_ENV` for environment variables. The shared workspace is why Maven can still see the checked-out files even though its shell is new.

Separate jobs have no shared-workspace contract. Both `verify` and `toolchain` check out independently and execute Java setup independently. They may run at the same time on different runners, so neither can depend on the other’s changes to `PATH` or its working directory. In this example, they only share the definition of setup, not an installation prepared by the other job.

### Back Across the Job Boundary

`GITHUB_OUTPUT` points to a runner-provided file for the current step’s outputs. The `printf` command writes one `name=value` record. After the step, the runner exposes it under `steps.publish-name.outputs.artifact-name`. The `verify` job maps it to a job output, and the called workflow maps that to a workflow output. The caller finally sees it as `needs.build.outputs.artifact-name`.

The two explicit mappings are from step output to job output and from job output to workflow output. The caller reads the exposed value through `needs` without declaring a third mapping. If you delete the job output mapping, a successful upload does not recreate it; the artifact can exist while the caller has no output name. If Maven fails, the ordinary success-only upload and output steps do not run, and `report` is normally skipped because the job it needs did not succeed.

### See It Yourself

After opening a pull request, inspect the **Orders CI** run in the Actions tab. Open the called `verify` job and find checkout, Java setup, Maven, and upload in that order. Then open `toolchain`: the same Java setup appears in a different job, with no upload step. The distinction is visible in the run even though both forms of reuse use the word `uses`.

To inspect a pull request’s checks and a selected run from a terminal, use the GitHub CLI. Replace the example pull request number and run ID with values from your repository.

```bash
gh pr checks 42
gh run view 123456789 --log
```

Look for the JAR in the run’s artifacts and the name in the `report` log. They are separate results of separate operations. If Java setup never appears and the call is rejected before a job starts, inspect the workflow reference and input contract before debugging runner paths.

**Key points**
- GitHub resolves a reusable workflow before scheduling its runnable jobs.
- The runner resolves a local composite from the checked-out workspace and executes it inside the current job.
- Shell processes are step-scoped; supported runner files carry environment changes forward.
- Step, job, and workflow outputs must be mapped explicitly across their boundaries.

## Operate Shared CI in Production

When five repositories copy a workflow, a bad edit usually breaks one repository. When five repositories call the same moving reference, a bad edit can break all five on their next runs. The maintenance benefit is real, but so is the larger failure radius. Release shared workflows as interfaces: keep existing input and output names stable, and test intentional changes against a representative caller.

```mermaid
flowchart TD
    A["Workflow moved to platform repository"] --> B["Verify job checks out orders"]
    B --> C["Local action path resolves in orders"]
    C -->|Action exists| D["Orders copy runs"]
    C -->|Action missing| E["Setup fails"]
    A --> F["Use explicit platform action ref"]
    F --> G["Platform action runs in orders job"]
```
1. **Workflow moved to platform repository** is the extraction from the service repository into a shared one.
2. **Verify job checks out orders** because the called workflow executes in the caller’s context.
3. **Local action path resolves in orders** because relative action paths point into that job’s workspace.
4. If the action exists there, **Orders copy runs**. The build may appear healthy while it uses the wrong version of setup. If the action is missing, **Setup fails** before Maven starts.
5. **Use explicit platform action ref** is the alternative: identify the action repository, directory, and revision directly.
6. **Platform action runs in orders job**. The action comes from the platform repository, but it still operates in the job whose workspace contains the orders service.

### Reference the File You Intend to Run

The caller below refers to the platform workflow with the tag `v1.3.0`. In these cross-repository examples, `example-org/build-platform` stands for your shared repository and `v1.3.0` stands for a tag you have published. If the shared repository is private, configure its Actions access policy to allow the caller.

```yaml
name: Orders CI
on:
  pull_request:
permissions:
  contents: read
jobs:
  build:
    uses: example-org/build-platform/.github/workflows/maven-build.yml@v1.3.0
    with:
      java-version: "25"
      artifact-name: orders-service-jar
```

It is wrong to leave the following setup step in the central workflow if platform setup is meant to be authoritative. This is a valid YAML step list, but it looks for the action in the wrong repository:

```yaml
- name: Set up Java
  uses: ./.github/actions/setup-java # Resolves in the caller checkout.
  with:
    java-version: ${{ inputs.java-version }}
```

Use an explicit remote action reference in the platform workflow instead:

```yaml
- name: Set up Java
  uses: example-org/build-platform/.github/actions/setup-java@v1.3.0 # Selects the platform action.
  with:
    java-version: ${{ inputs.java-version }}
```

The two references are resolved independently. Changing the workflow’s reference in the caller does not automatically change the action’s reference inside the called file. Check both when promoting a shared version. A tag makes examples readable, but the tag can move. Use reviewed full commit SHAs when you need execution tied to exact revisions, and keep version updates reviewable.

### Keep Inputs and Access Narrow

A workflow input used as shell source can change the command Bash parses. Passing it as an environment variable and quoting its expansion keeps the value separate from the script. These two step-list fragments belong inside the called workflow; the difference is where the expression is evaluated.

```yaml
- name: Print artifact name
  shell: bash
  run: printf '%s\n' "${{ inputs.artifact-name }}" # Wrong: substitution changes the script text.
```

```yaml
- name: Print artifact name
  shell: bash
  env:
    ARTIFACT_NAME: ${{ inputs.artifact-name }} # Pass the value as data.
  run: printf '%s\n' "$ARTIFACT_NAME"
```

An environment variable does not validate a value. If an input names a file, selects a destination, or is written to an output record, constrain it to the expected format. For the fixed artifact names in this lesson, a short single-line identifier is sufficient. Keep credentials out of ordinary inputs.

A secret is a credential managed separately from ordinary configuration. The Maven build in this lesson has no credential parameter: checkout uses the run’s `GITHUB_TOKEN`, an automatically provided credential, with `contents: read`. A called workflow cannot raise the token permissions granted by the caller. If a different workflow needs a private package credential, declare that named secret in its call contract and pass only that secret rather than inheriting every eligible secret. A composite action does not get a separate permission grant; it runs with the surrounding job’s access.

### Budget for Fan-Out and Failure

A matrix is a set of values that expands one job definition into several jobs. If a caller invokes the build workflow once for each of three Java versions, there are three `verify` jobs, not one job with three steps. Each needs runner capacity and can checkout, initialize Maven, and upload independently. Set `strategy.max-parallel` on the calling matrix job if those builds would otherwise contend for a runner pool or a shared resource.

Artifact names that work for one build can collide when several matrix jobs upload to the same run. Give each call its own name by including the matrix values that identify it, for example `orders-java-${{ matrix.java-version }}`. If you add a second dimension, such as operating system, distinguish that dimension too.

The first signs of overload may be jobs waiting for a runner or many Maven processes fetching the same dependencies at once. A composite action standardizes setup but does not share the work across jobs. Before introducing a callable workflow that fans out, count the jobs it creates per caller and decide whether each is needed on every pull request.

**Key points**
- A local action path in a cross-repository reusable workflow still resolves in the caller workspace.
- Version the workflow and its action dependencies deliberately; tags can move.
- Pass shell values as data and grant only the credentials and token permissions the build needs.
- Count runnable jobs and use distinct artifact names when a build fans out.

## What Reusable Workflows and Composite Actions Are NOT

```mermaid
flowchart TD
    A["Shared CI need"] --> B["Extract a build procedure"]
    A --> C["Share machine state"]
    A --> D["Require verification"]
    B --> E["Use workflow or action reuse"]
    C --> F["Use artifact or dependency cache"]
    D --> G["Use repository merge rules"]
```
1. **Shared CI need** can mean three different things. Identify which result you need before extracting another file.
2. To **Extract a build procedure**, **Use workflow or action reuse**. The shared definition controls what operations run, according to whether you reuse steps or jobs.
3. To **Share machine state**, **Use artifact or dependency cache** for the supported kind of transfer. Artifacts move explicit build outputs; a dependency cache restores previously saved files to avoid repeated downloads. Neither shares a live machine.
4. To **Require verification**, **Use repository merge rules**. Configure the check the repository must see before it allows a merge; the shared definition alone creates no such requirement.

### Not Another Step Type

A reusable workflow cannot sit between checkout and a shell command in the same job. The following is valid YAML but invalid GitHub Actions configuration: the local step reference is interpreted as an action path, not as a workflow call.

```yaml
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: ./.github/workflows/maven-build.yml # Wrong: this position requires an action.
```

Move the workflow call to `jobs.<job_id>.uses`, and put follow-up work in a separate job with `needs`, as `report` does. If the follow-up needs the same workspace, keep the work in the same job and extract shared steps into a composite action. Pass environment changes explicitly between steps, or put commands in one `run` step if they need to share shell-local state. A job-level workflow call cannot be extended by attaching a caller-side `steps` list to that job.

### Not a Shared Disk

A JAR created in `verify` does not appear in `report` merely because `report` declares `needs: build`. That dependency orders the jobs and exposes outputs; it does not mount the earlier job’s workspace. Use the artifact service to move the JAR to a consuming job. Use dependency caching when the objective is to avoid downloading the same build dependencies again, not to deliver the build result.

The inverse also matters: because a composite runs in the current job, it can modify files that later steps read. Treat that as part of its contract. An action called “Setup Java” should not quietly rewrite `pom.xml` or remove `target/`.

### Not an Enforcement Policy

Publishing a central Maven workflow makes it available; it does not require repositories to call it. A repository can omit the call, run it on different events, or keep using an earlier version. If verification is a condition of merging, configure the repository’s required checks and confirm the check reported by a real pull request. Recheck that configuration when renaming the jobs or changing the call structure.

Likewise, publishing a composite action does not give it a security boundary of its own. Review its source and nested dependencies as code running with the job’s access. Separating an operation into a neatly named folder does not make the operation less privileged.

**Key points**
- A reusable workflow is a job-level call, not an item in `steps`.
- `needs` supplies ordering and outputs, not files or shared machine state.
- Reuse standardizes a procedure; repository rules decide whether its result is required.

## Putting It All Together

Start with the three same-repository files. Open a pull request and verify two independent results: the build job uploads `orders-service-jar`, and the diagnostic job finishes after printing the Java and Maven versions. The report job demonstrates that the artifact name crosses the workflow boundary without moving the file.

```mermaid
flowchart TD
    A["Orders CI starts"] --> B["Verify builds and tests"]
    B -->|Passes| C["Upload orders JAR"]
    B -->|Fails| D["Stop before upload"]
    C -->|Upload succeeds| E["Publish artifact name as a step output"]
    C -->|Upload fails| D2["Stop before publishing name"]
    E --> G["Map step output to job output, then workflow output"]
    G -->|Build succeeds| F["Report reads workflow output"]
```
1. **Orders CI starts** on a pull-request event and calls the Maven build workflow.
2. **Verify builds and tests** by running `./mvnw -B verify`. If it fails, **Stop before upload**: the build has no successful artifact to advertise.
3. If verification passes, **Upload orders JAR** sends the file to the run’s artifact storage.
4. If upload fails, **Stop before publishing name**. If it succeeds, **Publish artifact name as a step output** writes to `GITHUB_OUTPUT`. The job’s output declaration maps that step output to a job output, and the called workflow’s output declaration exposes it to the caller.
5. **Report reads workflow output** after `build` succeeds. It can print the artifact name without having the artifact on disk.

Check the failure path locally before blaming the workflow. Run the same Maven command it uses, then inspect the output directory. If the build succeeds but the JAR is elsewhere, fix the artifact path to match the module that owns the deliverable.

```bash
./mvnw -B verify
find target -maxdepth 1 -type f -name '*.jar' -print
```

Once a second repository needs the same verification and artifact contract, move the reusable workflow to the shared repository. Replace local action references that were meant to travel with it, publish a reviewed revision, and migrate one caller first. Confirm that it checks out its own source, runs the intended action revision, and produces the expected artifact and check result before migrating the rest.

Keep work local when the only commonality is a trivial command or when teams need to change it at different rates. Extract a composite when several jobs need the same steps on their own runners. Extract a reusable workflow when the job layout, access, and delivered result should evolve together. That choice matters more than how many lines of YAML you remove.

**Key points**
- Prove the same-repository flow before introducing cross-repository references.
- Check both the artifact and the output that names it.
- Migrate one caller first and verify which repository supplies the source and the action.
- Share a stable contract, not just similar YAML.
