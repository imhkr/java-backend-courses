# Supply Chain Security and Pinning Actions

On Monday, you merge a one-line change to the health endpoint in `orders-api`. GitHub Actions checks out the repository, installs Java 25, and runs `./mvnw verify`. The job passes. On Tuesday, you rerun that job for the same application commit. This time, one step runs different code, even though no one changed the workflow.

The difference is in `uses: actions/setup-java@v6`. An *action* is a reusable program that a workflow runs as a step. The action's publisher can move `v6` to a newer revision. The application commit fixes the workflow text, but that text still asks GitHub to look up whatever `v6` points to when it prepares the job.

That is a software supply chain problem: code from outside your repository helps turn your source into something you ship. An action running in the build job can modify the checkout or its build outputs. It can do that even if the job has no deployment credentials and its GitHub token cannot write to the repository.

After the fix, the workflow names a reviewed action commit. A later release can still reach `orders-api`, but now it arrives as a pull request that shows exactly which revision changes. You can inspect it, test it, and decide when it takes effect.

**Pinning an action means replacing a movable reference such as a tag with the full Git commit SHA, the identifier of the exact action revision you intend to run.**

## Draw the Trust Boundary

A *trust boundary* marks where code or data from a different owner enters your system. In a GitHub Actions build, the boundary is not just the line between GitHub and an external vendor. It is also the line between your repository and any action repository, even one maintained by GitHub. Your team controls when to change `orders-api`; the action publisher controls what goes into the next action release.

```mermaid
flowchart LR
    A["Orders workflow"] --> B["Action revision"]
    B --> C["Build runner"]
    C --> D["Orders JAR"]
    C --> E["Job credentials"]
```
1. The **Orders workflow** names an **Action revision** in `uses:`. That line decides which external program participates in the build.
2. The **Action revision** runs on the **Build runner**, the machine that executes the job. The runner does not treat an action step as read-only just because it came from a different repository.
3. The **Build runner** produces the **Orders JAR**, the packaged Java application. An action with access to the workspace can change source, build inputs, or outputs before the JAR leaves the runner.
4. The **Build runner** also handles **Job credentials**. Which credentials a program can use depends on how the job exposes them, but a step boundary is not an isolation boundary for files or processes.

A Git *tag* is a name for a revision. A major-version tag such as `v6` is commonly maintained as a moving pointer to updates within that major version. A tag that looks more precise, such as `v6.0.0`, is still a name: unless the host prevents it, someone with the right access can move it. A branch name is also a moving pointer.

A full commit SHA identifies a commit and, through that commit, a specific tree of files. Moving a tag does not change the tree that a pinned SHA selects. The pin is not a promise that the commit will always be available. It is a promise about what revision you requested: if GitHub cannot retrieve it, the job should fail rather than silently run a newer one.

Here is the version of the build that leaves the choice to the tag publisher. It is valid workflow YAML, but it is the wrong baseline for a build whose output you intend to ship.

```yaml
name: Orders build with moving tags

on: [push]

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7 # A tag, not a fixed revision.
        with:
          persist-credentials: false
      - uses: actions/setup-java@v6 # This tag can also move.
        with:
          distribution: temurin
          java-version: '25'
      - run: ./mvnw -B verify
```

`permissions` limits what the job's GitHub token can do through GitHub. `persist-credentials: false` tells checkout not to leave its authentication configured for later Git commands. Both are useful, but neither fixes version selection. Neither prevents a process from changing the workspace that `./mvnw` reads.

There is a real tradeoff. A moving major tag delivers fixes without a pull request and without a maintainer having to notice. A pin moves that work to your team. If you pin actions but never schedule updates, you gain control over revision selection and lose a way you were receiving fixes. The design only works if you take on both halves: a fixed revision and a regular way to review replacements.

**Key points**
- An action is executable build code, not just workflow configuration.
- A moving tag gives its publisher control over the revision selected for a future run.
- Restricting token access reduces damage but does not protect files the job can already write.

## Pin and Review the Java Build

Start with the publisher and release you intend to trust. Use the publisher's original repository, not a fork with a similar name. Read the release notes to choose a version, then resolve that release's tag to the commit it identifies. A tag gives reviewers a useful release name; the commit gives the workflow a precise revision.

```mermaid
flowchart LR
    A["Publisher release"] --> B["Resolve tag"]
    B --> C["Review commit"]
    C --> D["Pin in workflow"]
    D --> E["Test and merge"]
```
1. **Publisher release** identifies the version you intend to adopt and the repository that publishes it.
2. **Resolve tag** asks that repository for the commit the tag identifies. If the tag points to a tag object, follow it to the commit.
3. **Review commit** examines the code that will run, not just the release description.
4. **Pin in workflow** places the full commit SHA after `@` and keeps the release name in a comment for readers.
5. **Test and merge** runs the proposed build and makes the reviewed workflow the default for future runs.

Git supports *annotated tags*, where the tag reference points to a tag object that in turn points to the tagged revision. The `^{commit}` revision suffix follows that indirection and requires a commit. The following commands fetch only the named tag from each publisher, without using tags already present in your application checkout. `v7` and `v6` are the version lines for this course. Prefer the exact release tag when you have selected one; if using a major tag as a starting point, confirm its resolved commit against the release you intend to adopt.

```bash
set -eu

resolve_tag() (
  repository="$1"
  tag="$2"
  lookup_dir="$(mktemp -d)"
  trap 'rm -rf "$lookup_dir"' EXIT

  git -C "$lookup_dir" init --quiet
  git -C "$lookup_dir" fetch --quiet --depth=1 --no-tags \
    "https://github.com/${repository}.git" \
    "refs/tags/${tag}:refs/tags/${tag}"
  git -C "$lookup_dir" rev-parse --verify "refs/tags/${tag}^{commit}"
)

checkout_sha="$(resolve_tag actions/checkout v7)"
setup_java_sha="$(resolve_tag actions/setup-java v6)"

printf 'actions/checkout@%s # v7\n' "$checkout_sha"
printf 'actions/setup-java@%s # v6\n' "$setup_java_sha"
```

The lookup records what each publisher serves at that moment; it does not prove that the publisher or the code is trustworthy. At each returned commit, read the action metadata file, usually `action.yml`. It declares what the runner starts. If it points to a checked-in JavaScript bundle, review the bundle and how the release produces it. Reviewing the source alone does not tell you what the runner will execute if the bundle differs. For an update, compare the old and new commits and pay particular attention to new entry points and downloads.

After review, use the SHA values in the same shell to write `.github/workflows/verify.yml` in the root of your Java repository. The unquoted here-document delimiter lets the shell insert the two SHA values into the file. GitHub then reads literal SHAs, not shell variables. The repository must already have a Maven Wrapper and a `pom.xml` for the Java application.

```bash
mkdir -p .github/workflows
cat > .github/workflows/verify.yml <<YAML
name: Verify orders on Java 25

on:
  pull_request:
  push:
    branches:
      - main

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${checkout_sha} # v7
        with:
          persist-credentials: false
      - uses: actions/setup-java@${setup_java_sha} # v6
        with:
          distribution: temurin
          java-version: '25'
      - name: Verify the Java build
        run: ./mvnw -B verify
YAML
```

The comment helps a reviewer recognize the release line. GitHub does not use the comment to select code. Keep the comment and the SHA in the same diff so reviewers can check that they agree. `git diff -- .github/workflows/verify.yml` shows the change if the file is already tracked; `git status --short` reveals a newly created workflow.

The build itself still has changing inputs. `ubuntu-latest` selects a runner image that GitHub updates, and `java-version: '25'` specifies a feature release, not an exact Java patch. Maven can also retrieve inputs over the network. Those choices may be reasonable for a verification job. The point is to be able to say which input you fixed and which ones you intentionally allowed to change.

**Key points**
- Resolve the selected release in the original action repository and pin the full commit SHA.
- Review the files the runner executes, including distributed JavaScript when it is the entry point.
- Keep the release name as a review aid, not as an input to version resolution.

## Under the Hood

When you write `uses: actions/setup-java@<full-commit-sha>`, you name the action repository and the Git revision to retrieve. This is not a shell command and it is not resolved by Maven. GitHub Actions handles it as part of preparing the job. The public runner is written in C#; its `JobExtension`, `ActionManager`, and `ActionRunner` are useful landmarks if you read its source.

The following trace is for a repository-hosted JavaScript action on a GitHub-hosted Linux runner. It shows one action; checkout goes through the same broad preparation path. The **Runner** represents the job worker process, not the hosted GitHub service.

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant R as Runner
    participant S as Store
    participant N as Node
    participant M as Maven
    GH->>R: Assign verification job
    R->>GH: Resolve action reference
    GH-->>R: Return SHA and archive info
    R->>S: Extract action files
    R->>S: Read action metadata
    R->>N: Launch action entry point
    N-->>R: Exit after Java setup
    R->>Shell: Start shell to run ./mvnw -B verify
    Shell->>M: Maven Wrapper starts Maven using the selected JDK
```
1. **GitHub** assigns a verification job to **Runner**. The job description includes the `uses:` references and step inputs.
2. During job preparation, **Runner** asks **GitHub** to resolve the action reference. The hosted service handles the repository and ref lookup; the runner does not run `git checkout v6` in your application's working tree.
3. **GitHub** returns the resolved SHA and information for downloading the archive. With a tag, the SHA depends on where the tag points at resolution time. With a full commit SHA, there is no tag lookup that can redirect the job to a newer commit.
4. **Runner** downloads the archive and extracts it into **Store**, the action source directory under the runner's work area. This is separate from the application checkout.
5. **Runner** reads the action metadata from **Store** to learn the execution type and entry point. Downloading the archive and launching the action are separate operations.
6. **Runner** launches **Node** to execute the action's declared JavaScript entry point. For setup-java, that program locates or installs the requested JDK and requests updates to the job environment.
7. **Node** exits after Java setup. **Runner** checks the result and processes the environment updates so later steps can use the selected JDK. If the step fails, later steps that require success do not run.
8. **Runner** starts the shell for `./mvnw -B verify`. The wrapper starts **Maven** using the selected Java installation. Maven builds from the application workspace, not from **Store**.

### What Preparation Builds

`JobExtension` initializes the job before its normal user steps run. `ActionManager` prepares the externally referenced actions: it collects references, requests download information, and makes action files available locally. The useful data structures here are a collection of job steps, a mapping from action references to resolved download information, and the extracted directories on disk. Think of this as dependency preparation for the runner, not dependency resolution for the Java project.

This ordering explains a failure that can otherwise be confusing. If a directly referenced action commit cannot be retrieved during job preparation, the job can fail before `actions/checkout` runs. A first shell step cannot choose a replacement SHA because it never starts. References inside a local composite action are a different case: the runner discovers and prepares them when it loads that local action at step time.

### What Runs at Step Time

`ActionRunner` loads the action definition and runs the handler appropriate to that definition. For a JavaScript action, the runner starts a Node process for the declared entry point. Node is the runtime for the action; Java 25 is the runtime for your build. Changing `java-version` does not change which runtime executes setup-java.

The important execution boundary is a process boundary, not a new virtual machine per step. The job worker coordinates the steps; external programs such as Node and the Maven shell run as child processes. Normal steps in a job run in order, but they share the job's filesystem. A process can make a file change that persists after it exits. Separate steps are therefore useful for sequencing and logs, not for isolating a build from code that ran earlier in the job.

Environment changes illustrate the difference between step processes and job state. A Node process cannot directly change the environment of a separate shell that has not started yet. Instead, an action can write to the runner-provided files named by `GITHUB_ENV` and `GITHUB_PATH`. The runner reads those files after the step and applies the requested changes to later steps. This is how a setup step can make a Java installation available to Maven without both programs sharing a process.

A commit pin fixes the action's source tree, not every decision its program makes. If the action contacts a service at runtime or interprets an input such as `java-version: '25'`, the result of that operation can still vary. This is why reading the entry point is part of review: the resolved SHA tells you which program starts, while the program tells you what other inputs it trusts.

### See It Yourself

Open a run for the pinned workflow and expand **Set up job**. Find the action download entries and compare their resolved SHAs with the two `uses:` lines. If you need more step detail, set `ACTIONS_STEP_DEBUG` to `true` as a repository variable for a diagnostic run, then remove it when finished. Do not print the whole environment to find Java; log only the facts you need.

```yaml
- name: Confirm the build runtime
  run: |
    java -version
    ./mvnw -version
```

Place this step after setup-java and before verification. It shows what the shell can run and which Java Maven reports. The preparation log answers “Which action revision did GitHub fetch?” The diagnostic step answers “Which Java did the build receive?” Those are different questions.

**Key points**
- The runner prepares directly referenced repository-hosted actions before normal steps. It prepares remote actions referenced inside a local composite action when that composite runs.
- The resolved SHA selects action files; the action metadata selects what process starts.
- The JavaScript action and build shell run in separate processes but share job state, including the workspace and runner-managed environment updates.

## Keep Pins Useful in Production

Pinning only the two actions in `verify.yml` is a starting point. A *composite action* packages multiple steps into one action. A *reusable workflow* is an entire workflow called from another workflow. Both can introduce more `uses:` declarations. A pin on the outer repository fixes that repository's files, but it does not rewrite movable references inside those files.

```mermaid
flowchart TD
    A["Action update pull request"] --> B["Review execution paths"]
    B --> C["Run isolated verification"]
    C -->|Accept| D["Merge reviewed pins"]
    C -->|Hold| E["Keep current pins"]
    D --> F["Watch next main run"]
```
1. **Action update pull request** proposes new revisions without silently changing the code that `main` runs.
2. **Review execution paths** checks the action entry points, nested action references, and any newly introduced downloads.
3. **Run isolated verification** checks the Java build without giving the proposed revision publishing or deployment credentials.
4. On **Accept**, **Merge reviewed pins** puts the exact tested references onto `main`.
5. On **Hold**, **Keep current pins** leaves the known revisions in place while you investigate the diff or a failure.
6. After a merge, **Watch next main run** verifies that the branch can prepare the new actions and that the build still behaves as expected.

### Make Updates Routine

Use Dependabot's `github-actions` ecosystem to propose updates for supported references in the repository. Keep this separate from Maven dependency updates: an action update changes the program that runs the build, while a Maven update changes build inputs managed by Maven. This file belongs at `.github/dependabot.yml`.

```yaml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: '/'
    schedule:
      interval: weekly
```

Weekly is a maintenance choice, not a deadline for a security fix. Assign an owner who can handle urgent updates outside the schedule. Do not auto-merge just because a Java test suite passed. Those tests can show that the application behaves as expected under their coverage; they cannot establish that a build tool did not read a file or make an unrelated network request.

Protect changes to workflow and local action definitions with required review. For example, the following `.github/CODEOWNERS` entries name a repository team with write access. Replace the team name with a real one and configure branch protection or a ruleset to require code-owner review; the file alone does not require approval.

```text
/.github/workflows/ @example/build-maintainers
/.github/actions/ @example/build-maintainers
/.github/CODEOWNERS @example/build-maintainers
```

Where available, enable GitHub's policy requiring actions to be pinned to a full-length commit SHA. That policy applies to actions; separately review remote reusable workflow references rather than assuming the setting covers them. Do not treat a workflow's own lint step as the only enforcement: the runner may already have prepared referenced actions before that step runs. A policy outside the candidate workflow gives the author of a pull request less control over whether the rule is checked.

### Follow the Next Reference

Search both workflow call sites and local action definitions. This command assumes your repository puts its local actions under `.github/actions`. Adjust the paths if your workflow uses local actions from elsewhere.

```bash
git grep -n -E '^[[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*' \
  -- .github/workflows .github/actions
```

Use the output as an inventory, not as a parser or proof of compliance. It does not inspect remote action contents and will not follow a nested call for you. A repository action reference such as `owner/repository@ref` is a Git revision choice. A local path such as `./.github/actions/build` resolves to files already on disk and follows whichever checkout placed them there. A Docker image reference has a different identity mechanism: use a content digest when you need to pin an image, not a Git commit SHA.

If a pinned revision becomes unavailable, many jobs may fail at once because they share the same reference. If a bad revision gets approved, every job using it will consistently run the bad revision. Keep the last reviewed pin in Git history so you can revert an update quickly. If you suspect a build was modified, a revert only protects later runs: identify affected runs and outputs, remove suspect artifacts from the release path, and assess which credentials those runs could use.

**Key points**
- Treat action updates as routine dependency maintenance with a named owner.
- Review nested references and runtime downloads, not just top-level `uses:` lines.
- Enforce pinning outside the workflow being reviewed when possible.
- A revert changes runs that use the updated workflow, not reruns that still use the old workflow or artifacts already produced.

## What Pinning Actions Is NOT

```mermaid
flowchart TD
    A["Action commit pin"] --> B["Fixed action source"]
    B --> C["Code still needs review"]
    B --> D["Other build inputs still vary"]
    B --> E["Job authority stays the same"]
```
1. **Action commit pin** gives GitHub a specific revision instead of a moving name.
2. That reference selects **Fixed action source**: the known tree for the action commit, not the complete state of the runner.
3. **Code still needs review** because selecting exactly the same files says nothing about whether those files are safe to execute.
4. **Other build inputs still vary** because Java patch selection, runner images, and network downloads are separate from the Git revision.
5. **Job authority stays the same** because `uses:` does not change permissions, available credentials, or the job's write access to the workspace.

### Not a Trust Decision

Pinning an unfamiliar action to a full commit SHA does not make it suitable for your release build. First ask whether you need an action at all. For example, a step that only validates the presence of the Maven Wrapper can be expressed with a built-in shell step rather than a new dependency.

```yaml
- name: Check Maven Wrapper
  run: test -f ./mvnw && test -x ./mvnw
```

This checks that the wrapper is executable; it does not verify the wrapper's contents. For a more involved task, a maintained action may be better than hundreds of lines of shell your team cannot maintain. The question is whether the benefit justifies adding executable code from another owner.

### Not a Reproducible Build

A *reproducible build* produces the same output bytes when repeated from the same declared inputs. Pinning actions removes one source of drift. It does not fix the operating system image, the exact Java distribution archive, the Maven distribution, all artifacts Maven resolves, or timestamps embedded in a JAR.

If the release contract requires identical bytes, identify and control those inputs separately, then compare outputs from independent clean builds. For a normal pull-request check, testing against newer Java 25 patches may be desirable. Keep that choice explicit rather than describing the job as fully fixed because the `uses:` lines are pinned.

### Not a Permission Boundary

Grant permissions according to what the job must do, not according to how carefully the action was pinned. This job-wide configuration is too permissive for a verification build:

```yaml
permissions: write-all # Pull-request verification does not need write access.
```

Request only what the build needs:

```yaml
permissions:
  contents: read # Checkout needs to read the repository.
```

A token that cannot write to GitHub still does not make the build workspace read-only. Likewise, splitting verification from publishing reduces the credentials available during verification, but does not by itself make the verification output trustworthy. If a separate job publishes a JAR, it must know which run and source commit produced that JAR and must not accept arbitrary pull-request artifacts as release inputs.

**Key points**
- A commit pin proves which revision you requested, not that the revision deserves trust.
- Reproducibility requires controlling more than action versions.
- Keep build authority narrow even when every action is pinned.

## Putting It All Together

For `orders-api`, start with a verification workflow owned by the build maintainers. Pin checkout and setup-java, keep the job token read-only, and run Maven against the checked-out revision. The result of a pull-request run is evidence for review, not permission to release. If you publish on `main`, use the output from the trusted build of the merged commit rather than promoting a JAR from a pull-request run.

```mermaid
flowchart LR
    A["Reviewed action pins"] --> B["Pull request verification"]
    B --> C["Protected main"]
    C --> D["Trusted main build"]
    D --> E["Release input"]
    F["Dependency update"] --> B
```
1. **Reviewed action pins** specify the action code that **Pull request verification** uses in an ordinary application change.
2. **Pull request verification** reports whether that revision builds and passes its checks. Required checks and review govern entry to **Protected main**.
3. **Protected main** supplies the merged commit and its workflow to **Trusted main build**. That build runs again rather than trusting bytes produced by the pull-request job.
4. **Trusted main build** produces a **Release input** tied to its run and source commit, so the publishing process can select the intended artifact.
5. **Dependency update** proposes a new SHA through the same **Pull request verification** path. Maintainers review the change in executable build code as well as the build result.

When a pin update breaks `main`, start with the failing stage. An error during job setup points you toward reference resolution, repository access, or action download. An error in setup-java after the action starts points toward its inputs, runtime, or downloads. If `./mvnw -B verify` fails, check whether Maven started. The wrapper can fail first, for example while locating Java or downloading Maven. If Maven started, compare the Java and Maven versions and the action diff before assuming the application changed. Fix the failing input or revert to the last approved SHA. Do not switch to a moving tag to get the build green.

The payoff is control over when new build code enters your repository. The publisher can ship a correction on Tuesday without rewriting what your Monday workflow asked GitHub to run. Your team can take that correction on Wednesday in a reviewable change and point to the exact build that adopted it.

**Key points**
- Pin external actions, review updates, and verify the resolved revision in the job log.
- Release from a trusted build of the merged commit, not from arbitrary pull-request output.
- Revert to a reviewed SHA when needed; keep the update process in place.
