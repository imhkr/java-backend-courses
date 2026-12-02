# Runners

Nina opens a pull request for a Java orders service. The same command she ran locally, `./mvnw --batch-mode verify`, is supposed to check it on GitHub. Instead of a Maven log, she sees a job waiting to run. No compiler error, no failed test, not even a checkout. Is the build broken, or has it not started?

Her workflow asks for a self-hosted Linux machine with the custom label `orders-java25`. The team retired the only machine with that label on Friday. GitHub has accepted the job, but there is nowhere eligible to send it. Editing the Maven configuration would not get Nina any closer to a build.

Nina changes the pull request job to use a GitHub-hosted Ubuntu machine. The job starts and now fails at the first Maven command: the new machine does not have the project's required Java version selected. She adds an explicit Java 25 setup step instead of relying on what happened to be installed on the team's old machine.

The next run checks out the code, selects Java 25, and verifies the project. Nina now knows which problem to investigate first: if there is no machine, inspect routing and availability; if the steps have started, inspect what the machine was told to do and what it actually provides.

**A runner is the agent that accepts a GitHub Actions job and executes its steps on a machine.**

## From a Job to a Machine

A workflow is a YAML file that describes automation. A job is the unit of work GitHub assigns to one runner. A step is an instruction within that job: it can run a shell command or invoke an action, a packaged unit of automation such as checking out a repository. Steps in a job normally run in order. Two jobs in the same workflow do not automatically share a machine or its files.

The `runs-on` field answers a narrow question: what kind of runner may execute this job? For a standard GitHub-hosted Linux job, a value such as `ubuntu-24.04` selects an operating system image, the starting disk contents for a machine GitHub provisions. It does not select a Maven version, enforce Java 25, or copy your repository. Those are separate decisions.

A self-hosted runner is software you register with GitHub and operate on infrastructure you control. For example, you might run it on a company Linux virtual machine, an isolated computer supplied by your infrastructure platform. A label is a routing tag such as `orders-java25`. With a list of labels, the runner must match **every** label, not just one. Registration and access still matter: a matching machine that the repository is not allowed to use is not eligible.

```mermaid
flowchart TD
    J["Orders job"] --> R["runs-on"]
    R -->|Hosted image| H["GitHub-hosted Ubuntu"]
    R -->|All requested labels| S["Self-hosted Linux"]
    H --> C["Assigned runner"]
    S --> C
    C --> E["Job steps"]
```

1. **Orders job** provides the work GitHub needs to schedule as a unit.
2. **runs-on** states what can execute that unit before any of its steps run.
3. The **Hosted image** path requests **GitHub-hosted Ubuntu**. GitHub supplies the machine and starts the runner for the job.
4. The **All requested labels** path looks for an eligible **Self-hosted Linux** runner that matches the entire label list. Your team supplies and maintains that machine.
5. Either path reaches **Assigned runner** when capacity is available and the job has a runner. If capacity is unavailable, the job waits instead of skipping the requirement.
6. **Assigned runner** executes **Job steps** on that machine. The job can now produce checkout, setup, and build logs.

A GitHub-hosted Ubuntu runner is a practical default for this service: its source and dependencies can be reached without company-network access, and its build does not need specialist hardware. The team avoids owning image updates, machine cleanup, and runner availability. In exchange, the build has to declare its prerequisites and cannot count on a local disk surviving for the next job.

Self-hosting makes sense when the job needs something you cannot reasonably provide on a hosted machine, such as access to an internal package repository that is not reachable from it. That access is also a security decision. If job code can reach the package repository from the runner, code you did not intend to trust may be able to reach it too. Do not move pull request jobs onto a privileged machine just to avoid a setup step.

**Key points**
- A job gets one runner; its steps do not get separate machines.
- `runs-on` selects eligible runners, not a Java toolchain or a working tree.
- GitHub owns the hosted machine lifecycle; your team owns the self-hosted one.

## Run the Orders Build

Put this workflow in `.github/workflows/orders-ci.yml`. It assumes the repository contains a Maven Wrapper checked in at its root, including the wrapper configuration and an executable `mvnw` script. The wrapper is the project-owned entry point that selects the Maven distribution, so the job does not need to rely on a Maven version preinstalled on the image.

```yaml
name: Orders CI

on:
  pull_request:

jobs:
  verify:
    runs-on: ubuntu-24.04
    steps:
      - name: Check out the repository
        uses: actions/checkout@v7

      - name: Select Java 25
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'

      - name: Show the toolchain
        run: |
          java -version
          ./mvnw --version

      - name: Verify the project
        run: ./mvnw --batch-mode verify
```

`pull_request` gives this workflow a reason to run when a pull request changes. The `verify` job requests an Ubuntu 24.04 image rather than asking GitHub to pick the image behind a moving `ubuntu-latest` label. The chosen image still receives updates. Naming its operating system release does not freeze its packages or tools.

Checkout puts the selected revision into the workspace, the directory where the job works with the repository. Java setup selects Temurin, a JDK distribution, and makes Java 25 available to later steps. The JDK is the kit that provides the Java runtime and compiler. `./mvnw --version` shows which Java home Maven actually picked, which is more useful than inferring it from the image's name.

```mermaid
flowchart TD
    U["Ubuntu runner"] --> C["Check out the repository"]
    C --> J["Select Java 25"]
    J --> T["Show the toolchain"]
    T --> V["Verify the project"]
```

1. **Ubuntu runner** is the machine and agent assigned to `verify`. It supplies the operating system and a place to run each step.
2. **Check out the repository** puts the job's source files on disk so that `mvnw` and the project configuration are available.
3. **Select Java 25** makes the requested JDK the one used by later steps. This separates the project's Java requirement from the image's defaults.
4. **Show the toolchain** prints the Java version and Maven's view of its environment. It gives you a useful checkpoint before the build.
5. **Verify the project** runs Maven through the `verify` phase. On a typical Java project, Maven compiles and runs the tests configured for the build; any extra checks depend on the project's `pom.xml`.

Here is the brittle version. Making the JDK implicit means the command may succeed on one image and fail on another. A job that has not checked out the repository also has no reason to find the project's wrapper at all.

```yaml
jobs:
  verify:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - run: ./mvnw --batch-mode verify # Uses whichever JDK is already selected.
```

Here is the matching fragment with the JDK requirement made explicit. It does not promise that every build uses the same Java patch release: requesting `'25'` selects the Java 25 line. If patch-level consistency matters, choose an exact supported version and plan how to update it.

```yaml
jobs:
  verify:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25' # Select the project's JDK before starting Maven.
      - run: ./mvnw --batch-mode verify
```

Once the wrapper exists locally, run the same commands from the repository root with Java 25 selected:

```bash
java -version
./mvnw --version
./mvnw --batch-mode verify
```

If Linux reports that `./mvnw` cannot be executed because permission is denied, check whether Git records the executable bit. If it does not, fix the tracked file mode rather than masking it in each workflow. For a newly added or already tracked wrapper, `git add --chmod=+x mvnw` stages it with the executable bit; include that change in the pull request.

**Key points**
- Use checkout before calling tools stored in the repository.
- Set up Java explicitly; use the Maven Wrapper to select Maven.
- An operating system label fixes the image family, not every installed version.

## Under the Hood

Follow `runs-on: ubuntu-24.04` from the workflow file to a Maven process. Two parts matter: the GitHub Actions service decides where the job goes, and the runner software executes the job after assignment. The service's internal scheduling implementation is not something a workflow author can inspect. The runner's execution path is visible in its code and in the job's diagnostic logs.

```mermaid
sequenceDiagram
    participant S as GitHub
    participant L as Listener
    participant W as Worker
    participant A as Step
    participant P as Process
    L->>S: Listen for work
    S-->>L: Deliver verify job payload or reference
    opt Assignment contains a job reference
        L->>S: Request job payload
        S-->>L: Return steps and execution settings
    end
    L->>W: Start worker and pass job payload
    W->>A: Prepare checkout and setup
    W->>A: Run steps in order
    A->>P: Start shell for Maven
    P-->>A: Return exit status
    A-->>W: Report step outcome
    W-->>S: Send logs and job result
```

1. **Listener** listens to **GitHub** for work. On the machine, the runner's `Runner.Listener` process maintains communication with the service; the service does not run your Maven command itself.
2. **GitHub** assigns the `verify` job to **Listener** once a runner is available. The listener receives the job payload directly or fetches it using a reference in the assignment notification. The payload contains the steps and execution settings. The diagram starts at the online runner; for this hosted job, GitHub provisions the machine before it can receive the assignment.
3. **Listener** starts **Worker**, the `Runner.Worker` process, for that job. In the runner implementation, `JobDispatcher` manages dispatch to the worker. The listener is the agent's long-lived entry point; the worker is scoped to the assigned job.
4. **Worker** prepares **Step** execution. `JobRunner` initializes the job, and `ActionManager` prepares referenced actions such as checkout and Java setup. Preparing an action makes its implementation available; it does not yet check out the orders repository.
5. **Worker** runs **Step** instructions in order. `StepsRunner` drives execution, and an `ActionRunner` executes a step. Checkout writes the working tree when its instruction runs. Java setup then makes the JDK available to later steps. Normal steps are skipped after an earlier failure unless their conditions say otherwise.
6. For the `run` instruction, **Step** uses a shell process, shown as **Process**. `ScriptHandler` writes the script content to a temporary file and invokes the shell. The shell runs the wrapper, which starts Maven using the selected Java environment.
7. **Process** returns an exit status to **Step** through the runner's process handling. Zero means the command completed successfully; a nonzero exit from this build step makes it fail under the settings shown.
8. **Step** reports its outcome to **Worker**. The worker can decide whether to run the next instruction using that result and the next step's condition.
9. **Worker** sends logs and the job result to **GitHub**. Logs can arrive while work is running; the final arrow shows completion, not a claim that all logs wait until the end.

The boundary before assignment explains why Nina's original job produced no Maven logs. GitHub evaluates job prerequisites and makes the job eligible for scheduling. It then needs a runner the repository can use that matches `runs-on`. For a registered self-hosted runner, being online does not guarantee immediate assignment: it may already be busy. No worker has started that job while it is waiting for a machine, so there is no shell to inspect.

What the runner starts with also differs from what it builds for the job. The image supplies the operating system and preinstalled software. The job assignment supplies the step definitions and execution settings. The worker builds execution state for the job, including an ordered set of steps and a workspace path, then launches actions and shell processes as required. Nothing at scheduling time has selected the Java process that will run Maven.

The filesystem and the process environment have different lifetimes. One step can write a file and the next step in the same job can read it from the workspace. A shell variable exported inside one `run` step belongs to that shell and its descendants, not to the next step's shell. Use `GITHUB_ENV`, a path the runner provides for setting environment variables for later steps, when you need to pass a value forward in the job.

```yaml
steps:
  - name: Set build mode
    run: export ORDERS_BUILD_MODE=ci # Only this shell and its children see it.
  - name: Read build mode
    run: printf '%s\n' "${ORDERS_BUILD_MODE:-unset}"
```

Unless the job already supplied the variable, this prints `unset`. The correct version appends a `NAME=value` line to the environment file. The runner processes that file at the step boundary and adds the value to the environment of later steps.

```yaml
steps:
  - name: Set build mode
    run: printf '%s\n' 'ORDERS_BUILD_MODE=ci' >> "$GITHUB_ENV" # For later steps.
  - name: Read build mode
    run: printf '%s\n' "$ORDERS_BUILD_MODE"
```

This prints `ci`. The write to `GITHUB_ENV` does not change the current shell's environment, and it does not define a variable for another job. That distinction matters even on self-hosted infrastructure: one physical machine may execute multiple jobs over time, but it does not turn their environments into one shell session.

### See It Yourself

Open a run of **Orders CI**, select `verify`, and expand **Set up job**. On the hosted job, look for the runner and image information. Compare it with **Show the toolchain**: the first tells you where the job runs, and the second tells you what the setup steps selected for the build. If the job is still waiting for a runner, there is no **Set up job** output from that runner yet.

For a closer look, set the repository Actions variable `ACTIONS_RUNNER_DEBUG` to `true` and rerun the workflow. Download the run's log archive and look for the runner and worker diagnostic logs. Use the runner log to inspect assignment and the worker log to follow job execution. Remove the variable when you are done so routine builds do not produce extra diagnostics.

**Key points**
- GitHub schedules the job; `Runner.Listener` receives it and `Runner.Worker` executes it.
- The worker runs steps in order. Each `run` step gets its own shell, which executes all commands in that step's script.
- Files can persist between steps; shell exports do not. Use `GITHUB_ENV` for later steps in the same job.

## When Jobs Wait or Machines Disagree

A queue is a set of jobs that are ready for a runner but have not started on one. Jobs can also wait before they reach that queue, for example because another job they depend on has not finished. First check whether the waiting job is ready to run. Then distinguish a routing problem, where no eligible runner exists, from a capacity problem, where eligible runners exist but are busy.

```mermaid
flowchart TD
    J["Waiting self-hosted job"] --> D{"Ready for assignment?"}
    D -->|No| P["Check prerequisites and concurrency"]
    D -->|Yes| R{"Any accessible runner matches runs-on?"}
    R -->|No| L["Inspect routing"]
    R -->|Yes| C{"Are matching runners online and idle?"}
    C -->|None online| O["Check runner connectivity"]
    C -->|Online matches all busy| Q["Wait or add capacity"]
    C -->|An online match appears idle| T["Check assignment health"]
```

1. First confirm that the job is **Ready for assignment**. If it is not, check prerequisites and concurrency before investigating runners.
2. For a ready self-hosted job, check whether any registered runner matches `runs-on` and is accessible to the repository. A registered runner can match even when it is offline.
3. If none match, **Inspect routing**. Check labels and repository access, restore the intended runner, or use a hosted runner if the workload does not need self-hosting.
4. If matches exist but the answer is **None online**, check whether their runner processes are running and connected to GitHub.
5. If **Online matches all busy**, wait or add capacity. Also check whether unusually long builds are tying up the fleet.
6. If **An online match appears idle** but the job does not start, inspect its diagnostic log for assignment activity. For a ready GitHub-hosted job, check service status and applicable job concurrency limits rather than a self-hosted runner inventory.

For a self-hosted fleet, a runner group is an access boundary that lets administrators control which repositories may use a set of runners. Check the relevant runner settings when a machine appears online but the job never gets it. A custom label is not an access boundary. Calling a label `orders-java25` does not install Java or keep untrusted code away from the machine.

The following is the wrong fix for a missing `orders-java25` runner. An organization with several accessible Linux runners may dispatch this build to a machine intended for a different workload.

```yaml
jobs:
  verify:
    runs-on: [self-hosted, linux] # Any accessible runner with both labels can match.
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - run: ./mvnw --batch-mode verify
```

If this were a trusted internal build that really required the dedicated fleet, keep the extra label and make sure machines with that label actually exist. In this example, `x64` is also a requirement. The custom label is an operational promise that the fleet is meant for this workload, not proof that any particular tools are installed.

```yaml
jobs:
  verify:
    runs-on: [self-hosted, linux, x64, orders-java25] # All four labels must match.
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - run: ./mvnw --batch-mode verify
```

Capacity matters even when routing is correct. If the team has one runner agent for `orders-java25` and it is executing a long build, the next eligible job waits. Track queue time separately from execution time: if checkout-to-completion stays steady but the wait grows, speeding up a single unit test is unlikely to address the main constraint. If execution itself grows slower, look at resource contention, dependency downloads, and changes to the build.

The first job on a fresh hosted machine may need to download the Maven distribution and project dependencies. A long-lived self-hosted machine might already have them on disk, but it can also retain files or processes from earlier work. A build that only passes on that machine may be using state your workflow never declared. For trusted work that needs self-hosting, make cleanup part of your operating model or use ephemeral machines, which are discarded after use. Keep untrusted pull request code off persistent runners with privileged network or machine access.

**Key points**
- No eligible runner is a routing problem; busy eligible runners are a capacity problem.
- Measure queue time separately from how long the job runs.
- Self-hosting buys control and network access, but you own isolation, cleanup, and capacity.

## What a Runner Is NOT

```mermaid
flowchart TD
    W["Workflow run"] --> A["Verify job"]
    W --> B["Review result job"]
    A --> X["Verify runner assignment"]
    B --> Y["Review runner assignment"]
    X -->|Maven step writes| F["Report in verify workspace"]
    F -->|Upload step| T["Stored artifact"]
    Y --> D["Download step in review job"]
    T -->|Artifact to download| D
    D -->|Writes| Z["Report in review workspace"]
```

1. **Workflow run** contains **Verify job** and **Review result job**. It is the record of the whole automation execution, not a single machine.
2. **Verify job** gets **Verify runner assignment**. Its verification steps share that job's workspace.
3. **Review result job** gets its own runner assignment. Use `needs: verify` on the review job to wait for verification and its upload step.
4. The Maven step writes the report to the verify job's workspace, not to a workflow-wide filesystem.
5. An explicit upload step stores the report as an artifact outside the verification runner.
6. Once the review job is running, its download step retrieves the stored artifact and writes a copy to the review workspace. The job dependency does not transfer the report.

### Not the Whole Workflow

A runner assignment belongs to a job. If verification and report review are separate jobs, they can get different machines, different operating systems, or different toolchains. Even if a self-hosted machine happens to take both jobs, your workflow should not depend on that coincidence.

### Not a Toolchain Lock

A runner image is a starting environment. `ubuntu-24.04` does not pin a Java patch release, and it says nothing about the Maven distribution in your wrapper configuration. If Maven suddenly reports a different Java home, inspect the setup and toolchain output before assuming the application changed.

### Not a Shared Disk or an Access Policy

A job dependency controls when a job may start; it does not copy files. If two steps need the same file without a transfer, keep them in the same job. If two jobs need it, pass it explicitly. Likewise, a label says where a job may be routed, not who should be trusted to run code there. Control repository access to the runner separately.

**Key points**
- Think in runner assignments per job, not machines per workflow.
- Declare tool versions separately from the operating system image.
- Transfer files explicitly between jobs and enforce access separately from labels.

## Putting It All Together

For Nina's orders service, verification stays on `ubuntu-24.04`. The pull request build reaches its dependencies without a private runner, so there is no operational benefit to tying it to `orders-java25`. Checkout supplies the code, Java setup selects Java 25, and the wrapper selects Maven. That leaves a short chain of responsibility when something goes wrong.

```mermaid
flowchart TD
    R["Orders verification"] --> Q{"Any evidence the runner started the job?"}
    Q -->|No| A["Check readiness, then assignment"]
    Q -->|Yes| C{"Did Verify the project start?"}
    C -->|No| P["Inspect job setup, earlier steps, and job status"]
    C -->|Yes| M["Inspect the verification step log"]
```

1. Begin with **Orders verification**, the job Nina wants to understand.
2. Look for runner-side evidence such as **Set up job** output. Runner initialization can fail before checkout or any other workflow step runs.
3. If there is no runner-side evidence, check the job's status and prerequisites first. If it is ready, investigate assignment, including the requested image or labels, access, and capacity.
4. If the runner started the job, check whether **Verify the project** started.
5. If verification did not start, inspect **Set up job**, checkout, Java setup, and **Show the toolchain** for the first failure. Check the job status if the step was skipped or the job was canceled.
6. If verification started, inspect its log for the first wrapper or Maven error. Compare the Java home and Maven version with a working local build when those details are available.

Keep the explicit toolchain step while the team is learning its build environment. It costs a little log space and makes a useful distinction: `java -version` tells you what the shell finds, while `./mvnw --version` tells you what Maven is actually using. If those disagree, investigate the environment on the runner before debugging compiler settings.

Move an individual job to self-hosting only when you can name the requirement, the trusted code allowed on that machine, and the team responsible when it goes offline. You can keep pull request verification on GitHub-hosted Ubuntu even if another job has a legitimate reason to run inside your network. Choose the runner for the job, not once for the entire workflow.

**Key points**
- Start with a GitHub-hosted runner for an ordinary Java build that can reach its dependencies.
- Declare checkout and Java setup, then run the same wrapper command you use locally.
- Debug in order: assignment, prerequisites, then Maven and the application.
