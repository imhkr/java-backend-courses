# Events and Triggers

You push a fix to the `orders` service and open a pull request. Nothing appears in the repository’s Actions tab. Your teammate asks whether the tests passed, but there’s no failed test to investigate. GitHub never created a run.

You add a rule that checks pushes to `main`. Now GitHub runs the tests after you merge, which is useful for checking the shared branch. It still doesn’t answer the question you had before merging: does this change work with the code already on `main`?

You add a rule for pull requests targeting `main`. GitHub now tests a proposed merge before you approve it and tests the actual commit on `main` afterward. Both runs use the same Maven command. The difference is what happened in the repository and which revision the run checks out.

A week later, you discover that a documentation-only change leaves a required check pending. The tests aren’t broken. A path filter prevented the workflow from starting. The fix begins with separating two decisions: when GitHub should create a run, and what that run should do.

**A trigger is a rule in a GitHub Actions workflow that tells GitHub which events can start that workflow.**

## Start With the Event You Need

An **event** is a report that something happened: a branch moved, a pull request changed, someone requested a run, or a scheduled time arrived. A **workflow** is a YAML file in `.github/workflows/` that describes work GitHub Actions can run. Its `on` key declares the events it accepts. A **filter** narrows an event by a property such as its branch or changed paths.

Start by naming the question each run should answer. For the `orders` service, there are three:

```mermaid
flowchart TD
    PR["Pull request targets main"] --> Review["Test the proposed merge"]
    Push["Push updates main"] --> Shared["Test the shared branch"]
    Manual["Maintainer requests a run"] --> ManualTest["Test the selected ref"]
```

1. `Pull request targets main` leads to `Test the proposed merge`: check the candidate change together with its destination before accepting it.
2. `Push updates main` leads to `Test the shared branch`: check the commit that actually landed on the branch other developers use.
3. `Maintainer requests a run` leads to `Test the selected ref`: let a maintainer choose a revision without making a new commit just to start a run.

A **ref** is a name Git uses to point to a revision. Branch names such as `refs/heads/main` and tag names such as `refs/tags/v1.4.0` are refs. A **commit SHA** identifies a particular commit. A branch can move after an event occurs; the commit SHA recorded for that event does not.

A `push` event describes an update to a branch or tag. It is not limited to someone typing `git push` in a terminal. Merging a pull request into `main` updates `main` and can trigger a `push` workflow there. A `pull_request` event describes an activity on the pull request, such as opening it or updating its source branch. One change can lead to more than one event.

For a pull request, the **base branch** is the destination, and the **head branch** contains the proposed changes. If `feature/order-validation` targets `main`, a `pull_request.branches` filter sees `main`. A `push.branches` filter on a push to `feature/order-validation` sees `feature/order-validation`. The same YAML key answers a different question under each event.

There is no obligation to subscribe to every event. A code check needs pull request and shared-branch coverage. A scheduled health check asks a different question: does something still work even when no one changes the code? Keep that distinction clear before adding another trigger.

**Key points**
- `on` lists the events that can create a workflow run.
- `pull_request.branches` matches the destination branch; `push.branches` matches the branch that changed.
- Choose each event for the question its run answers.

## Wire Up Java CI

A **job** is a unit of work in a workflow. A **runner** is the machine that executes a job’s **steps**, the individual commands or reusable actions inside it. GitHub decides whether to create a run before a runner can execute `mvn`.

Use a Maven-based Java 25 service with the following class at `src/main/java/com/example/orders/OrderQuantity.java`. The trigger examples assume the service already has a `pom.xml` configured for Java 25 and a test suite. The class itself only needs the JDK.

```java
package com.example.orders;

public final class OrderQuantity {
    private OrderQuantity() {
    }

    public static int requirePositive(int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("quantity must be positive");
        }
        return quantity;
    }
}
```

Suppose a regression changes `<= 0` to `< 0`. The code still compiles, but it now accepts an order for zero items. A test that expects zero to be rejected is useful only if Java CI actually runs on the proposed change.

The following is the wrong trigger for that requirement. It’s a valid event declaration, but if you put it in `.github/workflows/java-ci.yml`, it checks `main` only after the branch changes.

```yaml
on:
  push:
    branches:
      - main # A feature-branch push or pull request does not match.
```

Use this complete `.github/workflows/java-ci.yml` instead. The job does the same work whichever of the three events caused the run.

```yaml
name: Java CI

on:
  pull_request:
    branches:
      - main # Match the pull request's destination.
  push:
    branches:
      - main
  workflow_dispatch:

permissions:
  contents: read

jobs:
  verify:
    name: Verify orders
    runs-on: ubuntu-latest
    steps:
      - name: Check out the event revision
        uses: actions/checkout@v7
      - name: Set up Java 25
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '25'
      - name: Verify with Maven
        run: mvn --batch-mode verify
```

`workflow_dispatch` is the manual trigger. This workflow must be present on the repository’s default branch for GitHub to accept manual dispatches. Once it’s available there, a user with write access can pick a branch in the workflow’s **Run workflow** menu. Manual dispatch creates a new run for the selected revision; it does not repeat the original event of an old run.

For `pull_request`, omitting `types` means the workflow handles `opened`, `synchronize`, and `reopened` by default. `synchronize` is the activity you normally see when someone pushes another commit to the pull request’s head branch. You don’t need a second subscription to all feature-branch pushes just to test those new commits.

```mermaid
flowchart TD
    Feature["Push to feature branch"] --> NoPush["No Java CI push run"]
    Feature -->|If this branch is the head of an open PR| Updated["Open pull request updates"]
    Updated -->|PR targets main and GitHub can prepare the merge revision| Candidate["Java CI tests proposed merge"]
    Merge["Merge into main"] --> MainPush["Push updates main"]
    MainPush --> Shared["Java CI tests main commit"]
```

1. `Push to feature branch` leads to `No Java CI push run` because the workflow accepts branch pushes only to `main`.
2. If that feature branch already backs an open pull request, `Push to feature branch` also causes `Open pull request updates`. That is a separate event from the push itself.
3. `Open pull request updates` leads to `Java CI tests proposed merge` when the pull request targets `main` and GitHub can prepare the merge revision.
4. `Merge into main` leads to `Push updates main` because the merge changes the destination branch.
5. `Push updates main` leads to `Java CI tests main commit`. The workflow does not need a `pull_request` close activity to check the landed change.

If you want to check the same Maven command locally, run it from the directory that contains `pom.xml`, using JDK 25 and Maven 3.9 or later:

```bash
java --version
mvn --version
mvn --batch-mode verify
```

This isolates the build from the trigger. If local verification fails, inspect Maven or the tests. If it succeeds but no GitHub run exists, inspect the event, the workflow file, and its filters before changing the build command.

**Key points**
- Subscribe to pull request activity for pre-merge feedback and `push` to `main` for post-merge verification.
- The default pull request activities cover new commits to an open pull request.
- A local Maven build can verify the build command, but it cannot verify GitHub’s trigger matching.

## Under the Hood

When you push another commit to `feature/order-validation`, the line `pull_request:` is not executed on a runner. It is part of the workflow definition GitHub evaluates. The runner gets work only after GitHub has accepted an event for that workflow and queued a job.

For a normal open, mergeable pull request targeting `main`, the sequence looks like this:

```mermaid
sequenceDiagram
    participant Dev as Developer
    participant GH as GitHub
    participant Run as Runner
    participant Git as Git
    participant Mvn as Maven
    Dev->>GH: Push another head commit
    GH->>GH: Match pull request rules
    GH->>GH: Create run, queue job when eligible
    GH-->>Run: Assign verify job
    Run->>Git: Fetch and check out revision
    Run->>Run: Set up Java 25
    Run->>Mvn: Run batch mode verify
    Mvn-->>Run: Return exit status
    Run-->>GH: Report job result
```

1. `Developer` sends `Push another head commit` to `GitHub`. The branch update also changes the open pull request, producing a `pull_request` event with the `synchronize` activity.
2. `GitHub` performs `Match pull request rules`. It checks the workflow’s event declaration, accepts `synchronize` as a default activity, and compares the pull request’s base branch with `main`.
3. `GitHub` performs `Create run; queue job when eligible`. The run records the triggering event and its revision. Once any required approval is granted and the job is eligible to execute, GitHub queues `verify` for a runner.
4. `GitHub` sends `Assign verify job` to a `Runner` when a matching machine is available. Up to this point, nothing from the repository has run on that machine.
5. `Runner` asks `Git` to `Fetch and check out revision` through `actions/checkout`. With no explicit checkout ref, the action uses the triggering event’s revision rather than assuming the head of `main`.
6. `Runner` performs `Set up Java 25` through `actions/setup-java`, making the selected JDK available to the following step.
7. `Runner` asks `Maven` to `Run batch mode verify`. This starts the build on the runner and checks the files that were actually checked out.
8. `Maven` sends `Return exit status` to `Runner`. The runner observes whether the command succeeded and uses that result to determine the step outcome.
9. `Runner` sends `Report job result` to `GitHub`. The result appears on the run and can satisfy a repository rule that requires the check to pass.

### What GitHub Has Before a Runner Starts

An **event payload** is a structured record of what happened. It carries information specific to that event, such as the affected ref for a push or the base and head of a pull request. In workflow expressions, a **context** is a named collection of values GitHub makes available. The `github` context includes values such as `github.event_name`, `github.ref`, and `github.sha`.

For an ordinary `pull_request` run, the ref is normally `refs/pull/<number>/merge` and the SHA identifies the test merge commit. For example, `refs/pull/42/merge` is GitHub’s candidate merge ref for pull request 42. The pull request’s head SHA is separately available as `github.event.pull_request.head.sha`. If you explicitly check out the head SHA instead, you test the contributor’s branch by itself. You lose the check that the branch works with the base revision used for the candidate merge.

For a `push` to `main`, GitHub records `refs/heads/main` and the commit the push put there. Suppose two merges land while the first job waits in the queue. The first run is still associated with the revision from the first push. A queue delay does not mean its job should silently test the second commit. Checking out a moving branch explicitly can defeat that property.

The workflow file itself is also revision-sensitive. GitHub does not take every event and blindly apply whatever YAML is on `main` at the moment a runner starts. Which workflow version is eligible depends on the event. That is why a file added only on a feature branch cannot, by itself, make a new `workflow_dispatch` workflow available. It is also why an event that runs in pull request context must be treated differently from one that runs in the base repository’s context.

### What Only Happens on the Runner

The runner agent executes the assigned job. Git runs during checkout. The shell runs the `run` step, and Maven starts in a Java process on that machine. Those are distinct from GitHub’s event filtering. There is no application thread waiting for a matching event, and your `orders` service does not have to be running for GitHub to start Java CI.

A **job condition** is an `if` expression that determines whether a job should execute within a run. If an event filter rejects an event, there is no run for that workflow. If the event matches but a job condition evaluates to false, the run exists and GitHub reports that job as skipped. A queued job is different again: GitHub selected it to run, but it hasn’t started. Treat these as three different observations when debugging.

### See It Yourself

Temporarily add the following step immediately after checkout in `java-ci.yml`. The `GITHUB_` variables are supplied by GitHub to the step. `git rev-parse HEAD` reads the commit actually checked out in the working directory.

```yaml
- name: Inspect the event revision
  env:
    PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}
  run: |
    printf 'event=%s\n' "$GITHUB_EVENT_NAME"
    printf 'ref=%s\n' "$GITHUB_REF"
    printf 'event_sha=%s\n' "$GITHUB_SHA"
    printf 'pr_head_sha=%s\n' "$PR_HEAD_SHA"
    printf 'checkout_sha='
    git rev-parse HEAD
```

Open a mergeable pull request targeting `main`, then push another commit to its head branch. Open the `Inspect the event revision` log in both runs. Compare `checkout_sha` with `event_sha`, then compare them with `pr_head_sha`. After merging, inspect the push run and compare the ref and checked-out SHA again. There is no pull request head SHA in that push event.

If you see no run, this diagnostic step can’t help: it only executes inside a run that already exists. Start with the event and its filters. Avoid dumping the entire `github` context or event payload into logs when a few specific fields answer the question.

**Key points**
- GitHub matches the event and creates the run before the runner starts the job.
- A pull request’s candidate merge SHA and head SHA answer different testing questions.
- Check the event SHA against `git rev-parse HEAD` to confirm what the build tested.

## Keep Filters From Breaking CI

A **required check** is a check that repository rules insist must pass before a pull request can merge. If `Verify orders` is required, the team expects it to report a result on every pull request subject to the rule. A trigger filter that prevents the workflow from starting can leave the required check pending, even if the skipped changes look harmless.

Here’s the tempting shortcut. It starts Java CI only if GitHub’s changed-file list matches at least one of the listed paths.

```yaml
on:
  pull_request:
    branches:
      - main
    paths:
      - 'src/**'
      - 'pom.xml' # If the PR diff contains only docs paths and GitHub can generate it, the filter skips the workflow.
```

A **glob** is a pattern for matching names. Here `src/**` matches paths under `src`, including nested paths. When both branch and path filters are present for an event, both must match. A pull request into `main` that changes only `README.md` passes the branch filter and fails the path filter. No job starts to report that it intentionally skipped Maven.

```mermaid
flowchart TD
    PR["Pull request into main"] --> Path{"Required workflow has path filter"}
    Path -->|Yes| Match{"Changed path matches"}
    Match -->|Yes| Runs["Verify orders can report"]
    Match -->|No| Pending["Required check stays pending"]
    Path -->|No| Runs
```

1. `Pull request into main` passes the base-branch filter and reaches the question `Required workflow has path filter`.
2. The `Yes` branch leads to `Changed path matches`. GitHub evaluates the filter against its changed-file list before creating the run.
3. The `Yes` branch from `Changed path matches` leads to `Verify orders can report` because a matching event can start the job.
4. The `No` branch from `Changed path matches` leads to `Required check stays pending`. There is no run to supply the result the merge rule expects.
5. The `No` branch from `Required workflow has path filter` leads directly to `Verify orders can report`. A docs-only pull request can start the same workflow as a Java change.

For this service, keep the required workflow unfiltered by path. Replace the preceding event declaration with the following if you are looking only at its pull request subscription; keep the `push` and `workflow_dispatch` entries from `java-ci.yml` in the complete file.

```yaml
on:
  pull_request:
    branches:
      - main # Keep the required check eligible for docs-only changes.
```

That choice spends a build on some changes that cannot affect the Java classes. For a small service, it is often cheaper than supporting a conditional check with enough tests to prove the condition safe. If the build becomes expensive, keep a required workflow without a path filter and move optional work into separate jobs. A cheap required job must still account for the result of any verification that policy says is necessary. A job that always reports success is not a substitute for that policy.

Path filters also have limits that matter when a large change lands. GitHub uses a three-dot comparison for pull requests and a two-dot comparison for pushes to existing branches. It evaluates path filters against at most 300 changed files. A relevant path outside the evaluated set can therefore be missed. If a push contains more than 1,000 commits, or GitHub times out generating the diff, the workflow runs without applying the path filter. Narrow filters can both omit work you expected and admit work you thought you had excluded.

Run volume is another production concern. Subscribing to pushes on every branch alongside pull request updates can create two runs for one head commit. Under load those runs compete for runner capacity, and feedback arrives later for everyone. Start by removing subscriptions that answer no distinct question. If successive runs for the *same pull request* still pile up, you can add this top-level setting to `java-ci.yml`:

```yaml
concurrency:
  group: java-ci-${{ github.event_name }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

A **concurrency group** is a name used to limit overlapping runs. This group separates event types and refs. Another update to the same pull request can cancel in-progress Java CI for the older candidate. A push to `main` does not cancel a pull request run through this group. Don’t read `cancel-in-progress: false` as a guarantee that every queued run will execute: with this configuration, a newer arrival can replace an older pending run in the same group. Use this setting only if verifying the newest candidate is more important than completing every intermediate run.

One more filter matters when your repository uses a **merge queue**, which tests a candidate with the latest base and, potentially, other queued changes before merging. That candidate emits `merge_group`, not a new `pull_request` event. If the queue requires your check, add `merge_group` to `on` alongside the existing entries:

```yaml
on:
  merge_group:
    types:
      - checks_requested # Run the check for the queue's candidate.
```

Without that subscription, the pull request can pass its checks and still enter a queue that never receives the required result for its own candidate.

**Key points**
- Avoid path-filtering the only workflow that reports a required check.
- Broad push subscriptions can duplicate work already covered by pull request activity.
- Concurrency limits can discard intermediate runs; use them only where that trade-off is acceptable.
- Required checks for a merge queue need the `merge_group` trigger.

## What Triggers Are NOT

```mermaid
flowchart TD
    Event["Trigger matches"] -->|If run creation is not suppressed| Run["Workflow run exists"]
    Run --> Policy["Access policy still applies"]
    Run --> Job["Job conditions still apply"]
    Clock["Scheduled time arrives"] --> Eligible["Run becomes eligible; execution is not guaranteed"]
```

1. `Trigger matches` makes the workflow eligible. `Workflow run exists` follows only if nothing else suppresses run creation; for example, a supported commit-message skip directive can suppress a `push` or `pull_request` run.
2. `Workflow run exists` leads to `Access policy still applies`. The event does not override the run’s token permissions, secret availability, or approval rules.
3. `Workflow run exists` also leads to `Job conditions still apply`. A job can be skipped inside a run that otherwise started normally.
4. `Scheduled time arrives` leads to `Run becomes eligible; execution is not guaranteed`. A schedule does not reserve a runner; the execution can be delayed or missed.

### Not a Permission Grant

A **fork** is a separate copy of a repository. A pull request from a fork can contain code you have not reviewed. A build executes more than application classes: a contributor can also change Maven configuration, tests, and scripts. Choosing an event that runs in a more privileged context does not make contributor-controlled code trustworthy.

For Java CI, keep `pull_request` and the explicit `contents: read` declaration from `java-ci.yml`. For ordinary fork pull request runs, GitHub restricts the token and does not pass repository secrets to the runner. GitHub can also require approval before executing workflows from outside contributors. An approval request and a missing event match are different problems.

`pull_request_target` runs in the context of the base repository and is intended for tasks such as applying labels without executing contributor code. Do not switch Java CI to `pull_request_target` to obtain secrets, and do not pair it with checking out the contributor’s revision and running Maven. That would bring unreviewed build code into a context that can have greater access.

### Not a Job Condition

Suppose the `verify` job should cover both pull requests and `main`, but a diagnostic step should run only after a push. Keep both events in `on` and put the narrower condition on the step. This fragment belongs under `jobs.verify.steps`:

```yaml
- name: Record the shared-branch commit
  if: ${{ github.event_name == 'push' }} # Keep verify active for pull requests.
  run: git rev-parse HEAD
```

Putting the condition on the entire job would skip all its work for pull requests. Removing `pull_request` from `on` would go further and prevent those runs from existing. Place each decision at the narrowest level that matches what you intend to skip.

### Not an Exact Timer

A **cron expression** describes recurring times. In a separate maintenance workflow, this event declaration requests a run daily at 03:17 UTC:

```yaml
on:
  schedule:
    - cron: '17 3 * * *' # Daily at 03:17 UTC, not a start-time guarantee.
```

Scheduled workflows use the latest commit on the default branch, and the workflow file must exist there. The scheduled time is not a promise that Maven starts at 03:17. GitHub can delay scheduled runs when load is high and can drop queued scheduled jobs during sufficiently high load. Use a schedule for work that can tolerate delay or an occasional missed run, not for a deadline that the business depends on.

**Key points**
- Triggers and permissions answer different questions; matching an event does not make its code trusted.
- Use `on` to select events and `if` to select work inside a run.
- A schedule specifies eligibility, not a guaranteed start time.

## Putting It All Together

Imagine `orders` has one protected branch, `main`, and one required check, `Verify orders`. Keep the complete workflow from `Wire Up Java CI` on the default branch. Then walk through a change as a developer and as a maintainer. You want evidence that each run answers its intended question, not just a green badge somewhere in the repository.

```mermaid
flowchart TD
    Open["Open PR into main"] --> PRRun["Verify proposed merge"]
    PRRun --> Review["Review and merge"]
    Review --> MainRun["Verify landed commit"]
    Manual["Dispatch a selected ref"] --> RefRun["Verify selected commit"]
```

1. `Open PR into main` leads to `Verify proposed merge`. Start with a small change and confirm that the run is labeled as a pull request run.
2. `Verify proposed merge` leads to `Review and merge` after the required check passes and applicable review rules are satisfied. The check informs that decision; it does not merge the branch by itself.
3. `Review and merge` leads to `Verify landed commit`. The update to `main` emits the push event, and the run verifies the actual branch revision.
4. `Dispatch a selected ref` leads to `Verify selected commit`. This is an independent test of the manual entry point, not a replacement for the pre-merge check.

Use a docs-only pull request for the first pass. That confirms the required check reports even when no Java source changes. Push another small commit and look for a new pull request run without a separate feature-branch push run. After you merge, look for the run on `main`. Finally, use **Run workflow** on **Java CI** and select `main`; its event should be `workflow_dispatch`, not `push`.

When behavior doesn’t match that walkthrough, start with three questions. Is there a run at all? If not, inspect the event name, activity, branch filter, and workflow availability. Is the run present but waiting or skipped? Inspect approvals, runner availability, and conditions. Did the job actually start? Compare the checked-out commit with the event SHA, then inspect the Maven result.

The useful design is small: one command to verify the application, three deliberate ways to start it, and no filter that silently prevents a required result. Add another event only when it answers a question the existing runs do not.

**Key points**
- Prove pull request, push, and manual behavior separately.
- Use a docs-only pull request to verify that required checks still report.
- Diagnose a missing run before diagnosing the Java build.
