# Tags, Cherry-Pick, Stash and Bisect

On Monday, your team ships `orders-api` 2.8.0. By Wednesday, customers report that some orders are being charged twice. The release branch has moved since the deployment, so checking out its tip won't tell you what code shipped. You need a name for the exact source revision the deployment used.

A teammate has already fixed the bug on `main`, along with other changes that aren't ready to ship. You want the fix on `release/2.8`, not the whole branch. But your checkout contains an unfinished logging change and an untracked diagnostic file. Neither belongs in the hotfix.

You find the production tag, then save your unfinished work locally. You switch to the release branch and replay the fix as a new commit. After the hotfix is approved and built, you mark that revision with a new tag instead of moving the old one.

The immediate incident is over, but now you want to know when the bug entered the codebase. Instead of guessing from commit messages, you give Git a revision that passes and one that fails. Git chooses revisions for you to test until it can identify where the behavior changed.

**Tags name exact revisions, cherry-pick reapplies selected changes, stash sets aside local edits, and bisect narrows a regression to the commit where a test starts failing.**

## Four Problems, Four Commands

Start by asking what you need to preserve. A **commit** records a project snapshot and its parent commits. A **branch** is a name that normally advances as you make commits. A **tag** is a name you normally keep fixed. Use a tag when another person or build system needs to find the same revision tomorrow.

The **working tree** is the checkout on disk, including unchanged tracked files, local edits, and any untracked files present. The **index**, also called the staging area, records what you intend to put in your next commit. Use stash when you want to set aside changes to those local states, not when you need to publish work for someone else.

Cherry-pick and bisect both work with existing history, but they answer different questions. Cherry-pick asks, “Can I apply the change from this commit here?” Bisect asks, “Where between a revision that passes and one that fails did this behavior change?” The first usually creates a commit; the second checks out candidates for you to test.

```mermaid
flowchart TD
    Q["What do you need?"]
    T["Name a revision"]
    C["Replay a fix"]
    S["Set aside local edits"]
    B["Find a behavior change"]
    Q --> T
    Q --> C
    Q --> S
    Q --> B
```

1. Start at **What do you need?** Decide whether you need a stable name, a change on another branch, room to switch tasks, or evidence about a regression.
2. Choose **Name a revision** when `v2.8.0` must continue to identify the source used for that release. Use a tag.
3. Choose **Replay a fix** when `release/2.8` needs one change from `main`. Use cherry-pick.
4. Choose **Set aside local edits** when your logging work must survive a branch switch but isn't ready for a commit. Use stash.
5. Choose **Find a behavior change** when you can reproduce a failure at one revision and show that it doesn't happen at an earlier one. Use bisect.

To follow the examples, assume `orders-api` is a Maven project with a Maven Wrapper, a `main` branch, and a local `release/2.8` branch. The tag `v2.7.3` identifies a revision where replaying a payment request works correctly; `v2.8.0` identifies one where it doesn't. The accepted fix is identified by its full commit ID, which you'll copy from your own repository rather than infer from a commit message.

You can start with inspection commands. `status --short` distinguishes staged, unstaged, and untracked files; `show` lets you examine the commit that a release tag names; `log` lists commits reachable from `main` but not from `release/2.8`. That final list compares commit identities, so it can include changes that have already been replayed under a different identity.

```bash
git status --short
git show --no-patch v2.8.0
git log --oneline release/2.8..main
```

The commands solve different problems even when they mention the same commit. Tagging a fix on `main` doesn't put it into the release branch. Stashing edits doesn't make them available on another machine. Finding the first failing commit doesn't tell you whether to revert it, repair it, or change the test. Keep the question in front of you so you don't mistake a Git operation for a release decision.

**Key points**
- A branch moves as work advances; a release tag should keep naming the same revision.
- Cherry-pick transfers a change, while bisect locates a change in behavior.
- Stash saves local editing state without publishing it.

## The Release and the Backport

A **backport** applies a fix from a newer line of development to an older maintained line. In this incident, `main` has the duplicate-charge fix and `release/2.8` needs it. Before you backport it, inspect what the fix actually changes. A one-line fix can depend on a database constraint, a new helper, or a behavior change introduced in a different commit.

```mermaid
flowchart LR
    M["Fix on main"] --> I["Inspect the patch"]
    I --> R["Replay on release/2.8"]
    R --> V["Verify the release build"]
    V --> T["Tag the verified commit"]
```

1. At **Fix on main**, identify the exact accepted commit rather than taking whatever happens to be at the branch tip.
2. At **Inspect the patch**, read the code and tests, and check whether the fix depends on changes absent from the release branch.
3. At **Replay on release/2.8**, apply the selected commit's change to the older codebase without bringing over the rest of `main`.
4. At **Verify the release build**, test the resulting source on the release branch. Passing on `main` isn't evidence that the same fix works here.
5. At **Tag the verified commit**, attach a stable release name to the revision that passed verification.

### Save your edits and apply the fix

Suppose the unfinished work consists of a tracked change to a logger and an untracked `payment-notes.txt`. A plain `git stash push` doesn't save that untracked file. Use `--include-untracked` when you mean to save both. Check the result before switching branches; ignored files still aren't included.

```bash
git stash push --include-untracked -m "WIP payment callback logging"
git stash show --include-untracked --stat 'stash@{0}'
git status --short

git switch release/2.8
git pull --ff-only origin release/2.8
```

`--ff-only` lets Git bring your local branch forward only when the histories don't require a merge. If the pull stops because the branches diverged, find out which local commits are present before you proceed. A clean working tree doesn't mean your branch has the expected history.

Set `FIX_COMMIT` to the accepted fix's full commit ID. Read its patch before you run the replay command. The `-x` option asks Git to record the original commit ID in the message of a clean cherry-pick. That link helps the next maintainer trace the backport, but it doesn't make the two commits identical.

```bash
git show "${FIX_COMMIT:?Set FIX_COMMIT to the approved fix commit ID}"
git cherry-pick -x "$FIX_COMMIT" &&
  ./mvnw test
```

If cherry-pick stops on a conflict, Git has not created the new commit. Use `git status` to find the unresolved files. For this fix, don't merely preserve both versions of a payment callback: confirm that the release version still records the payment exactly once. Then stage the resolved files and continue. Use `--abort` instead if you discover that the fix depends on changes you aren't prepared to backport. If a conflicted pick's final message lacks the source ID, add it as part of your normal review or commit-message process.

```bash
git status
git diff
git add --update
git cherry-pick --continue &&
  ./mvnw test
```

Here `git add --update` stages changes to tracked files. Review the diff first so you don't stage unrelated edits. If your resolution adds a new file, stage that path explicitly.

### Mark what actually shipped

A **lightweight tag** points directly at an object, usually a commit. An **annotated tag** points at a separate tag object that records the target, tagger, date, and message. For a shared release, that extra record gives you a place to say what the tag represents. It still doesn't prove which binary ran in production; connect the release to the build artifact separately.

Tag only after your team's approval and release checks. If a pull request was used, confirm the commit on the release branch that actually passed those checks. It may not be the commit you first created locally. In the example, `VERIFIED_RELEASE_COMMIT` is that exact ID. Push just the release tag you intend to publish.

```bash
git tag -a v2.8.1 "${VERIFIED_RELEASE_COMMIT:?Set the verified commit ID}" \
  -m "orders-api 2.8.1: prevent duplicate payment capture" &&
  git show --no-patch refs/tags/v2.8.1 &&
  git push --no-follow-tags origin refs/tags/v2.8.1 # Publish only this release tag.
```

**Key points**
- Read a fix's patch and check its prerequisites before backporting it.
- Test the resulting release revision, not just the original fix on `main`.
- Publish an annotated release tag for the exact verified commit.

## Under the Hood

Git normally uses a local repository without a background service. A command reads the state it needs and may print output or update the repository. Some optional features work differently: on supported systems, an enabled built-in filesystem monitor can start a daemon on demand. The persistent state discussed here includes objects, references, and the index.

An **object** is a stored Git record identified by a hash of its contents and type. A **ref**, short for reference, is a name that holds an object ID or points to another ref. The branch ref `refs/heads/release/2.8` normally holds a commit ID. `HEAD` normally points to the current branch ref. In **detached HEAD** state, `HEAD` identifies a commit directly instead of following a branch name.

### Tags: a name and, optionally, an object

When you run `git tag -a v2.8.1 <commit> -m <message>`, Git first resolves the target. It then writes a tag object referring to that target and sets `refs/tags/v2.8.1` to the new object's ID. With a lightweight tag there is no intermediate tag object; the tag ref points to the target directly. Neither operation copies the commit or its files.

When you resolve `v2.8.1^{commit}`, Git follows the tag to a commit and fails if the target can't be resolved to one. `git push origin refs/tags/v2.8.1` publishes the ref and sends any objects the remote needs to store it. Creating the tag locally doesn't run that push for you.

### Cherry-pick: compare three snapshots

For an ordinary commit with one parent, cherry-pick has three inputs: the source commit's parent, the source commit, and your current `HEAD`. It uses a **three-way merge**, which compares the two resulting snapshots against a base snapshot. Here the source parent is the base. That lets Git separate the source change from changes already made on the release branch.

```mermaid
sequenceDiagram
    participant E as Engineer
    participant G as Git
    participant O as Objects
    participant I as Index and files
    participant R as Release ref
    participant P as CHERRY_PICK_HEAD
    E->>G: Run cherry-pick
    G->>R: Resolve the branch tip through HEAD
    G->>O: Read source parent, source commit, and release tip
    G->>I: Write merge result and any conflict stages
    G->>P: Record the source commit
    alt Clean, non-empty replay
        G->>O: Write the result tree and new commit
        G->>R: Advance release ref
    else Replay becomes empty
        G-->>E: Stop without committing by default
    else Conflict
        G-->>E: Stop for resolution
    end
```

1. **Engineer** asks **Git** to run `cherry-pick` with the accepted fix's commit ID. Git checks that the current state allows the operation.
2. **Git** resolves the release tip through `HEAD` and reads the three commit snapshots in **Objects**: the source parent, the source commit, and the release tip.
3. **Git** writes the merge result to **Index and files** and records the source commit in `CHERRY_PICK_HEAD`.
4. In **Clean, non-empty replay**, **Git** writes the result tree and a new commit whose parent is the previous release tip.
5. **Git** advances **Release ref** to the new commit. Because `HEAD` follows that ref, it now identifies the new release tip.
6. If the change is already present and the replay becomes empty, **Git** stops by default without making a commit.
7. In **Conflict**, the index can hold base, current, and incoming versions of a path, and a working file can contain conflict markers. Git returns control with `CHERRY_PICK_HEAD` already recorded. Stage the resolution before running `git cherry-pick --continue`.

A merge commit has more than one parent, so there isn't a single obvious base for the replay. `git cherry-pick -m <parent-number>` lets you select the parent against which Git measures the change. Don't guess a parent number to get past an error. If you only want a payment fix, the ordinary commit that introduced it is easier to inspect and backport.

### Stash: local snapshots, not a temporary branch

For a normal `git stash push` on a branch with commits, Git stores the tracked working-tree snapshot in a stash commit. Its first parent is the commit that was at `HEAD`; its second parent is a commit representing the saved index. When the stash includes untracked files, it has an additional parent containing those files. Recording the original base lets Git later distinguish the stashed edits from changes made since you saved them.

Git updates `refs/stash` when it creates a stash. The **reflog**, a local record of ref updates, lets `stash@{0}` name the newest entry, `stash@{1}` the next one, and so on. These are positions, not stable IDs. Git then clears the saved changes from the index and working tree as appropriate for the options you used. It doesn't advance the branch.

`git stash apply` combines the saved changes with the checkout you're using now. If the target has changed in the same place, applying can conflict. With `--index`, Git also tries to restore the saved staged state. If you don't care which edits were staged, omit that option. Unlike `apply`, `pop` removes the entry after a successful application; a conflict leaves the entry in the stash list.

### Bisect: narrow a commit graph with your test

A **commit graph** links commits to their parents. When you run `git bisect start v2.8.0 v2.7.3`, you identify the first argument as bad and the second as good. For the main search, Git considers commits reachable from the bad revision, excluding the good revision and its ancestors. This walkthrough assumes `v2.7.3` is an ancestor of `v2.8.0`. If the known-good commit is not an ancestor of the known-bad commit, Git may ask you to test a merge base before searching that range. If another test is needed, Git chooses a candidate intended to split the remaining possibilities and checks it out in detached `HEAD` state. If the labels already determine the first bad commit, Git reports it without checking out another revision. It doesn't move `main` or `release/2.8`.

After each test, a good result rules out that candidate and its ancestors. A bad result moves the bad boundary to that candidate. On a single line of history, this resembles looking up a name by repeatedly opening the middle of a sorted list. With merges, Git works on ancestry, not timestamps, and there isn't always one straight path between the endpoints.

`git bisect run` launches the command you provide for each candidate and waits for its exit status. The command, not Git, does the work of compiling Java and testing payment behavior. Git treats status `0` as good and `125` as a request to skip. Statuses `1` through `127` other than `125` normally mean bad. Status `126` or `127` can trigger a check on a known-good revision; if that check returns the same status, Git aborts the run instead of marking the candidate bad. A skipped revision close to the change can prevent Git from naming one definitive first bad commit.

### See It Yourself

Inspect the annotated tag's object, then resolve the commit it names. For a stash with untracked files, the `rev-list` command shows the stash commit and its parents. During a conflicted cherry-pick, the final two commands show the source commit and the unresolved index entries. Run them while the operation is paused, before you stage the resolution.

```bash
git cat-file -p refs/tags/v2.8.1
git rev-parse 'v2.8.1^{commit}'
git rev-list --parents -n 1 'stash@{0}'

git rev-parse CHERRY_PICK_HEAD
git ls-files -u
```

**Key points**
- An annotated release tag adds a tag object; it doesn't copy the source snapshot.
- Cherry-pick uses the source parent as the base and commits the result on the destination branch.
- Stash keeps local snapshots; its numbered entries are reflog positions.
- Bisect follows ancestry and relies on your test to classify revisions.

## Running a Bisect You Can Trust

Your **test oracle** is the rule that turns what you observe into a good or bad result. Here it is specific: submit the same payment request twice with the same request ID, then verify that the application asks the payment gateway to capture money only once. An HTTP success response alone is not enough. Both requests could succeed while the gateway receives two capture calls.

Pick a check that runs on revisions before and after the regression. For this example, assume `PaymentReplayTest` already exists in both tagged revisions and asserts the gateway call count. Use the same Java 25 environment, Maven settings, and test inputs throughout. If the test was added later, don't assume a revision passes just because Maven didn't run it.

```mermaid
flowchart TD
    C["Candidate commit"] --> P["Run payment check"]
    P --> G["One capture: good"]
    P --> B["Duplicate capture: bad"]
    P --> S["Cannot test: skip"]
    G --> N{"Another candidate to test?"}
    B --> N
    S --> N
    N -->|Yes| C
    N -->|No| R["Report a result or ambiguity"]
```

1. **Candidate commit** is a revision Git checks out within the search boundaries.
2. **Run payment check** builds that revision and tests the behavior using a repeatable request and payment gateway substitute.
3. **One capture: good** means the check ran and observed the intended behavior. Tell Git to exclude that candidate and its ancestors.
4. **Duplicate capture: bad** means the check ran and reproduced the regression. Tell Git to move the bad boundary to this revision.
5. **Cannot test: skip** means no reliable classification is possible, for example because this revision doesn't build in the investigation environment.
6. **Another candidate to test?** is where Git uses the good and bad labels to choose another candidate or finish the search. A skip avoids testing that candidate again without declaring its behavior good or bad.
7. **Report a result or ambiguity** is the end of the search: you either have a first bad commit under your test or a set of possibilities that the available evidence couldn't distinguish.

Use a **linked worktree**, a second checkout sharing the repository's object store, to keep the investigation away from your active files. Unlike the main checkout, this one can move freely between commits while you keep your hotfix or logging work open. In the example, `../orders-api-bisect` is a new directory.

```bash
git worktree add --detach ../orders-api-bisect v2.8.0
cd ../orders-api-bisect

./mvnw -Dtest=PaymentReplayTest clean test
git switch --detach v2.7.3
./mvnw -Dtest=PaymentReplayTest clean test

git bisect start v2.8.0 v2.7.3
```

If Git checks out a candidate, run the payment check on that checkout:

```bash
./mvnw -Dtest=PaymentReplayTest clean test
```

Read the endpoint results before starting the search. On `v2.8.0`, confirm the test reached the payment assertion and failed because it saw a duplicate capture. On `v2.7.3`, confirm it passed. If either observation doesn't match, correct the endpoints or the test before relying on bisect.

### Don't confuse a broken build with a broken payment

This is tempting, but it's wrong if Maven can fail for reasons unrelated to the payment regression. Git sees a process exit status, not the distinction between an assertion failure and a dependency download failure.

```bash
git bisect run ./mvnw -Dtest=PaymentReplayTest clean test # Unsafe here.
```

Label candidates manually until you have a runner that can distinguish good, bad, and untestable results. Run exactly one of these commands per candidate, then test the next checkout if Git selects one.

```bash
git bisect good # The test ran and observed one capture.
```

```bash
git bisect bad # The test ran and observed duplicate capture.
```

```bash
git bisect skip # This revision could not be tested reliably.
```

On a long history, automation is worth the effort once your runner can make those distinctions. Keep the runner outside the checkout if checking out an older commit would replace or remove it. Don't map every nonzero exit to `125` either: that hides real failures and can leave Git with several plausible commits. If a package repository is down for all candidates, stop and fix the environment instead of skipping most of the range.

Under incident pressure, a test that hits a shared database or payment sandbox can waste more time than the search saves. Concurrent runs can consume the same test data or hit service limits. Keep the check isolated and never point it at real payment credentials. `clean test` costs a rebuild on every candidate, but it avoids testing compiled classes left over from a different revision.

**Key points**
- Verify both endpoints with the same behavior check before starting bisect.
- Reserve a bad result for the regression you're investigating, not any build failure.
- Use an isolated checkout and test environment so candidate runs don't interfere with other work.

## What These Git Commands Are NOT

The safest way to use these commands is to know which guarantee each one does *not* provide. Git can name a source revision, replay a patch, save edits locally, and narrow a search. Your release, review, and investigation processes must supply the remaining guarantees.

```mermaid
flowchart LR
    T["Release tag"] --> A["Record the artifact digest"]
    C["Cherry-picked patch"] --> V["Verify on the target branch"]
    S["Local stash"] --> P["Publish durable work separately"]
```

1. **Release tag** names source. **Record the artifact digest** means keeping the content identifier of the built image or binary so you can verify what ran.
2. **Cherry-picked patch** is a change applied to a different snapshot. **Verify on the target branch** means checking that the older application still satisfies the payment rule and that its own tests pass.
3. **Local stash** records edits in this repository. **Publish durable work separately** means committing work on a branch and pushing it to an approved remote when it needs to survive the loss of this machine.

### A tag is not a deployment record

Don't reuse `v2.8.0` because you wish production had its fix. A forced update can leave two developers with different source revisions under the same release name. A tag also doesn't name the runtime configuration or prove which image was deployed.

```bash
git tag -f v2.8.0 HEAD # Wrong: moves an existing release name locally.
```

Publish `v2.8.1` for the corrected revision and record both the resolved commit ID and the artifact's digest in the release record. If the release wasn't deployed, say so in that record. Don't turn a source tag into a claim about the state of production.

### A cherry-pick is not proof of compatibility

A clean cherry-pick tells you Git could combine the files without asking you to resolve differences. It doesn't tell you that the release branch uses the same transaction boundary or the same database constraint as `main`. Read the resulting commit and run the payment check on the release revision before approving it.

Bisect has a similar evidentiary limit. The reported first bad commit is the transition Git inferred from your labels. The search treats ancestors of a good revision as good, so it can miss an earlier failure that was fixed before the behavior regressed again. That is a lead, not a complete explanation. A commit that starts calling a payment path twice may expose an older missing duplicate check. Inspect the change and test the relevant parent before deciding what to repair.

### A stash is not a backup

Stashes are local. A normal branch push won't publish them, and dropping an entry removes your easy way back to it. For work you need to share or keep beyond this task switch, create a normal commit on a work branch and push it according to team policy. Don't include secrets or incident data in either location.

For short-lived work, prefer `apply` over `pop` when you expect conflicts or need to verify the restored state. `apply` leaves the saved snapshot in place until you explicitly drop it.

```bash
git stash list
git stash show --include-untracked --stat "$WIP_STASH"
git stash apply --index "$WIP_STASH" # Keep the entry until you check the result.
git status --short
git diff
git diff --cached
```

Set `WIP_STASH` to the entry identified by the logging message in `git stash list`. Recheck the list immediately before you drop it, because new stashes can change the numbered positions.

**Key points**
- Keep published release tags fixed and record what artifact actually ran.
- A clean replay and a first bad commit are evidence, not explanations.
- Keep stashes short-lived and check restored work before dropping an entry.

## Putting It All Together

Treat the hotfix and the investigation as separate deliverables. The hotfix needs an approved change, passing release checks, and an unambiguous release name. The investigation needs a repeatable test, precise boundaries, and a record of why particular revisions were labeled good, bad, or untestable. Neither deliverable needs to include your unfinished logging work.

```mermaid
flowchart LR
    P["Identify deployed revision"] --> S["Set aside edits"]
    S --> F["Backport and verify fix"]
    F --> T["Publish new release tag"]
    T --> B["Bisect the regression"]
    B --> H["Save evidence and restore edits"]
```

1. **Identify deployed revision** starts with the deployment record and resolves `v2.8.0` to the exact source commit used for that release.
2. **Set aside edits** saves your logging changes and diagnostic notes locally, then confirms the checkout is ready for release work.
3. **Backport and verify fix** replays the accepted change onto `release/2.8` and runs the payment check against that branch.
4. **Publish new release tag** names the verified `v2.8.1` revision and associates the published artifact with it in the release record.
5. **Bisect the regression** searches between `v2.7.3` and `v2.8.0` in the linked worktree, using the same payment check at each candidate.
6. **Save evidence and restore edits** captures the bisect decisions, returns the investigation checkout to its starting state, and restores your unfinished work in the original checkout.

Before resetting bisect, save its log outside the investigation worktree. The log records the boundaries and classifications, so another engineer can see where a skip introduced uncertainty or replay the decisions later. Record the actual payment test and its environment in the incident notes too; the Git log doesn't contain either.

```bash
git bisect log > ../orders-api-payment-bisect.log &&
  git bisect reset
```

Back in the original checkout, switch to the branch where the logging work belongs. Check the stash list, apply the intended entry, and confirm that the tracked edits, staged changes, and untracked notes are present as expected. Drop only that entry after your check. If it conflicts, leave the stash in place while you resolve the working tree.

The release is now traceable to an exact revision, the backport has been tested where it runs, and the incident notes explain how you found the behavior change. You also get to resume the logging work without mixing it into either result.

**Key points**
- Keep release work, regression evidence, and unfinished edits separate.
- Save the bisect log before resetting the investigation checkout.
- Restore local work on the intended branch and verify it before dropping the stash.
