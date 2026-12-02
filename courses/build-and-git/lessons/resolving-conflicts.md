# Resolving Conflicts

Your checkout service charges $5.00 for standard delivery and offers free delivery on orders of $50.00 or more. On Monday, you lower the threshold to $40.00. Your change passes review, but you haven't merged it yet.

Meanwhile, the carrier raises its rate. A teammate changes the delivery fee to $6.50 and merges that change into the shared branch. Their change passes review too. Both of you edited the same line: the declaration that holds the threshold and the fee.

On Tuesday, Git stops when you try to combine the branches. The file shows your version and your teammate's version, but neither is the policy you want. Taking yours keeps the old fee. Taking theirs keeps the old threshold. Your job is to write the third version: free delivery from $40.00, otherwise $6.50.

After you stage that version, Git is satisfied. But staging only tells Git which text to record. To know whether you kept both decisions, you still need to read the combined code and test an order on each side of the threshold.

**A Git conflict is a part of a merge or commit replay that Git cannot resolve automatically and leaves for you to decide before the operation can finish.**

## Read the Conflict Before Editing

A branch is a named pointer to a commit, and a commit records a snapshot of the tracked files. In this lesson, `feature/free-delivery` points to the commit with your new threshold. The remote-tracking branch `origin/main` is your local record of the last fetched state of the shared `main` branch. Fetching updates that record without combining it with your work.

A merge combines two lines of history. For this example, start on your feature branch with a clean working tree: the files on disk should have no edits you mean to save, and nothing should already be staged. Staging means choosing the file contents for the next commit. Starting clean makes it easier to distinguish the merge's changes from yours and gives you a safer way to back out.

```bash
git switch feature/free-delivery
git status --short
git fetch origin
git merge origin/main
```

Run the merge only after checking the status. If there are changes, stop and decide what to do with them first. In this example the histories have diverged: each side has a commit the other doesn't have. If `main` merely extended your current history, Git could move the branch pointer forward without combining two versions of the file.

For the history we're using, the **merge base** is the common ancestor commit Git uses as the starting point for comparison. The first question is not “Which side wins?” It's “What did each side change relative to that starting point?”

```mermaid
flowchart TD
    B["Base: 5000 and 500"] --> F["Feature: 4000 and 500"]
    B --> M["Main: 5000 and 650"]
    F --> C["Same line changed"]
    M --> C
    C --> R["Resolution: 4000 and 650"]
```

1. `Base: 5000 and 500` is the common starting policy, expressed in cents. The first number is the free-delivery threshold and the second is the fee.
2. The arrow from `Base: 5000 and 500` to `Feature: 4000 and 500` shows your change to the first number. The fee is unchanged on your branch.
3. The arrow from `Base: 5000 and 500` to `Main: 5000 and 650` shows your teammate's change to the second number. The threshold is unchanged on their branch.
4. Both versions reach `Same line changed` because each side rewrote the same declaration. Git's normal text merge does not infer that the two constructor arguments represent independent business decisions.
5. `Resolution: 4000 and 650` is a version neither branch contains yet. You get there by keeping each side's change, not by choosing a winning branch.

Start diagnosis with the list of unresolved paths. A path is a file name relative to the repository root. Then ask Git for the three versions of the one file you want to understand:

```bash
git status
git diff --name-only --diff-filter=U

git show :1:src/main/java/com/example/checkout/DeliveryPricing.java
git show :2:src/main/java/com/example/checkout/DeliveryPricing.java
git show :3:src/main/java/com/example/checkout/DeliveryPricing.java
```

`U` selects unmerged paths. The number between the colons selects a version from Git's **index**, the data structure Git uses to track what will go into the next commit and, during a conflict, what remains undecided. For this merge, stage 1 is the base, stage 2 is your feature branch, and stage 3 is the incoming `origin/main`. When one side deleted the file, a stage can be absent. That absence is evidence, not a reason to recreate the file.

For a text conflict, Git normally writes **conflict markers** into the working file to separate the versions. In the default marker style, the version after `<<<<<<<` comes from the current side, `=======` divides the two, and the version before `>>>>>>>` comes from the incoming side. The base is not shown by default. Reading it separately often makes the decision obvious: in this case, each side's unmodified value is precisely the value you should not bring forward.

**Key points**
- Start a merge with a clean working tree so you can inspect or abort it predictably.
- Compare both sides to the base before choosing the combined behavior.
- `git diff --name-only --diff-filter=U` lists paths Git still considers unresolved.

## Resolve and Verify the Java Change

The wrong shortcut in this example is to take the entire feature-side file. That's a valid operation when the other file has truly been superseded. It's wrong here because the fee increase is still required.

```bash
path=src/main/java/com/example/checkout/DeliveryPricing.java
git checkout --ours -- "$path"  # Restores the old 500-cent fee too.
git add -- "$path"             # Marks the file resolved, even with the wrong fee.
```

`git checkout --ours -- "$path"` selects stage 2 for the whole path, not just for the line you were looking at. It writes that version into the working tree; the following `git add` is what tells Git to use those contents as the resolution. Do not run that pair for this example. If you already did, you can still edit and stage the corrected file before finishing the merge, but the original conflict stages for that path are no longer in the index.

The right resolution implements both decisions. The example stores money as integer cents so the test can hit the boundary exactly. A record is a Java type that stores named values; here the two values make the order of the arguments explicit.

```java
package com.example.checkout;

public final class DeliveryPricing {
    private static final Policy POLICY = new Policy(4_000, 650); // Keep both decisions.

    public int deliveryFeeCents(int subtotalCents) {
        if (subtotalCents < 0) {
            throw new IllegalArgumentException("Subtotal must not be negative");
        }
        return subtotalCents >= POLICY.freeFromCents() ? 0 : POLICY.feeCents();
    }

    private record Policy(int freeFromCents, int feeCents) {
    }
}
```

Save that file without the conflict markers. Then check the boundary using a JUnit test. An order of $39.99 proves the new fee applies; an order of exactly $40.00 proves the new threshold applies, including the boundary itself. A test at $75.00 would pass with either threshold and miss the lost change.

```java
package com.example.checkout;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class DeliveryPricingTest {
    private final DeliveryPricing pricing = new DeliveryPricing();

    @Test
    void chargesTheNewFeeBelowTheFreeDeliveryThreshold() {
        assertEquals(650, pricing.deliveryFeeCents(3_999));
    }

    @Test
    void offersFreeDeliveryAtTheNewThreshold() {
        assertEquals(0, pricing.deliveryFeeCents(4_000));
    }
}
```

```mermaid
flowchart TD
    A["Conflict in DeliveryPricing"] --> B["Take one whole side"]
    A --> C["Write the combined policy"]
    B --> D["One boundary assertion fails"]
    C --> E["Both boundary assertions pass"]
    E --> F["Stage and review"]
```

1. `Conflict in DeliveryPricing` is the starting state. The working file must become valid Java, but syntax alone is not the acceptance check.
2. `Take one whole side` gives you valid Java that implements only one change. At `One boundary assertion fails`, the feature version charges 500 cents at 3,999, or the main version charges 650 cents at 4,000.
3. `Write the combined policy` keeps the 4,000-cent threshold and the 650-cent fee. At `Both boundary assertions pass`, the test has checked the two requirements independently.
4. `Stage and review` records the resolved contents in the index and checks the full set of changes Git is about to commit, not just the file you edited.

In a Maven project with JUnit configured, put the test in `src/test/java/com/example/checkout/DeliveryPricingTest.java`. Run the focused test first to get quick feedback. Then review the staged changes and run the full verification build before finishing the merge:

```bash
mvn -Dtest=DeliveryPricingTest test

git add -- src/main/java/com/example/checkout/DeliveryPricing.java \
           src/test/java/com/example/checkout/DeliveryPricingTest.java
git diff --cached --check
git diff --cached
git status

mvn verify
```

Only after the checks pass and you confirm the staged contents are the ones you verified, run:

```bash
git merge --continue
```

Run `git merge --continue` only when verification passes and `git status` reports no unmerged paths. The staged diff is relative to the current commit, which already contains the feature change. You may see the fee change but not the threshold change. That's expected: the diff tells you what's new relative to your branch, while the test checks the resulting policy. If the build or a formatter edits a file after staging, inspect the edits and stage the intended content again before continuing.

**Key points**
- Taking `--ours` or `--theirs` selects a whole file, not a business decision.
- Test values that would fail if either side's change were missing.
- Verify what is staged before continuing; unstaged edits won't be part of the merge commit.

## Under the Hood

`git merge origin/main` starts a Git process that reads repository data and updates local state on disk. No server decides how to combine the file. The merge reads `HEAD`, which normally points to the checked-out branch, and resolves `origin/main` to the incoming commit. Each commit refers to a **tree**, a snapshot that maps names to file contents or subdirectories. Git stores file contents as **blobs**, objects it identifies by hash.

In this example, Git finds one merge base by walking the parent links of the two commits. For a normal two-head merge, the default `ort` strategy combines the base tree, the `HEAD` tree, and the incoming tree. If only one side changed a path relative to the base, Git can usually take that change directly. If both edited a text file, Git's normal text merge compares each side to the base. Separate edits can often be combined automatically; the two edits to the policy line cannot.

```mermaid
sequenceDiagram
    participant Dev as Dev
    participant Git as Git
    participant Obj as Objects
    participant Idx as Index
    participant Files as Files
    Dev->>Git: git merge origin/main
    Git->>Obj: Read graph and three trees
    Obj-->>Git: Return snapshots
    Git->>Files: Write marked text
    Git->>Idx: Record stages 1, 2, and 3
    Git-->>Dev: Stop before commit
    Dev->>Files: Write combined policy
    Dev->>Git: git add path
    Git->>Files: Read resolved file
    Files-->>Git: Return resolved text
    Git->>Obj: Store resolved blob
    Git->>Idx: Replace with stage 0
    Dev->>Git: git merge --continue
    Git->>Idx: Read resolved entries
    Idx-->>Git: Return stage 0 entries
    Git->>Obj: Write tree and merge commit
    Git-->>Dev: Branch now points to merge
```

1. `Dev` runs `git merge origin/main`. `Git` asks `Objects` for commit history and tree data, which supply the base, current, and incoming snapshots used for comparison.
2. `Git` writes the attempted merge result in `Files`, with markers around the unresolved text.
3. For the conflicted path, `Git` records stages 1, 2, and 3 in `Index`, preserving the base and both sides for inspection. It reports the conflict to `Dev` without creating the merge commit or moving the branch.
4. `Dev` writes the combined policy in `Files` and runs `git add path`. `Git` reads the resolved file; editing or saving it alone would not update `Index`.
5. `Git` stores the resolved blob in `Objects`, reusing it if the same object already exists. It replaces the conflict entries for that path in `Index` with one ordinary stage 0 entry, which points to the chosen content.
6. `Dev` runs `git merge --continue`. `Git` reads the resolved stage 0 entries from `Index` to build the tree for the commit. If any unmerged entries remain, the operation cannot finish.
7. `Git` records the tree and a merge commit in `Objects`, then moves the current branch to that commit. `Dev` now has a commit that records the combined snapshot and links to both histories.

The index and the working tree serve different purposes here. Index entries hold information such as the path, file mode, object ID, and stage number. The working file is an editable representation of the attempted merge. You can erase every marker and still have an unmerged index entry. Conversely, you can stage a file that still contains markers: `git add` records what you selected; it does not parse the Java or decide whether you intended those markers.

Git also has to remember the operation between commands. When the merge stops, the special reference `MERGE_HEAD` records the incoming commit; `HEAD` still identifies the original current commit. That's why you can close the terminal, come back later, and finish the merge from a new process. When the two-parent commit is created, the original `HEAD` is the first parent, and the recorded incoming commit is the second. The parent links record what histories were merged. They don't prove you preserved either parent's behavior.

### See It Yourself

After the merge stops, run the first three commands before staging your fix. Then save the combined Java file and run the last three. Use the path from the lesson; these commands assume you are at the repository root.

```bash
path=src/main/java/com/example/checkout/DeliveryPricing.java
git rev-parse --verify MERGE_HEAD
git ls-files --unmerged -- "$path"

git add -- "$path"
git ls-files --unmerged -- "$path"
git ls-files --stage -- "$path"
```

`git rev-parse` prints the incoming commit's object ID while the merge is pending. The first `git ls-files --unmerged` shows three entries for this both-modified file. Each line includes a mode, object ID, stage number, and path. After `git add`, the same query prints nothing for this path; `git ls-files --stage` shows one entry with stage 0. It still shows an entry even if the selected content matches `HEAD` and the staged diff for this path is empty.

**Key points**
- Git merges snapshots by comparing both sides to a merge base.
- Conflict markers are working-tree text; unmerged index entries are the state that blocks the commit.
- The merge commit uses the index for its snapshot and records both parent commits.

## Choose Sides Carefully During Rebase

A **rebase** moves your work to a new starting point by replaying commits. With `git rebase origin/main`, Git normally takes your feature commits and applies them one at a time on top of the fetched `main`. A rebase can stop more than once because each replayed commit has its own changes. Resolve what the current commit is trying to do rather than dragging every later feature change into the first stop.

The words “ours” and “theirs” describe the current roles in an operation, not authorship. In the merge example, the current side was your feature branch. In a rebase using Git's merge backend, the current side is the upstream history plus any commits already replayed. The incoming side is the feature commit Git is applying now.

```mermaid
flowchart TD
    A["Conflict while integrating main"] --> B["Merge"]
    A --> C["Rebase"]
    B --> D["Stage 2: feature tip"]
    B --> E["Stage 3: main tip"]
    C --> F["Stage 2: replayed result so far"]
    C --> G["Stage 3: feature commit being replayed"]
```

1. `Conflict while integrating main` can happen in either operation. The branch name you started on isn't enough to identify which side a tool labels “ours.”
2. At `Merge`, you stay on the feature branch for this example. `Stage 2: feature tip` is your current side and `Stage 3: main tip` is the incoming side.
3. At `Rebase`, Git applies your commits onto the new starting point. `Stage 2: replayed result so far` starts at `origin/main` and grows as commits are applied. `Stage 3: feature commit being replayed` is the other side for this stop.

If your team uses rebase instead of merge for this branch, start it as an alternative to the earlier workflow, not while the merge is pending. Once it stops, inspect the patch Git was applying and compare it with the staged sides for the conflicted path:

```bash
git rebase origin/main
# Run these only if the rebase stops with a conflict.
git rebase --show-current-patch
git ls-files --unmerged
git show :2:src/main/java/com/example/checkout/DeliveryPricing.java
git show :3:src/main/java/com/example/checkout/DeliveryPricing.java
```

After editing, stage the resolution and use `git rebase --continue`. An easy way to lose work is to use `git rebase --skip` as a faster version of “continue.” It skips the **entire current commit**, including changes in other paths that didn't conflict. Use it only if you have verified that the whole patch should be omitted, for example because all of its changes are already present.

Not every conflict has markers to remove. A **modify/delete conflict** means one side edited a path and the other removed it. Suppose `main` deleted `LegacyDeliveryPolicy.java` because `DeliveryPricing` replaced it. Your feature commit still edits the legacy file. If the feature change is still required, carry the intent over to `DeliveryPricing` and stage that implementation. Then record the legacy file's deletion instead of reviving an obsolete class:

```bash
git rm -- src/main/java/com/example/checkout/LegacyDeliveryPolicy.java
git add -- src/main/java/com/example/checkout/DeliveryPricing.java
git status
```

If you decide instead that the old file should survive, put the intended contents at that path and use `git add` for it. Check the callers before you decide. A class can compile and still be unused, so successfully retaining the old file doesn't prove the checkout flow reads its policy.

Under time pressure, a clean abort is often cheaper than a guess. Use `git merge --abort` for a pending merge or `git rebase --abort` for a pending rebase. These commands abandon the current resolution work. A merge can have trouble reconstructing uncommitted changes that were present before it started, which is why checking for a clean worktree matters. Once the operation has finished, abort is no longer the way to undo it.

**Key points**
- In a rebase conflict, “ours” is the result built so far on the new base.
- `git rebase --skip` drops a whole commit, not just its conflicted lines.
- Resolve delete conflicts by deciding where the behavior belongs, not just whether the file survives.

## What Conflict Resolution Is NOT

### A Vote Between Branches

The shipping fee and the threshold are both approved changes. “Main wins” would erase one of them; “my branch wins” would erase the other. File-wide selection is appropriate only when you know why the discarded content is no longer needed. If you can't tell which behavior the business wants, ask the people who own the change. Git can present the evidence, but it can't settle an unresolved product decision.

### Proof That the Program Works

A **semantic conflict** is an incompatibility in behavior, even when Git can combine the text without stopping. For example, `main` could change the meaning of a request field from cents to dollars in one file while the feature branch reads it as cents in another. Those edits can merge cleanly, and both files can compile. The checkout endpoint can still calculate the wrong delivery fee for every affected request once the new version serves traffic.

```mermaid
flowchart TD
    A["Git combines the files"] --> B["Java builds"]
    B --> C["Checkout behavior test"]
    C -->|"Units disagree"| D["Fix the caller or boundary"]
    C -->|"Units agree"| E["Review the integrated change"]
```

1. At `Git combines the files`, the edits land in different paths, so the text merge may finish without any unmerged entries.
2. At `Java builds`, both sides may still use an `int`. The compiler checks the type, not whether its value is in cents or dollars.
3. At `Checkout behavior test`, exercise the request boundary and assert the fee for a known subtotal. This reaches the caller as well as the pricing rule.
4. If `Units disagree`, `Fix the caller or boundary` means choosing one documented unit and converting at the point where the request enters the service, then testing again.
5. If `Units agree`, `Review the integrated change` means inspecting the combined behavior before release. That test verifies the scenario it exercises, not every possible interaction between the branches.

### A Reason to Skip Review

Pay special attention to files where every line is easy to accept but the combined meaning is hard to see. Two people might edit different dependency declarations in a `pom.xml`, and the chosen versions may bring incompatible libraries into the runtime. A successful unit test can miss that if the affected integration isn't exercised. Review the combined dependency change and run the application's normal verification build. Don't turn a conflict resolution into an unrelated dependency upgrade just to make the build green.

In a busy repository, review the result against the target branch that will actually receive it. If `main` moves after you fetched it, passing tests against your local `origin/main` don't tell you whether the newer combination works. Use the repository's integration checks on the proposed result where available. Keep the resolution narrow enough that someone who didn't watch you resolve it can still tell what behavior changed.

**Key points**
- A resolution can be a third version rather than a choice between two files.
- A clean text merge and a passing compile do not establish correct behavior.
- Review and test the combined change, including callers and boundaries touched by either side.

## Putting It All Together

Return to the checkout branch. For this merge, the decision you need to defend in review is simple: a $39.99 order costs $6.50 to ship, and a $40.00 order ships free. The core workflow is to identify the operation, compare the inputs, write the intended behavior, and verify both Git's state and the application's state before you finish.

```mermaid
flowchart TD
    A["Read git status"] --> B["Compare base and both sides"]
    B --> C["Write and test the intended behavior"]
    B --> D["Pause or abort if intent is unclear"]
    C --> E["Stage and inspect the complete change"]
    E --> F["Continue the current operation"]
    F -->|"Another rebase stop"| A
    F -->|"Operation finishes"| G["Review the resulting history"]
```

1. `Read git status` identifies whether a merge or rebase is pending and which paths still need a decision.
2. `Compare base and both sides` separates intended edits from unchanged context. For a missing stage, check whether a side deleted the path rather than assuming the file is corrupt.
3. If you know what must survive, `Write and test the intended behavior` checks requirements that a text merge can't infer. If you don't, `Pause or abort if intent is unclear` gives you time to confirm the decision instead of guessing.
4. `Stage and inspect the complete change` checks both your manual edits and the changes Git combined automatically. Confirm the index has no unresolved entries before proceeding.
5. `Continue the current operation` means using the command for the operation reported by status. At `Another rebase stop`, return to `Read git status` and inspect the next commit rather than assuming it has the same conflict.
6. When `Operation finishes`, `Review the resulting history` checks what your branch now contains and what you are about to submit for review.

For the merge in this lesson, use the following checks after `git merge --continue`. The graph makes the two lines of history visible. The diff gives you the net Java change relative to the fetched target, which is a useful view for your pull request.

```bash
git status --short
git log --graph --oneline --decorate -8
git diff origin/main HEAD -- src/main/java/com/example/checkout/DeliveryPricing.java
```

With no unrelated edits, the first command should print nothing. For the diff, remember that `origin/main` already contains the $6.50 fee. Expect the threshold change relative to that version, not a second fee change. In the review description, name the two decisions and the boundary tests that cover them. That gives the next developer something more useful than “resolved conflicts”: it says what checkout does and how you verified it.

**Key points**
- Diagnose the operation and read the inputs before editing the output.
- Verify the combined behavior, stage the intended contents, and continue the correct operation.
- Review the finished branch relative to its target and explain the decisions you preserved.
