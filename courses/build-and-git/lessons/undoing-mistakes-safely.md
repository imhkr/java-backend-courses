# Undoing Mistakes Safely

Your team owns a Java checkout service. It normally retries a failed payment-provider call once. During a provider slowdown, someone raises that limit to five. If every attempt fails in a way that permits another retry, one checkout can now make six calls instead of two, putting more pressure on a provider that is already slow.

On your laptop, the change is still an edit in one Java file. You can replace that edit without touching anything your teammates have. But the same command might also discard a change you meant to keep, depending on which version of the file it copies back.

On the team's shared `main` branch, the situation is different. The retry change is already recorded, and another developer has since added checkout metrics. Moving `main` back to yesterday would remove the metrics from the branch tip as well as the retry change.

Instead, you add a correction that puts the retry limit back to one and keeps the metrics. The team can review exactly what changed, and the release pipeline can build a revision that contains both the correction and the metrics.

**Safe undo in Git means reversing the change you no longer want while preserving the local work and shared history that still matter.**

## Start With What You Need to Keep

Before choosing a command, ask: **Where is the unwanted change, and what would I lose by undoing it?** Git keeps three versions that can disagree. The *working tree* is the set of files you edit. The *index*, also called the staging area, holds the version you are preparing to commit. A *commit* records a project snapshot and, ordinarily, the ID of its predecessor, called its parent.

A *branch* is a named reference to a commit. Its current commit is called its *tip*. In the usual checkout, `HEAD` names your current branch, so when a command reads the commit at `HEAD`, it gets that branch's tip. A *remote* is another repository that your repository knows by name. A push sends Git objects to a remote and asks it to update one or more references.

For undo, treat history as shared once someone else may rely on it. `main` is an easy case, but a review branch can be shared too. If you cannot tell whether someone has built on a commit, prefer a correction that leaves the commit in place.

```mermaid
flowchart TD
    Q["Where is the unwanted change?"]
    Q -->|"Not committed"| F["Use git restore"]
    Q -->|"Committed and private"| P["Consider git reset"]
    Q -->|"Committed and shared or uncertain"| S["Use git revert"]
```

1. **Where is the unwanted change?** Check the working tree, the index, and recent commits before choosing what to change.
2. **Not committed → Use git restore.** Copy a known version into the working tree or index without moving the branch.
3. **Committed and private → Consider git reset.** Move the branch tip if nobody else needs its current history. Choose separately whether to keep the contents in the index and working tree.
4. **Committed and shared or uncertain → Use git revert.** Add a commit that reverses the unwanted change so existing commits remain available through the branch.

The checkout example uses `src/main/java/com/example/checkout/CheckoutRetryPolicy.java`. In this version, the caller asks whether it can retry after a retryable failure and passes the number of attempts already completed. After the first failure, a retry is allowed. After the second, it is not.

```java
package com.example.checkout;

public final class CheckoutRetryPolicy {
    private static final int MAX_RETRIES = 1;

    private CheckoutRetryPolicy() {
    }

    public static boolean canRetry(int attemptsCompleted) {
        return attemptsCompleted >= 1 && attemptsCompleted <= MAX_RETRIES;
    }
}
```

Start with these read-only commands from the repository root. A *diff* is a comparison between two versions. Read both diffs: the first shows what you edited but haven't staged, and the second shows what you staged but haven't committed.

```bash
file=src/main/java/com/example/checkout/CheckoutRetryPolicy.java
git status --short --branch
git diff -- "$file"
git diff --staged -- "$file"
git log -5 --oneline --decorate
```

The `--` separates options and revision arguments from file paths. `git status` also reports untracked files, which are files Git isn't recording yet. Neither diff is a backup of those files. If the two diffs show nothing for the policy but the file is wrong, look at its commit history rather than trying to restore an edit that isn't there.

**Key points**
- Inspect the working tree and index separately; either can contain the version you want.
- Use `restore` for file contents, `reset` for a private branch tip, and `revert` for a shared correction.
- Treat a commit as shared if you cannot establish that it is private.

## Undo Private Changes Without Losing Work

### Restore the version you actually want

Suppose `HEAD` contains the original limit of one. You change it to two and run `git add`, which copies that version into the index. Then you edit the file again, raising the limit to five without staging it. There are now three different versions of the same line.

```mermaid
flowchart TD
    H["HEAD: 1 retry"] -->|"restore with --staged"| I["Index: 2 retries"]
    I -->|"plain restore (no --source or --staged)"| W["Working tree: 5 retries"]
```

1. **Starting versions:** `HEAD: 1 retry` is committed, `Index: 2 retries` is staged, and `Working tree: 5 retries` is what you are editing. The arrows describe separate choices, not commands to run in order.
2. **HEAD: 1 retry → Index: 2 retries.** With `--staged` alone, `restore` copies the one-retry version from `HEAD` into the index. The file you are editing still says five.
3. **Index: 2 retries → Working tree: 5 retries.** From the original starting versions, plain `restore` copies the two-retry version from the index into the file. The index stays at two.

If your goal is to **keep the five-retry edit but take it out of the next commit**, plain `restore` is the wrong command. Choose one of these alternatives; both assume the original three-way setup.

```bash
# Wrong for unstaging: replaces the working file with the staged version.
git restore -- "$file"
```

```bash
# Right for unstaging: resets the index entry and keeps the working file.
git restore --staged -- "$file"
```

If your goal is instead to go back to the committed version in both places, name the source and both destinations. Run the two diffs first. This command discards both sets of changes for that path.

```bash
git restore --source=HEAD --staged --worktree -- "$file"
```

Keeping the command scoped to one file matters. A broad path such as `.` can discard an unrelated change under the current directory. Even a one-file restore can lose hours of edits if that file contains work you haven't recorded. If you want a copy of those edits, save it outside the checkout before restoring.

### Move a private commit while keeping its changes

Now suppose you committed the five-retry experiment on `retry-experiment` and never shared it. You want to remove the commit from that branch so you can edit the change and commit it again. Start with a clean checkout for this exercise, meaning no uncommitted changes in the index or working tree. Create a second branch name at the old tip before moving the first one.

```bash
git switch retry-experiment
git status --short
git log -2 --oneline
```

If `git status --short` lists changes, stop and decide how to save them first. The rescue branch in the next block names a commit; it does not save uncommitted changes.

```bash
git branch rescue/retry-experiment HEAD &&
  git reset --soft HEAD~1 &&
  git diff --staged -- "$file"
```

`HEAD~1` means one step back along the first parent of the current commit. With `--soft`, Git moves the current branch but leaves the index and working tree alone. Because you started clean, the removed commit's change now appears staged against the new tip.

If you want to review and stage that change again, use `git reset --mixed HEAD~1` **instead of** the soft reset. A mixed reset moves the branch and replaces the index with the target commit's version, but leaves the working files alone. Do not run the two resets one after the other: after the first reset, `HEAD~1` refers to a different commit.

```bash
# Wrong if you want to keep the edits: also replaces tracked working files.
git reset --hard HEAD~1
```

A hard reset is for deliberately making the index and tracked working files match the target commit. It can also overwrite untracked files that are in the way. A rescue branch protects the old committed snapshot, not every file on disk. If all you want is to revise a private commit, a soft or mixed reset does less and gives you more to inspect before committing again.

**Key points**
- Plain `restore` copies from the index; `restore --staged` alone copies from `HEAD` to the index.
- Soft reset keeps the index and files; mixed reset replaces the index; hard reset also replaces tracked working files.
- A rescue branch preserves commits, not unsaved edits.

## Under the Hood

Consider three ordinary commits. `A` records one retry. Its child `B` raises the limit to five. A later commit, `C`, adds checkout metrics. You are at `C` and want to reverse `B`. The command is `git revert --no-edit "$bad_commit"`, where `bad_commit` contains the object ID of `B`. `--no-edit` uses the generated commit message without opening an editor.

Git stores snapshots as *objects*, records addressed by IDs computed from their type and contents. A *blob* stores file contents. A *tree* stores directory entries, including names, modes, and IDs for blobs or nested trees. A commit object names a root tree and its parent commits. Creating a new commit does not modify the contents of the old ones.

The key is that Git does not restore the entire snapshot at `A`. It performs a *three-way merge*, which compares two versions against a base to combine their changes. For this revert, the base is `B`, your current version is `C`, and the other version is `A`. Using `B` as the base turns the comparison from `B` to `A` into the reversal you asked for.

```mermaid
sequenceDiagram
    participant D as Dev
    participant G as Git
    participant R as Refs
    participant O as Store
    participant W as Checkout
    D->>G: Revert B
    G->>R: Resolve HEAD
    R-->>G: Tip C
    G->>O: Read trees for B, A, C
    O-->>G: Return three snapshots
    G->>G: Merge inverse change into C
    G->>O: Write merge-result objects as needed
    G->>W: Update files and index
    alt Clean result with a change
        G->>O: Record commit D with the result tree
        G->>R: Advance branch to D
    else Conflict
        G->>R: Record REVERT_HEAD
    end
```

1. **Dev → Git:** Dev runs the revert and names `B`. Git checks the checkout state; for the ordinary revert shown here, start with a clean checkout.
2. **Git → Refs → Git:** Git resolves `HEAD` through the current branch reference. Refs gives Git the tip `C`, the snapshot onto which the correction must go.
3. **Git → Store → Git:** Git reads `B`, follows its parent to `A`, and reads `C`. Store supplies the trees for all three. These snapshots let Git tell the unwanted change apart from later work.
4. **Git → Git:** Git compares `B` with `A` to find what needs reversing and `B` with `C` to account for subsequent edits. An independent metrics change survives because the inverse retry change does not override it.
5. **Git → Store → Checkout:** The merge machinery writes result objects as needed, then updates the affected files and index. A resolved file that remains tracked has an ordinary index entry. A conflicted path has entries for the available versions, with conflict markers in the file for a typical text conflict.
6. **Clean result with a change → Store → Refs:** Git records a new commit `D` that names the result tree and has `C` as its parent. Then it advances the checked-out branch to `D`. `B` is still in the branch's history.
7. **Conflict → Refs:** Git records `REVERT_HEAD` to identify the commit being reversed and stops for a decision. It has not created `D` or advanced the branch.

The `git revert` built-in uses Git's *sequencer*, the code that coordinates operations that apply or reverse commits. `sequencer_pick_revisions` drives the operation, and `do_pick_commit` works out which trees to compare. For a revert, it uses the selected commit as the base and its parent as the other side. The default merge machinery, `ort`, computes the result. Git does not need to generate a text patch and feed it to another command to perform this reversal.

In the index, a normal staged entry has *stage* number `0`. A stage is a slot for a version of a path. For an ordinary content conflict on the same unrenamed path, stage `1` holds the base from `B`, stage `2` holds your current version from `C`, and stage `3` holds the parent version from `A`. Other conflicts, such as deletion on one side, can lack one of those entries. In this revert, choosing the entire stage `3` file means taking the old parent version, not taking only the reverse of the retry edit.

Nothing gets built at checkout-service startup for this operation. The commits and initial index already exist on disk. The three-way comparison and result are computed when you invoke Git, in a foreground command from your shell. No Java application thread or remote Git server needs to participate. Git uses a lock when writing the index, but that does not make the index, working files, and branch tip a single transaction. If the operation stops after changing files but before recording a commit, inspect `git status` rather than assuming nothing happened.

### See It Yourself

After a successful revert of a single-parent commit, run these commands while `HEAD` is still the new revert commit. Use the full object ID of the original bad commit for `bad_commit`. `git cat-file -p` prints the stored object in a readable form.

```bash
git cat-file -p "$bad_commit"
git diff "${bad_commit}^" "$bad_commit" -- "$file"

git cat-file -p HEAD
git diff HEAD^ HEAD -- "$file"

git ls-tree -r HEAD -- "$file"
git ls-files --stage -- "$file"
git reflog -3
```

Compare the `parent` lines. The first commit names `A`; the second names `C`, not `A` or `B`. The two diffs should show opposite changes to the retry limit in this example. `git ls-tree` shows the blob recorded in the new commit; `git ls-files --stage` shows the blob staged in the index. In a clean checkout after the revert, those IDs match for the file. The *reflog*, Git's local record of reference movements when logging is enabled, shows the checkout advancing to the new commit.

**Key points**
- Revert uses the unwanted commit as the merge base and its parent as the other side.
- The new commit's parent is your current tip, not the parent of the commit you reverted.
- On conflict, inspect the index and working files; the branch has not advanced.

## Revert Shared Commits in Production

Start from the latest shared history you have fetched, not from your old local `main`. `git fetch origin` downloads objects and updates remote-tracking references such as `origin/main`. A *remote-tracking reference* is your local record of a remote branch's tip; it is not a live view of the server. A *repair branch* gives you a place to record and test the correction before proposing it for `main`.

```mermaid
flowchart TD
    A["Repair branch"] --> B["Try revert"]
    B -->|"Creates a revert commit"| D["Review and test"]
    B -->|"Conflict"| C["Resolve or abort"]
    B -->|"No net change"| E
    C -->|"Continue"| D
    C -->|"Abort"| E["Stop and investigate"]
    D -->|"Pass"| F["Merge and deploy"]
    D -->|"Fail"| E
```

1. **Repair branch → Try revert.** Start the branch at the fetched shared tip and reverse the specific commit you have inspected.
2. **Creates a revert commit → Review and test.** Git combined the edits, but you still need to check application behavior. **No net change → Stop and investigate.** If Git reports nothing to commit, verify whether the correction is already present before proceeding.
3. **Conflict → Resolve or abort.** A later edit overlaps the reversal or otherwise prevents Git from choosing a result. Decide what the file should say now.
4. **Continue → Review and test.** Stage the resolved files and finish the revert, then review the resulting commit as you would a clean reversal.
5. **Abort → Stop and investigate.** If you cannot identify a safe resolution, end the operation and reassess rather than guessing.
6. **Pass → Merge and deploy; Fail → Stop and investigate.** Passing review and tests lets the correction enter the release process. A failure means the current correction is not ready to ship.

From a clean checkout, find the commit on the fetched branch. Paste the full ID when prompted. Inspect the whole commit, not only the policy file: reverting it can also reverse changes to tests, configuration, or other Java classes.

```bash
git fetch origin
git log --oneline origin/main -- "$file"
printf '%s\n' 'Enter the full object ID of the bad commit:'
IFS= read -r bad_commit
git show "$bad_commit"
```

For the single-purpose, single-parent retry commit in this lesson, create the repair branch and attempt the revert. Run the review and push commands only after the revert succeeds.

```bash
git switch --create undo/checkout-retries origin/main &&
  git revert --no-edit "$bad_commit"
```

### Resolve the intended behavior, not a side

On conflict, inspect the operation and the affected path. For a text conflict, open the file and read both versions. Set the retry limit to one while preserving later changes the service still needs.

```bash
git status
git ls-files --unmerged -- "$file"
git diff -- "$file"
```

```bash
# Wrong if later edits to this file must survive: takes the old whole file.
git restore --theirs --worktree -- "$file"
```

Instead, edit the file to combine the intended changes. Stage it only when the conflict markers are gone and the result makes sense. If more than one file conflicts, resolve and stage each before continuing.

```bash
git add -- "$file"  # Records the resolution you chose.
git revert --continue
```

If you are still in a conflicted revert and decide not to proceed, run `git revert --abort` instead. With the clean starting state used here, it returns you to the pre-revert state and discards any resolution work done during that attempt.

### Check the scope before shipping

Do not revert a whole commit if only part of it was a mistake. If `B` also added a provider safeguard you still need, edit just the retry limit and make a normal correction commit. Git can calculate the inverse of a commit, but it cannot decide which changes the business needs to keep.

A *merge commit* has multiple parents, so reverting it requires identifying the parent to treat as the baseline. Git calls this the *mainline*. If `merge_commit` holds the merge's ID, these commands inspect the parents and compare the merge to parent 1. Run the last command only after verifying that parent 1 is the intended baseline.

```bash
git show --no-patch --format=%P "$merge_commit"
git diff "${merge_commit}^1" "$merge_commit"
git revert -m 1 "$merge_commit"  # Only if parent 1 is the intended baseline.
```

A merge revert reverses the changes relative to that parent; it does not undo the merge's parent links. Merging the same branch again will not, by itself, restore the reverted changes from commits Git already considers merged.

For the ordinary checkout fix, inspect the complete correction, run the Maven tests, and push the repair branch for review. Use a regular push. If the shared base moves, check the correction against the new base before releasing it.

```bash
git show --stat HEAD
git diff origin/main HEAD
mvn test && git push -u origin undo/checkout-retries
```

The correction does not affect running instances until they receive a build that contains it. During a gradual rollout, old instances can still send up to six attempts per checkout. If you deploy an earlier build first to reduce load, check that it can run against the current database schema and configuration. Keep the Git correction too, so the next normal release does not bring the higher limit back.

**Key points**
- Inspect the entire target commit and build the correction on the fetched shared tip.
- Resolve a conflict by preserving the required behavior, not by choosing an entire side.
- Leave history intact and verify the correction against the version that will actually run.

## What Safe Undo Is NOT

```mermaid
flowchart TD
    Q["What are you trying to recover?"]
    Q -->|"An old committed snapshot"| R["Find a local reference movement"]
    Q -->|"Correct behavior on a shared branch"| B["Add a correction commit"]
    Q -->|"Control of an exposed credential"| S["Revoke or rotate the credential"]
```

1. **What are you trying to recover?** Name the outcome first. Finding an old snapshot, correcting shared code, and containing a leak are different jobs.
2. **An old committed snapshot → Find a local reference movement.** A reflog can tell you where a reference pointed before a reset. It cannot tell you what an unsaved file contained.
3. **Correct behavior on a shared branch → Add a correction commit.** Keep the commits other developers may depend on while fixing the contents of the branch.
4. **Control of an exposed credential → Revoke or rotate the credential.** Invalidate the exposed value or replace it with a new one. Changing a file in Git cannot do that.

### A backup of unsaved edits

If you reset your branch and forgot to create a rescue branch, use the reflog to find the old tip. `git reflog show HEAD` is useful for finding recent movements in the current checkout, even if you no longer know which branch you were on.

```bash
git reflog show --date=iso HEAD
printf '%s\n' 'Enter the object ID of the old tip:'
IFS= read -r lost_tip
git show --stat "$lost_tip"
```

After confirming the commit, give it a name. Creating a branch without switching to it lets you inspect the rescued history without replacing your current files.

```bash
git branch rescue/found-retries "$lost_tip"
```

Reflogs are local. Their entries can expire, and Git's cleanup can eventually remove objects no longer kept by a reference or other retention mechanism. If an edit was never recorded in a commit, a reflog entry does not recover that edit. Check editor history or your filesystem backup instead.

### A reason to rewrite a shared branch

To *rewrite* a branch is to move its tip so that commits previously in its history are no longer reachable from the new tip. Resetting `main` to `A` and forcing that update to the remote would remove both `B` and `C` from `main`'s history. Developers who already fetched `C` would keep their local copies and now have to reconcile their work with a branch that moved backwards.

A force push with a lease can check an expected remote tip before replacing it. That protects against some concurrent updates; it does not check whether another developer has based work on the commits you intend to remove. A normal revert is the better fit when the team needs a reviewable correction and continuity of history.

### A way to erase leaked data

If a commit includes a production credential, a revert can remove it from the latest file but leaves it readable in the original commit. Copies may also exist in other clones, build logs, or release artifacts. Revoking or rotating the credential is the first action that addresses the exposure. Follow your team's incident process for assessing use of the credential and deciding whether repository cleanup is needed.

**Key points**
- Use the reflog to find old commit IDs, then create a rescue branch before replacing anything.
- A push lease checks a reference, not whether someone relies on the old history.
- Reverting a secret does not invalidate it or remove historical copies.

## Putting It All Together

The incident is not simply “make the repository look like yesterday.” The team needs yesterday's retry limit, today's metrics, and a release that proves both are present. On the repair branch, the history makes that outcome visible.

```mermaid
flowchart TD
    A["A: One retry"] --> B["B: Five retries"]
    B --> C["C: Checkout metrics"]
    C --> D["D: Revert B and keep metrics"]
```

1. **A: One retry** is the known-good behavior. It defines what the corrected policy should do.
2. **A → B: Five retries.** `B` names `A` as its parent and raises the limit. That is the change to reverse.
3. **B → C: Checkout metrics.** `C` names `B` as its parent and adds metrics worth keeping. Moving the branch to `A` would lose both changes from its tip.
4. **C → D: Revert B and keep metrics.** `D` names `C` as its parent. Its tree restores the policy without removing the metrics. The repair branch can now be reviewed without rewriting `main`.

Write the intended behavior into a focused test. In the example Maven project, which already has JUnit Jupiter on its test classpath, `src/test/java/com/example/checkout/CheckoutRetryPolicyTest.java` tests the boundary rather than reading the private constant. It should pass with the corrected policy and fail with the five-retry version.

```java
package com.example.checkout;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class CheckoutRetryPolicyTest {
    @Test
    void allowsOneRetryAfterTheInitialAttempt() {
        assertTrue(CheckoutRetryPolicy.canRetry(1));
        assertFalse(CheckoutRetryPolicy.canRetry(2));
    }
}
```

```bash
mvn -Dtest=CheckoutRetryPolicyTest test
git diff HEAD^ HEAD -- "$file"
```

Run that diff while `HEAD` is the revert commit on the repair branch. The test checks the policy; it does not prove that the payment caller obeys it. At the caller boundary, verify that a provider that keeps returning a retryable failure gets at most two calls per checkout, and that the checkout metrics still record the failure.

After review and merge, deploy the build that contains the correction. Check the revision reported by the running service and watch provider attempts per checkout alongside timeout rates as the rollout progresses. A green Git operation shows that you recorded a correction. The running revision and its behavior show that the incident fix reached production.

**Key points**
- Undo only the unwanted change; preserve later work that the service still needs.
- Verify both the resulting diff and the behavior the application depends on.
- The production fix is complete when the corrected build is running and its behavior is confirmed.
