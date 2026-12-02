# Branching Strategies and Pull Requests

A customer requests a refund on December 1, the last day they qualify. The Java refunds service rejects it. Maya finds the problem in a date comparison: the code allows refunds *before* December 1, not *through* December 1.

In the team's old workflow, Maya would save the fix as a commit, a recorded snapshot of the project, and push it straight to `main`, the shared branch. A branch is a name Git moves forward as you commit. Nothing about pushing requires a teammate to ask what happens on December 2.

This time, Maya puts the fix on its own branch. In GitHub, she opens a pull request targeting `main`. A teammate reviews the change, and an automated build tests the day before, the last eligible day, and the day after. If either the review or the build finds a problem, `main` stays unchanged.

Then another change lands while Maya waits. The team has to answer a second question: did it test Maya's fix against the version of `main` that will actually receive it?

**A branching strategy sets where work starts and rejoins, and a pull request is a hosted proposal to merge changes into a target branch where people can review the change and record check results.**

## Choose a Branching Strategy

Start with what your team has to keep working. If customers all use one current version of the refunds service, you usually need one shared integration branch: the branch where separately developed changes meet. If customers also depend on an older supported version, you may need a second branch that can receive repairs without taking every new feature from `main`.

```mermaid
flowchart TD
    A["Refunds service"] --> B{"Support an older version separately?"}
    B -->|No| C["Main and short branches"]
    B -->|Yes| D["Main and a release branch"]
    D --> E["Separate fixes and checks"]
```

1. The **Refunds service** is the application whose changes you need to organize.
2. **Support an older version separately?** asks whether the team has promised fixes for a version that cannot take the current code from `main`.
3. **No** leads to **Main and short branches**. Developers make changes on branches that live long enough for review and then return the work to `main`.
4. **Yes** leads to **Main and a release branch**. The release branch is a separate line of commits for the supported version.
5. The release branch leads to **Separate fixes and checks** because a fix that passes on `main` may rely on code or dependencies that the older version does not have.

For one active version, prefer **trunk-based development**: keep `main` as the trunk, the shared line of development, and integrate small changes frequently. Short-lived branches and pull requests fit this strategy. The important part is not a fixed branch age; it is how quickly you find out whether your work fits with everyone else's. A branch that contains a week's worth of unrelated changes delays that answer and makes failures harder to isolate.

A release branch earns its keep when the code really must diverge. Suppose customers still run version `1.8`, while `main` has moved on to a new payment provider. If the refund bug affects both versions, fix `main`, then **backport** the fix: adapt it to the older line and verify it there. If the bug only exists in `1.8`, do not put an irrelevant patch on `main` just to follow a rule.

If the team has decided to maintain `1.8` and `v1.8.0` is the verified tag for the shipped commit, create its release branch from that tag. A tag names a specific point in history rather than moving with each new commit.

```bash
git fetch --tags origin
git branch release/1.8 v1.8.0
git push origin release/1.8
```

Once the branch exists, target release fixes at `release/1.8` and protect it as a shared branch. The cost is recurring: another target for reviews, another build to keep green, and another place to check when a bug is reported. Do not create a release branch just because you deploy once a month. A team can integrate daily and deploy on a separate schedule.

**Gitflow** is a more prescriptive model: it keeps a long-lived `develop` branch for integration, uses `main` for production history, and adds dedicated release and urgent-fix branches. That can match an existing process with a distinct release stabilization period. It is a poor default for one service that can keep `main` releasable. Each additional shared branch creates another point where changes must come together and be tested.

**Key points**
- Start with short-lived branches into `main` when you maintain one active version.
- Add a release branch for a real support obligation, not for a deployment calendar.
- Every long-lived branch adds a separate place to integrate, test, and repair code.

## Open a Pull Request You Can Review

Maya's pull request should answer one question: does the refund policy include the last eligible date without allowing the next day? A package rename or payment-client upgrade makes that question harder to answer. If the cutoff fix can be reviewed, tested, and released without those changes, leave them out.

```mermaid
flowchart LR
    A["Current main"] --> B["Refund cutoff branch"]
    B --> C["Policy change and tests"]
    C --> D["Draft pull request"]
    D --> E["Ready for review"]
    E -->|Feedback| B
```

1. **Current main** is the starting snapshot. Fetch it before branching so you do not start from an old local copy.
2. **Refund cutoff branch** names the proposed change without advancing `main`.
3. **Policy change and tests** belong together so the reviewer can compare the implementation with the expected behavior.
4. **Draft pull request** lets you share unfinished work and ask for early input without presenting it as ready to merge.
5. **Ready for review** tells teammates that the author has checked the diff and supplied enough evidence to make a decision.
6. **Feedback** sends the author back to **Refund cutoff branch**. New commits pushed to that branch update the existing pull request.

From the root of the Maven project, start from `origin/main`. Here `origin` is the configured name of the shared remote repository. `origin/main` is the local remote-tracking ref for `main` on `origin`, not a live view of the server. With the usual ref mapping, fetching from `origin` or successfully pushing an update to its `main` can refresh it.

```bash
git fetch origin
git switch -c refund-cutoff origin/main
```

The cutoff is the last eligible calendar date. The caller supplies `today` in the business time zone; the policy compares dates and does not decide whether the payment is otherwise refundable. In `src/main/java/com/example/refunds/RefundPolicy.java`, replace the exclusive comparison with the inclusive one.

```java
package com.example.refunds;

import java.time.LocalDate;

public final class RefundPolicy {
    public boolean isWithinRefundWindow(LocalDate today, LocalDate cutoff) {
        return !today.isAfter(cutoff); // Include the cutoff date itself.
    }
}
```

Put the boundary test in `src/test/java/com/example/refunds/RefundPolicyTest.java`. The Maven project already targets Java 25 and runs JUnit Jupiter tests. The three assertions distinguish the intended fix from either a rule that still rejects December 1 or one that also allows December 2.

```java
package com.example.refunds;

import java.time.LocalDate;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class RefundPolicyTest {
    private final RefundPolicy policy = new RefundPolicy();

    @Test
    void acceptsDatesThroughCutoffButRejectsTheNextDay() {
        LocalDate cutoff = LocalDate.of(2026, 12, 1);

        assertTrue(policy.isWithinRefundWindow(cutoff.minusDays(1), cutoff));
        assertTrue(policy.isWithinRefundWindow(cutoff, cutoff));
        assertFalse(policy.isWithinRefundWindow(cutoff.plusDays(1), cutoff));
    }
}
```

Run the build, then stage the two files. Staging selects the content Git will put in the next commit. Inspect that staged content before committing; a green build does not tell you whether you accidentally included a temporary file or left the new test out of the commit.

```bash
mvn -B verify
git add src/main/java/com/example/refunds/RefundPolicy.java \
        src/test/java/com/example/refunds/RefundPolicyTest.java
git diff --cached
git commit -m "Allow refunds through the cutoff date"
git push -u origin refund-cutoff
```

The `-u` option sets the upstream, the remote branch associated with the local branch for future tracking. It pairs `refund-cutoff` with `origin/refund-cutoff`; it does not select the pull request target. On GitHub, set the **base**, the branch that will receive the change, to `main`. Set the **head**, the branch with the proposed change, to `refund-cutoff`.

As `main` advances, use the right comparison. A **merge base** is a best common ancestor of two commits. For the ordinary case of a branch that forked once from `main`, it is the shared starting commit. A three-dot `git diff` shows what changed from that starting point to your branch tip. An endpoint comparison answers a different question: what would you need to change to turn the current `main` snapshot into this branch's snapshot?

```bash
git fetch origin
git diff origin/main..HEAD   # Wrong for reviewing just the proposal: compares both tips.
git diff origin/main...HEAD  # Right for reviewing the proposal: compares merge base to HEAD.
```

`HEAD` names the commit you have checked out. If `main` added a new payment configuration after you branched, the first command can show that configuration as removed even though your branch never touched it. Use the second command to inspect the proposal, not to predict whether it combines cleanly with current `main`.

A useful pull request description says what changed and how to judge it: “Refund requests on the cutoff date are denied. Include that date without extending the window. `RefundPolicyTest` covers the three adjacent dates, and `mvn -B verify` passes locally.” Ask the reviewer to check the business rule, not just the Java expression. If feedback changes the behavior, update the test and say which part needs another look.

**Key points**
- A reviewable pull request has one purpose and evidence that addresses it.
- The pull request base is separate from the Git upstream.
- Three-dot diff shows the proposed change; it does not test the combined result.

## Under the Hood

Git and GitHub keep different records. Git stores commits and branch names. GitHub stores the pull request, its review conversation, and the rules that determine whether it can merge. A `git push` requests remote reference updates and can succeed without changing anything if the remote is already up to date. It does not itself approve or open a pull request.

```mermaid
sequenceDiagram
    participant D as Dev
    participant R as Remote
    participant H as GitHub
    participant C as Runner
    participant P as Reviewer
    D->>R: Push refund branch
    R-->>D: Accept ref update
    D->>H: Open against main
    H->>R: Resolve base and head
    R-->>H: Return commit IDs
    H->>C: Schedule pull request check
    C->>R: Fetch event merge commit
    C->>C: Run Maven verify
    C-->>H: Report check result
    P->>H: Approve the change
    D->>H: Request squash merge
    H->>R: Advance main
```

1. **Dev** pushes the `refund-cutoff` branch to **Remote**. The push supplies the proposed branch update and any needed Git objects the receiver does not already have.
2. **Remote** accepts the reference update and reports success to **Dev**. It has advanced the feature branch, not `main`.
3. **Dev** opens a pull request in **GitHub** with `main` as the base.
4. **GitHub** resolves the base and head names against **Remote**. These are logical roles in the picture, not a claim about GitHub's internal network calls.
5. **Remote** supplies the commit IDs for the two tips. Those IDs identify the snapshots used to compare and combine the changes.
6. **GitHub** schedules the configured pull request job on a **Runner**, the machine assigned to execute the job. In this example the proposal can be merged without a conflict.
7. **Runner** fetches and checks out the event's merge commit (`GITHUB_SHA`) from **Remote**. This tests the combined snapshot for that event, not just the author's branch or a newer tip of the merge ref.
8. **Runner** executes `mvn -B verify` on that checkout. It compiles the Java code and runs the tests configured in the project.
9. **Runner** reports a check result to **GitHub** for the revision tested.
10. **Reviewer** approves the change in **GitHub**. Approval can happen before or after the build; the diagram shows one possible order.
11. **Dev** requests a squash merge, which will turn the proposal into one new commit on `main`.
12. **GitHub** advances `main` on **Remote** only if the applicable rules allow the merge. This path shows a direct squash merge, without a merge queue.

### From Files to a Remote Branch

When Maya runs `git add`, Git writes the selected file contents as **blobs**, objects that store content, and updates the **index**, the record of what is staged. `git commit` uses that index to write a **tree**, which maps names to file and directory objects. It records the root tree ID, parent commit ID, and metadata such as the commit message in a commit object. Then it advances the checked-out branch, `refs/heads/refund-cutoff`.

Parent links form the commit graph. Git does not store a separate copy of that graph for every branch: branch references, or **refs**, name commit IDs. At branch creation `main` and `refund-cutoff` can name the same commit; only the new branch moves when Maya commits on it. This is why creating a branch is cheap even in a large repository.

On push, the Git client asks for a remote ref update and sends the necessary objects, usually grouped in a compressed **packfile**. In standard Git the receiving service is `git-receive-pack`. The receiver checks that the update has the objects it needs and that the destination can be updated. If someone changes the destination between the advertised state and the attempted update, the receiver can reject the stale update rather than silently overwrite it. A ref update and a successful object transfer are not the same thing: receiving the objects does not mean the server has accepted the new branch tip.

### From Two Tips to a Tested Snapshot

Suppose Maya branched from commit `S`, then wrote commit `F`, while a teammate advanced `main` to commit `M`. For the review comparison, `S` is the merge base and `F` is the proposed tip. To test integration, GitHub needs the outcome of combining `M` and `F`. Git can use `S` to identify what changed on each side and combine changes that do not conflict. A combination can still compile or behave incorrectly even when Git finds no conflicting lines.

For a mergeable, open GitHub pull request using the `pull_request` event, `GITHUB_REF` identifies the temporary `refs/pull/<number>/merge` ref. `GITHUB_SHA` identifies the merge commit for that event. With no checkout override, `actions/checkout` checks out the event revision. The runner starts Maven in a JVM and runs the configured build. That is different from testing `F` alone, and neither `F` nor the temporary merge commit has to be the final commit ID written by a squash merge.

The repository rules and workflow file exist before Maya opens the pull request. Git operations are short-lived command processes on her machine. The pull request event schedules a job at run time, and the runner starts a new build for that job. Multiple jobs can run at the same time; an older, slower job can finish after a newer push. The result still describes the commit that job tested. No thread in the running refunds service participates in this process.

### From an Approved Proposal to Main

At merge time the host applies the repository rules to the proposal: for example, whether it has the required approval, whether the required check passed on the relevant revision, and whether it meets the repository's rules about being up to date. The selected merge method determines what history it writes. A **merge commit** has both sides as parents and preserves the existing branch commits. A **squash merge** creates a single new commit on the base. **Rebase and merge** puts the proposed commits onto the base individually without a merge commit; on GitHub it creates new commit IDs.

For Maya's fix, one squash commit tells a coherent story: the behavior changed and the boundary test changed with it. Choose a merge commit when preserving the original commits and their relationships matters. Choose rebase and merge when each proposed commit is already a useful step to read or trace independently. Do not mistake a tidy history for evidence that the integration was tested.

### See It Yourself

While `refund-cutoff` is checked out, inspect the objects and refs:

```bash
git fetch origin
git cat-file -p HEAD
git show-ref refs/heads/refund-cutoff refs/remotes/origin/main
git merge-base origin/main HEAD
```

`git cat-file -p HEAD` shows the commit's tree and parent IDs. `git show-ref` shows what the two names point to locally. Compare those IDs with the one printed by `git merge-base`. If neither tip is an ancestor of the other, neither tip is the merge base. If one tip is an ancestor of the other, that tip is the merge base.

To watch the CI side, add this shell step after checkout for a run and inspect the job log. It gives you the trigger, the event ref, the event commit, and the checked-out commit without dumping the rest of the job environment.

```bash
printf 'event=%s ref=%s sha=%s\n' \
    "$GITHUB_EVENT_NAME" "$GITHUB_REF" "$GITHUB_SHA"
git rev-parse HEAD
```

**Key points**
- A branch is a ref to a commit; a pull request is a separate record on the host.
- The review diff, the commit CI tests, and the commit that lands serve different purposes.
- Compare commit IDs when you need to know what a green check actually tested.

## Keep Main Safe Under Load

Require pull requests and at least one review from another developer on `main`. Require the build check, block ordinary direct updates and force pushes, and decide who, if anyone, can bypass the rules in an emergency. Configure that exception explicitly. If a routine automation account can write straight to `main`, developers using pull requests do not have the protection the policy appears to offer.

A subtler failure happens with two approved pull requests. One deletes an unused refund-clock helper. The other adds a caller in a different file. Against the same earlier `main`, each compiles. If the deletion lands first, the caller's old green check says nothing about the new combination. Git can combine the changes without a text conflict and still leave `main` unable to compile.

A **merge queue** is a host-managed list of pull requests that meet the repository's requirements for entering the queue. It builds a candidate from the current base and can include changes ahead of yours, then waits for any required checks on that candidate.

```mermaid
flowchart TD
    A["Caller PR is green on earlier main"] --> B["Helper removal lands first"]
    B --> C["Queue builds a new caller candidate"]
    C --> D{"Required build passes?"}
    D -->|Yes| E["Candidate can land"]
    D -->|No| F["Caller stays off main"]
```

1. **Caller PR is green on earlier main** because the helper still exists in the snapshot that build tested.
2. **Helper removal lands first** and advances `main`. The green result is still valid for the earlier snapshot, but not for this one.
3. **Queue builds a new caller candidate** by combining the caller change with a base that no longer has the helper.
4. **Required build passes?** asks about that candidate, not the result on the pull request from before the removal.
5. **Yes** leads to **Candidate can land** if the other rules also pass. This would be the path after the author changes the caller to use an available dependency.
6. **No** leads to **Caller stays off main**. In this example compilation finds the missing helper before the caller change lands.

On GitHub, a queue build uses the `merge_group` event. A workflow that listens only for `pull_request` can be sufficient for review builds but is wrong for a required queue check. The queue needs a result on its own candidate and waits for a check that this configuration never schedules:

```yaml
"on": [pull_request] # Wrong with a merge queue: no candidate build is scheduled.
```

Use both triggers in `.github/workflows/pull-request-build.yml` if you use GitHub's merge queue. Leave checkout on the event revision for the integration check. Pinning the checkout to the feature branch would test the wrong snapshot.

```yaml
name: Pull request build

"on":
  pull_request:
    branches: [main]
  merge_group:
    types: [checks_requested] # Run the required build on the queue candidate too.

permissions:
  contents: read

jobs:
  verify:
    name: Java 25 verify
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: "25"
      - run: mvn -B verify
```

Run the workflow before selecting the check emitted by `Java 25 verify` as required. Keep its name stable, and do not use path filters on this required workflow unless you have designed how the expected check will still be reported. A workflow that never starts cannot report a passing build. Run code proposed by contributors with only the permissions it needs. This build needs repository read access, not deployment credentials.

If your repository cannot use a merge queue, require branches to be up to date before merging and rerun the required build when the proposal is updated. That is often enough for a small team. When many changes land per hour, though, developers can spend more time updating branches and waiting on repeated builds than fixing the code. A queue moves that coordination to the host; it does not make builds cheaper.

When merges slow down, measure review wait, runner wait, and build time separately. More runners can reduce wait time when jobs are competing for machines, even if a slow test is what keeps those machines busy. They won't make the test itself run faster. A flaky test, one that can pass or fail on the same code, is especially expensive in a queue because it makes unrelated proposals wait too. Fix the unstable test rather than turning reruns into the normal path to green.

**Key points**
- Require review and checks on shared branches; make any bypass explicit.
- Test the proposed combination with the base, not just the feature branch or an earlier candidate.
- If a merge queue requires a GitHub Actions check, schedule that check on `merge_group`.

## What a Pull Request Is NOT

```mermaid
flowchart LR
    A["Feature branch"] --> B["Pull request"]
    B -->|Merge| C["Main commit"]
    C -->|Build| D["Release artifact"]
    D -->|Deploy| E["Running service"]
```

1. **Feature branch** supplies the commits someone proposes to integrate.
2. **Pull request** gives those commits a target branch and a place for review and check results.
3. **Merge** creates or selects the **Main commit** and advances `main`. It changes the repository, not the running application.
4. **Build** uses the **Main commit** to produce a **Release artifact**, such as a packaged Java application.
5. **Deploy** installs that artifact as the **Running service**. This is the step that can change what customers experience.

### A Git Branch

You can create, push, and fetch a branch without opening a pull request. Closing a pull request without merging does not itself merge or delete the branch. The host's review record and Git's commit graph are separate. `git log` can tell you whether one commit is in another commit's history; it does not tell you who approved a proposal or which check passed.

### A Deployment

Merging the cutoff fix does not, by itself, change the Java process answering refund requests. A team may deploy automatically after a merge, but a pipeline still has to build and install an artifact. Record the source commit for the artifact and promote that same artifact between environments. Otherwise a staging success can describe a different binary from the one that goes to production.

### A Guarantee of Correctness

The cutoff test proves how the policy behaves for three dates supplied to it. It does not prove that the HTTP caller supplies the date in the correct business time zone. If an incident appeared around midnight, add a test at the caller boundary, where an instant becomes a date. Review and CI give you evidence about specific risks. Neither is a substitute for choosing the right test or observing the service after deployment.

**Key points**
- Git stores the history; the host stores the proposal and its review.
- Merging code and running it in production are distinct events.
- A passing check is evidence about what it actually exercises.

## Putting It All Together

Maya starts from current `main`, puts the date rule and its test in one branch, and opens the pull request against `main`. Her teammate verifies that “through December 1” really is the intended business rule. CI verifies that the application builds with the proposed change. If the repository uses a queue, the required build also verifies the candidate that is eligible to land. A squash merge then gives the team one commit to associate with the fix.

```mermaid
flowchart TD
    A["Cutoff fix on main"] --> B["Normal main release"]
    A --> C{"Older supported version affected?"}
    C -->|No| D["No backport"]
    C -->|Yes| E["PR into release branch"]
    E --> F["Patch release after checks"]
```

1. **Cutoff fix on main** means the proposal integrated into the shared development line.
2. **Normal main release** follows the service's usual release process. It does not need to wait for a backport unless the team has a separate release constraint.
3. **Older supported version affected?** is an independent decision based on which customers still run the old version and whether it has the bug.
4. **No** leads to **No backport**. A second code change would add risk without helping any supported version.
5. **Yes** leads to **PR into release branch**. Adapt the fix there and run the boundary test against that branch's code.
6. **Patch release after checks** ships the repair for the older version only after its own proposal is approved and verified.

After the pull request is marked merged, refresh your local `main`. If GitHub deleted the remote feature branch, pruning removes your stale local tracking reference to it.

```bash
git fetch --prune origin
git switch main
git merge --ff-only origin/main
git branch -d refund-cutoff
```

The `--ff-only` option allows Git to advance local `main` without creating a merge commit; it refuses if the two histories have diverged. The branch deletion may also refuse after a squash merge. The new commit contains the changes, but the original feature commits need not be ancestors of `main`. Before using `git branch -D refund-cutoff` to override that check, confirm that the pull request was merged and that the local branch has no additional work to keep.

The workflow is doing its job if you can answer three questions without guessing: what did the reviewer approve, what commit did CI test, and what commit entered `main`? If the fix has shipped, you should be able to connect that last commit to the release artifact too. Add another branch or gate only when it answers a question the current workflow cannot.

**Key points**
- Start from the intended target, keep the proposal focused, and verify the integration candidate.
- Backport fixes only to supported versions that need them, and test against those versions.
- Clean up by checking merge status and local work, not by assuming a squash preserved ancestry.
