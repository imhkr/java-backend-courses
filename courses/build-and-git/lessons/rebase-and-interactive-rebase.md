# Rebase and Interactive Rebase

You open a pull request for a Java checkout service. Your branch adds an order reference to each receipt. While you work, `main` changes the same receipt method. You want to keep both changes and review your feature against the code it will actually ship with.

Your branch has three commits: one adds the reference, one corrects its label, and one updates the test. A merge would bring in `main` without replacing those commits. That is useful when teammates already depend on your branch. But nobody else is building on this one, and the label correction only makes sense alongside the commit that introduced it.

You move your work onto the new `main`, then fold the label correction into the first commit. The pull request now shows two steps: add the reference, then verify it. Both steps use the receipt format that `main` introduced.

That cleanup has a cost. The replacement commits have new IDs, and the old branch tip is no longer the tip you publish. If someone else has based work on the old commits, a tidier review can turn into extra work for them.

**A rebase reapplies a branch’s changes on a different starting commit, usually creating replacement commits; an interactive rebase also lets you choose which changes to replay, reorder, edit, combine, or omit.**

## Choose What Should Move

A commit records a snapshot of tracked files, the ID of its parent commit or commits, and metadata such as its message. A branch is a named reference to a commit. The commit the branch currently names is its *tip*. Rebasing moves the branch to a replacement tip; it does not change the old commit objects.

Suppose `feature/receipt-reference` and `main` last shared commit `A`. That shared ancestor is their *merge base* in this example. Your branch adds `R1`, `R2`, and `R3`. Meanwhile, `main` adds `M`, which changes the receipt’s prefix from `Receipt` to `Order`. After rebasing, you want your three changes on top of `M`, not a copy of the old receipt code layered over it.

```mermaid
flowchart LR
    A["A: shared ancestor"] --> M["M: main tip"]
    A --> R1["R1: add reference"]
    R1 --> R2["R2: correct label"]
    R2 --> R3["R3: update test"]
    M --> N1["R1 new: add reference"]
    N1 --> N2["R2 new: correct label"]
    N2 --> N3["R3 new: feature tip"]
```

1. `A: shared ancestor` is the snapshot both lines of work started from.
2. The arrow from `A` to `M: main tip` shows how `main` advanced while you worked.
3. The arrows from `A` through `R1: add reference`, `R2: correct label`, and `R3: update test` show the original feature history in parent-to-child order. Before the rebase, the feature branch names `R3`.
4. The arrow from `M` to `R1 new: add reference` shows the first replacement commit. Its parent is `M`, so its snapshot must account for the new prefix.
5. `R2 new: correct label` builds on the replacement `R1`. `R3 new: feature tip` then updates the test, and the feature branch moves to that last commit. The original chain is shown for comparison; `main` stays at `M`.

Use `git fetch` to update your local view of the server before choosing a base. `origin/main` is a *remote-tracking reference*: it records the tip of the remote branch as observed by your local Git, not a live reading of the server. Here, `origin` is the configured name of the remote.

Start with a clean *working tree*, the checked-out files, and a clean *index*, the staged snapshot Git uses to prepare the next commit. Unrelated edits make it harder to tell what a replay changed or what belongs in a conflict resolution.

```bash
git switch feature/receipt-reference
git status --short
git fetch origin
git log --oneline --graph --decorate origin/main HEAD
git log --oneline origin/main..HEAD
git rebase origin/main
```

`HEAD` names your current checkout. The range `origin/main..HEAD` lists commits reachable from `HEAD` but not from `origin/main`. It is a useful preview, not a guarantee that every listed commit produces a replacement: Git can recognize a change already present upstream. Here, *upstream* means the history you are rebasing against.

The last command is appropriate when you own the feature history. If a teammate has already branched from `R3`, talk to them before rewriting it. An ordinary merge can incorporate `M` while keeping `R1`, `R2`, and `R3` as the same commits.

**Key points**
- Rebase moves a branch reference to replacement history; it does not edit old commits.
- Fetch first so you can choose a base from the remote history you actually observed.
- Decide who depends on the current commit IDs before rewriting them.

## Edit the Replay Plan

Once your feature sits on the fetched `main`, run `git rebase -i origin/main` to clean up the commits above it. The `-i` flag opens a *todo list*: an ordered set of replay instructions. Git presents commits oldest first, because each replayed change can depend on the result of the preceding one.

Suppose the receipt formatter now looks like this. In the story, the first feature commit used `Ref`, the second changed it to `Reference`, and `main` supplied the `Order` prefix.

```java
package com.example.checkout;

public final class ReceiptFormatter {

    public String format(String orderNumber, String reference) {
        return "Order " + orderNumber + " | Reference: " + reference;
    }
}
```

The initial todo list uses `pick` to keep each change as its own step. The IDs here are abbreviated examples; use the IDs Git writes in your editor.

```text
pick a12b340 Add order reference to receipt
pick b23c451 Correct receipt reference label
pick c34d562 Assert receipt reference in test
```

The label correction is not a separate decision reviewers need to understand. Change its instruction to `fixup`. This combines its changes into the preceding commit and discards the correction’s commit message. Use `reword` on the test commit if you want to change only its message.

```text
pick a12b340 Add order reference to receipt
fixup b23c451 Correct receipt reference label
reword c34d562 Assert receipt reference in test
```

```mermaid
flowchart TD
    P["pick: add reference"] --> F["fixup: correct label"]
    F --> C["Commit: add reference with final label"]
    C --> R["reword: verify reference"]
    R --> T["Commit: verify receipt format"]
```

1. `pick: add reference` applies the first feature change to the selected base.
2. `fixup: correct label` applies the correction next, while the formatter still has the label it expects to change.
3. `Commit: add reference with final label` contains both edits and keeps the first commit’s message. There is no standalone label correction in the final history.
4. `reword: verify reference` applies the test change and opens an editor for its commit message. It does not ask you to edit the test.
5. `Commit: verify receipt format` keeps the replayed test snapshot with the message you saved. It is based on the combined feature commit.

Use `squash` instead of `fixup` when both commit messages contain reasoning worth keeping: Git opens an editor so you can write one message for the combined result. Use `drop` when you intend to omit a change altogether, not merely hide its message. A later commit that depends on a dropped change may conflict, fail to compile, or pass while no longer testing what you intended.

Reordering means changing the order in which Git applies changes. This todo is wrong for the receipt example: the correction expects the first commit to have introduced the label it edits.

```text
pick b23c451 Correct receipt reference label
pick a12b340 Add order reference to receipt
pick c34d562 Assert receipt reference in test
```

Keep dependent changes in their original order or combine them. Move a commit earlier only when it makes sense against the snapshot at that point. A test can be independent of a documentation edit, for example, but the receipt test depends on the formatter’s new method signature.

Use `edit` when you want Git to apply a commit and pause so you can change its contents. For instance, suppose the feature commit contains the formatter plus a scratch file that should stay local. Mark it `edit` in the todo. At the stop, remove the scratch file from the index while keeping the working copy, amend the commit, and continue. In this example, `notes/receipt-scratch.txt` is a file introduced by that commit.

```bash
git rm --cached -- notes/receipt-scratch.txt  # Keep the working copy.
git commit --amend --no-edit
git rebase --continue
```

An amended commit is another replacement, not a modification to an existing object. Check `git status` after amending; the scratch file is now untracked and could be staged again by a broad add. If that local file gets in the way of a later replay, move it out of the working tree.

A tidy tip is not enough if your team reviews or tests commits one by one. Interactive rebase can run a command after each resulting commit. In a Maven project, use this only when each commit is supposed to pass the test suite on its own:

```bash
git rebase -i --exec 'mvn -q test' origin/main
```

With `--autosquash`, Git inserts the `exec` check at the end of each `fixup` or `squash` series. If you create a group by editing the todo manually, move the check to the end of the group and remove any redundant checks within it. A nonzero exit stops the rebase so you can inspect the failing commit. Running the whole suite at each step costs time; use a focused Maven test target during iteration and run the broader suite on the final branch. If `main` changes at the same time, these checks still cover only the snapshots you built locally.

**Key points**
- Read the todo list top to bottom as a dependency order.
- `fixup` combines changes and discards the fixup message; `squash` lets you write a combined message.
- `edit` pauses after applying a commit; `drop` omits its change.
- Test the intermediate snapshots when they are meant to stand on their own.

## Under the Hood

Focus on the ordinary merge-backend rebase with a linear feature branch. A *backend* is the implementation Git uses to replay commits. The merge backend is the default for ordinary rebase, and it is the one used for interactive replay. The command runs in your local Git process. It does not ask the remote to replay anything and does not need a background service to finish after you close the terminal.

When you type `git rebase -i origin/main`, Git resolves `origin/main` and records the starting feature branch and its tip. In this example, the same commit serves as the upstream boundary and the new base. Those roles can differ, but here one argument answers both questions: which line of history is upstream, and where should the replacements start?

Git walks the commit graph to work out the candidates. A commit graph is the set of commits connected by parent IDs. With a linear feature branch, the candidate changes can be scheduled in parent-first order. Git’s *sequencer*, the machinery that runs a series of commit operations, uses an ordered todo list. Interactive mode lets you edit that list before replay. A feature commit with a clean *cherry-pick equivalent*, meaning an upstream commit that introduced an equivalent patch, can be omitted during selection even when the two commit IDs are different. Comparing patches answers a different question from comparing IDs.

```mermaid
sequenceDiagram
    participant Dev
    participant Git
    participant Seq as Sequencer
    participant Local
    Dev->>Git: Run rebase
    Git->>Local: Read refs and commits
    Git->>Seq: Prepare replay plan
    Seq->>Dev: Open todo editor
    Dev->>Seq: Save todo
    Seq->>Local: Check out new base
    loop For each todo instruction
        opt Instruction requires a replay merge
        Seq->>Local: Read three snapshots
        alt Merge succeeds
            Seq->>Local: Update index and working tree
            Seq->>Local: Record commit if replay keeps the result
        else Merge conflicts
            Seq->>Local: Save conflict and state
            Seq-->>Dev: Stop for resolution
            Dev->>Local: Edit and stage files
            Dev->>Git: Continue rebase
            Git->>Seq: Resume saved plan
            Seq->>Local: Check staged resolution and commit if appropriate
        end
        end
    end
    Seq->>Local: Move branch to final tip
    Git-->>Dev: Report completion
```

1. `Dev` runs the rebase in `Git`. `Git` reads refs, meaning named references, and commit objects from `Local`, the local repository plus its index and working tree.
2. `Git` prepares the replay plan with `Sequencer`. `Sequencer` opens the interactive todo for `Dev`, who saves the list. Ordinary noninteractive rebases do not need this editor exchange.
3. `Sequencer` checks out the new base in `Local`. During a replay like this one, `HEAD` is detached: it points directly at a commit instead of naming the feature branch. That gives Git a place to build replacement history before moving the branch.
4. When replay requires a three-way merge, `Sequencer` reads three snapshots from `Local`: the original commit’s parent, the current replay tip, and the original commit being replayed. The original parent tells Git what that commit changed; the replay tip tells it what those changes must fit into. A `pick` can reuse the original commit without merging when `HEAD` is already at its parent.
5. If the merge succeeds, `Sequencer` updates the index and working tree in `Local`. A `pick` that produces a nonempty change normally creates a commit; a `fixup` folds its change into the preceding commit. If a replay becomes empty, Git can stop, keep the empty commit, or drop it, depending on the rebase mode and options.
6. If the merge conflicts, `Sequencer` saves the unresolved index and replay state in `Local` and stops. `Dev` edits and stages files, then invokes a new `Git` process with `git rebase --continue`. `Git` hands control back to `Sequencer`, which reads the saved state and checks the index. If the staged resolution leaves no change to commit, Git can require you to skip the step or explicitly create an empty commit before continuing.
7. After the plan finishes, `Sequencer` moves the feature branch in `Local` to the final tip and restores `HEAD` to that branch. `Git` reports completion to `Dev`. No remote reference has moved.

The snapshot comparison is a *three-way merge*: it compares two versions against their common starting content for that operation. For a replay of `R1`, the three inputs are `R1`’s original parent `A`, the new tip `M`, and `R1`. The merge backend uses Git’s `ort` merge strategy by default. This differs from taking `R1`’s full file and copying it over `M`; copying it could erase the `Order` prefix even if Git could have merged the edits cleanly.

The index is normally a path-to-content record of the next snapshot. For an unresolved path it can hold multiple entries called *stages*: stage 1 is the base, stage 2 is the current replay side, and stage 3 is the incoming commit’s side. Not every conflict has all three; a file may be absent on one side. The conflict markers in the working file are there for you to edit. The unresolved index entries are what Git uses to tell whether you have staged a resolution.

This is why `ours` and `theirs` often surprise people during rebase. At the first stop, `ours` is the replay so far, which starts at `M`; `theirs` is the feature commit being reapplied. Choosing the full feature-side file for the receipt would bring back `Receipt` if that was still the prefix on that side. Resolve the code you want, not the side whose name sounds like your branch.

When Git creates a replacement commit, it prepares a tree object from the index. A *tree object* records directory entries and points to file contents or other trees. The commit object then points to that tree and records the current replay tip as its parent. Git derives the commit ID from the commit object’s contents, so a different parent is sufficient to change the ID even when the file contents and message are unchanged. If there is no actual rewrite to do, a rebase can instead leave history unchanged or move a branch forward without creating replacements.

Conflict stops are durable local state, not suspended threads. In the merge backend, the rebase state directory is `rebase-merge` inside the repository’s Git directory. It holds the todo and enough bookkeeping to resume. Do not edit that directory to recover a rebase. Use the rebase commands so Git can keep the index, working tree, and refs consistent.

### See It Yourself

Rebase a disposable branch when you have a base change and a feature change that edit the same line. If it stops on `ReceiptFormatter.java`, inspect the commit and the index before touching the conflict:

```bash
git status
git rebase --show-current-patch
git rev-parse --git-path rebase-merge/git-rebase-todo
git ls-files -u -- src/main/java/com/example/checkout/ReceiptFormatter.java
git show :1:src/main/java/com/example/checkout/ReceiptFormatter.java
git show :2:src/main/java/com/example/checkout/ReceiptFormatter.java
git show :3:src/main/java/com/example/checkout/ReceiptFormatter.java
```

`git rebase --show-current-patch` shows the replayed change, not the resolution you should choose. `git ls-files -u` lists unresolved entries and their stage numbers. The three `git show` commands read the corresponding contents from the index for a conflict in which all three stages exist. Compare stage 2’s prefix with stage 3’s reference before writing the combined result. Once you stage that result, the separate unresolved entries for the path are gone.

**Key points**
- The sequencer builds replacement history locally and moves the branch when replay finishes.
- A replay merge uses the original parent, the current replay tip, and the original commit.
- `ours` is the replay so far; `theirs` is the feature commit being reapplied.
- A conflict stops the process and leaves enough local state for a new command to resume it.

## Protect the Work You Publish

The important failure is not a conflict that stops Git. It is a resolution that looks plausible and quietly drops behavior. Suppose `main` requires the `Order` prefix and the feature requires the `Reference` field. Taking one whole side chooses one requirement, not both. Even when a merge completes without a conflict, a changed method contract can still break callers in another file.

```mermaid
flowchart TD
    S["Rebase stops"] --> I["Inspect patch and index"]
    I --> R["Resolve and stage"]
    R --> C["Continue replay"]
    I --> A["Abort to original branch"]
    C -->|Another conflict| I
    C -->|Replay completes| V["Compare and test"]
    V --> P["Publish with lease"]
    P -->|Push succeeds| D["Published"]
    P -->|Lease mismatch| X["Lease rejected: coordinate"]
```

1. `Rebase stops` means Git could not finish a replay step on its own. The feature branch has not been moved to a completed replacement tip.
2. `Inspect patch and index` identifies the change being replayed and the sides Git could not combine. For the receipt, the two requirements are visible there.
3. `Resolve and stage` records the intended contents for this step. When replaying `R1`, keep `Order` from `main` and `Ref` from `R1`; `R2` changes `Ref` to `Reference`. Stage the named file so you do not include unrelated edits.
4. `Continue replay` tells Git to use that resolution and process the remaining todo items. If another commit conflicts, return to `Inspect patch and index`. Move to `Compare and test` only after the replay finishes.
5. `Abort to original branch` is the alternative when the base is wrong or you cannot validate a resolution. During an active rebase, abort restores the starting checkout and discards the in-progress replay and its resolutions.
6. `Compare and test` checks the finished branch before anyone else depends on it. Compare the change series as well as running the Java tests.
7. `Publish with lease` updates an already-published personal feature branch only if the server still holds the tip you expect. It is appropriate only where your team and server allow history rewrites.
8. `Lease rejected: coordinate` means the update must not proceed as submitted. If the expected tip no longer matches, find out who updated the branch and agree on what to keep before retrying.

The tempting wrong command at a conflict is `git rebase --skip` just to get past it. That skips the current replayed change, including portions of that commit that did not conflict. Skip only after verifying that you really want to omit the whole change or that the needed behavior is already present. At the `R1` stop, resolve the formatter so it produces `Order 4182 | Ref: WEB-17`, then inspect the staged result. Leave the rename to `R2`.

```bash
git add -- src/main/java/com/example/checkout/ReceiptFormatter.java
git diff --cached  # Read the staged resolution before continuing.
git rebase --continue
```

A published branch needs a stronger check than a private one. Capture the exact remote tip you intend to replace *before* rewriting. The example assumes an already-published personal branch, a clean working tree, no local-only commits you intend to keep outside that published series, and no existing local `backup/receipt-before-rebase` branch. Keep these commands in the same shell so the recorded IDs remain available.

```bash
git fetch origin
expected=$(git rev-parse refs/remotes/origin/feature/receipt-reference)
base=$(git rev-parse refs/remotes/origin/main)
git log --left-right --oneline "$expected"...HEAD
```

Here, `expected` identifies the remote feature tip you fetched, and `base` fixes the `main` snapshot you are using. The log compares the branch tips; in this example they should match. Stop if they differ. Inspect remote-only commits rather than treating the fetched tip as permission to replace them. After checking, save a local reference to the original feature tip and start the rebase.

```bash
git branch backup/receipt-before-rebase HEAD
old_base=$(git merge-base "$base" backup/receipt-before-rebase)
git rebase -i "$base"
```

Use `git range-diff` to compare two commit series. It pairs corresponding changes where it can and shows edits, additions, and omissions. Since you intentionally combined two commits, expect a different series; read the comparison to make sure the reference behavior, the upstream prefix, and the test are still there. The comparison is a review aid, not a proof that the application behaves correctly.

```bash
git range-diff \
  "$old_base"..backup/receipt-before-rebase \
  "$base"..HEAD
git diff "$base" HEAD -- src/main/java/com/example/checkout
mvn -q test
```

The wrong publishing shortcut is `git push --force origin HEAD:refs/heads/feature/receipt-reference`. It can replace an update you never reviewed. Use a *lease*, an expected-value check for the remote reference, and pass the recorded commit ID explicitly:

```bash
git push \
  --force-with-lease="refs/heads/feature/receipt-reference:$expected" \
  origin HEAD:refs/heads/feature/receipt-reference
```

An explicit expected value matters when an IDE or background job fetches while you work. Such a fetch can advance your remote-tracking ref without you reviewing the new commits. A lease that relies on the current tracking ref may then allow you to replace a newer tip than the one you originally reviewed. The explicit value keeps the check pinned to that reviewed tip. It does not protect a teammate’s unpublished work, bypass server rules, or guarantee that `main` still points at your chosen base.

On a busy repository, `main` can advance again while you resolve conflicts and CI runs. Rebasing for every update repeats that work and can invalidate review assumptions without changing your feature. Use the team’s integration policy to decide when to refresh. If the server tests a proposed integration against a newer `main`, treat that result as a separate check from the tests you ran against your pinned base.

**Key points**
- Resolve for the combined behavior, not for the side with the familiar name.
- Compare the old and new commit series and run the relevant tests before publishing.
- Pin the lease to the exact remote tip you reviewed.
- A lease checks a remote reference; it does not make rewriting shared history safe.

## What Rebase Is NOT

```mermaid
flowchart TD
    Q["What are you trying to change?"] --> H["Local commit series"]
    Q --> S["Shared branch history"]
    Q --> B["Behavior already shipped"]
    Q --> C["Confidence in the result"]
    H --> R["Rebase when you own it"]
    S --> M["Preserve history"]
    B --> N["Publish a corrective commit"]
    C --> T["Review and test"]
```

1. `What are you trying to change?` separates four goals that call for different actions.
2. `Local commit series` leads to `Rebase when you own it`: replay gives you a new base and a clearer sequence without asking other developers to repair their branches.
3. `Shared branch history` leads to `Preserve history`: use an integration method that keeps published commit IDs when other people build on them.
4. `Behavior already shipped` leads to `Publish a corrective commit`: changing a local branch does not roll back an application that has already been deployed.
5. `Confidence in the result` leads to `Review and test`: a clean replay shows that Git found a textual result, not that the result meets the application’s contract.

### Not a Merge That Preserves Both Histories

A normal merge of diverged branches records both tips as parents of a new commit. Existing feature commits stay where they are in the graph. A rebase of the same linear feature branch instead puts replacements above the chosen base. The resulting file snapshots can be equivalent while the histories have very different effects on teammates.

Plain rebase also does not recreate merge commits inside your feature branch as merge commits. If your branch contains meaningful merges, do not expect the linear recipe in this lesson to preserve that shape or the decisions recorded in those merges. Review the history and choose a workflow that preserves the information your team needs.

### Not a Rollback for Published Behavior

If the receipt label is already deployed and wrong, rebasing your feature branch does not fix production. Make a corrective change and ship it through the normal release process. When the correct action is to undo a published commit, `git revert` records a new commit that reverses its changes, preserving the original history for teammates.

If you finished a local rebase and dislike the result, `git rebase --abort` is no longer available for that completed operation. Use the backup ref from the publishing workflow to inspect the old tip without disturbing the rewritten branch:

```bash
git switch -c inspect/receipt-before-rebase backup/receipt-before-rebase
```

Without a backup, the *reflog*, Git’s local record of reference updates, can help locate the old tip. Inspect it with `git reflog show feature/receipt-reference` and verify the candidate with `git show` before creating a recovery branch. A reflog belongs to a local repository and is not a permanent backup.

### Not a Test of Correctness

Git can apply a formatter change cleanly while a JSON response, template, or downstream caller still expects the old receipt format. It compares repository contents, not business requirements. Read the final change the way a reviewer will, then run tests that exercise the contract. In this example, a formatter test should assert `Order 4182 | Reference: WEB-17`, not just check that the output contains `WEB-17`.

There is also no rule that every tidy branch must have one commit. Keep separate changes when that makes review easier: a preparatory refactor and a behavior change can be easier to assess independently. Combine an immediate correction when the intermediate state would only distract the reviewer or leave an intentionally broken step.

**Key points**
- Use a history-preserving integration method when others rely on published commit IDs.
- Fix shipped behavior with a new change and a deployment, not a local rewrite.
- Treat a clean replay as a successful Git operation, not as evidence that your service works.

## Putting It All Together

The receipt branch needs the prefix from `main`, the reference from your feature, and a history that makes both easy to verify. Start by deciding whether the branch is safe to rewrite. If it is private, you can fetch and rebase normally. If it is already published but still yours alone to rewrite, record the expected remote tip and keep a backup ref before you start.

```mermaid
flowchart LR
    O["Check ownership"] --> B["Fetch and select base"]
    B --> R["Replay feature changes"]
    R --> E["Edit commit series"]
    E --> V["Compare and test"]
    V --> P["Publish by branch policy"]
```

1. `Check ownership` establishes whether changing commit IDs would disrupt anyone. If it would, stop this workflow and use a history-preserving integration path.
2. `Fetch and select base` gives you a concrete `main` snapshot. For a published personal branch, also record the remote feature tip you intend to replace.
3. `Replay feature changes` puts your changes on that base. At the `R1` conflict, preserve `Order` from `main` and `Ref` from `R1`. Let `R2` rename the label to `Reference`, and check what you staged before continuing at any stop.
4. `Edit commit series` folds the label correction into the commit that adds the reference. Keep the test separate if that makes the intended format easier to review. You can also select and edit the todo in a single interactive rebase once you understand both operations.
5. `Compare and test` checks the final diff against the base and verifies the exact receipt string. For a rewrite of a published branch, also compare the old and new series.
6. `Publish by branch policy` means an ordinary push for a new remote branch, an explicit lease for an allowed rewrite of an existing personal branch, or no rewrite when the branch is shared.

For a new, unpublished feature branch, the final commands are straightforward once the rebase is complete. Here, `base` is the commit ID you selected when you fetched, not a moving tracking name.

```bash
git diff --check "$base" HEAD
git log --oneline "$base"..HEAD
mvn -Dtest=ReceiptFormatterTest test && mvn test
```

`git diff --check` catches whitespace errors and leftover conflict markers introduced by the diff; it cannot tell whether the resolution is correct. The log shows the review steps. The focused Maven run checks the receipt contract in the project’s `ReceiptFormatterTest`, and the full run checks the rest of the project. After those checks succeed, publish a branch that does not yet exist on the remote:

```bash
git push -u origin feature/receipt-reference
```

The result you want is not merely a short log. It is a branch whose changes make sense in order, whose final snapshot preserves both requirements, and whose publication does not overwrite work you did not agree to replace.

**Key points**
- Check ownership before choosing a rewrite, then pin the base you intend to use.
- Keep commits separate when the separation helps review; combine changes that only make sense together.
- Verify behavior after the replay and publish according to the branch’s ownership.
