# Commits, Branches and Merging

You’re adding a health endpoint to a Java service. Your first edit makes `/health` return `UP`. Your second edit adds a database check that sometimes stalls. Both edits are in the same file, but only the first is ready. How do you record the part you trust without recording the rest?

A commit gives you a named point in the project’s history, but it records only what you put in the staging area. The staging area is Git’s proposed content for the next commit. You can inspect that proposal separately from the files you’re still editing.

Now suppose a teammate updates the service’s runbook while you finish the endpoint. If you work on a branch, a movable name for a commit, your endpoint commits can advance independently of the runbook commits.

When both changes are ready, you still need one version of the service to ship. A merge combines histories. Sometimes Git only has to move a branch name. When the histories have diverged, Git usually combines their changes and records a commit with two parents. If both changes disagree on what the same line should say, you have to decide what belongs there.

**A commit records a staged snapshot, a branch names the current tip of a line of work, and a merge brings another line of work into the branch you have checked out.**

## Commit What You Mean

A repository is a project’s Git history and the metadata Git uses to manage it. In an ordinary checkout, Git keeps that metadata in `.git` and puts editable project files in the *working tree*. The *index* is Git’s name for the staging area. When a commit already exists, the index usually starts out matching it; staging a file replaces that file’s proposed content.

Create a practice repository. The `--initial-branch` option names the first branch `main` regardless of your local defaults. The identity settings apply only to this repository and give Git the name and email it needs to record commits.

```bash
git init --initial-branch=main status-service
cd status-service
git config user.name "Sam Rivera"
git config user.email "sam@example.com"
mkdir -p src/main/java/com/example/status docs
```

Save this class as `src/main/java/com/example/status/HealthEndpoint.java`. The JDK’s HTTP server keeps the example independent of a framework or build tool. Here, a health check is just an HTTP request that gets a status response.

```java
package com.example.status;

import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

public final class HealthEndpoint {

    private HealthEndpoint() {
    }

    public static void main(String[] args) throws IOException {
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 8080), 0);
        server.createContext("/health", exchange -> {
            byte[] body = "UP\n".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
            exchange.sendResponseHeaders(200, body.length);
            try (var response = exchange.getResponseBody()) {
                response.write(body);
            }
        });
        server.start();
    }
}
```

Add a runbook and make the baseline commit. A *working-tree diff* shows changes you have not staged; a *staged diff* shows what the index adds, removes, or changes relative to the current commit. For this first commit, the staged diff shows the initial files as additions.

```bash
printf '# Status service runbook\n\nHealth check: GET /health.\n' > docs/runbook.md
git add src/main/java/com/example/status/HealthEndpoint.java docs/runbook.md
git diff --cached # Review the exact changes proposed for the commit.
git commit -m "Add health endpoint and runbook"
```

```mermaid
flowchart LR
    W["Working tree"] -->|git add| I["Index"]
    I -->|git commit| C["Commit"]
    I -->|git diff --cached| R["Staged review"]
```

1. **Working tree → Index:** `git add` stages the selected path as it exists when the command runs. Saving more edits afterward does not update the index.
2. **Index → Commit:** `git commit` records the snapshot described by the index. A tracked file you did not change still belongs to that snapshot.
3. **Index → Staged review:** `git diff --cached` compares the index with the current commit, or shows the staged additions when there is no current commit. It does not stage or record anything.

The common mistake is to assume that `git diff` previews the commit. It does not: with no arguments, it compares the working tree with the index for tracked paths. A clean result can mean every tracked edit is staged, not that the next commit is empty. It also does not list untracked files, which are files Git is not yet tracking. Use `git status --short` for the inventory and `git diff --cached` for the proposed patch.

```bash
git diff                 # Wrong review target if you want the next commit.
git status --short       # Inventory: staged, unstaged, and untracked paths.
git diff --cached        # Right review target: the staged changes.
```

If a Java file contains both the endpoint fix and an unfinished experiment, use `git add -p` on that file. It offers blocks of diff output, called *hunks*, for staging. A hunk can include several nearby edits and unchanged context. If Git presents both edits as one hunk, try splitting it in the prompt. If they still cannot be separated cleanly, edit the file so that the intended version stands on its own before staging it. Partial staging is useful only if the resulting snapshot still makes sense and compiles.

**Key points**
- The index is the proposed snapshot, not a list of everything you edited.
- `git status --short` identifies paths; `git diff --cached` shows the proposed patch.
- A file can contain staged and unstaged changes at the same time.

## Branch Without Copying the Project

A *reference*, or *ref*, is a name Git resolves to an object ID or to another reference. A local branch is a ref such as `refs/heads/main` that names a commit. `HEAD` identifies what you have checked out. In normal branch work, it points to the branch by name, so Git knows which ref to advance when you commit.

Create `feature/health-header` from your baseline commit. `git switch -c` creates the branch and checks it out. At first, both branch names point to the same commit; no project files need to be copied. After you commit on the feature branch, only that branch moves.

```bash
git switch -c feature/health-header
```

In `HealthEndpoint.java`, add the following line after the existing `Content-Type` header and before `sendResponseHeaders`. The header identifies the service in a response without changing the status code or body.

```java
exchange.getResponseHeaders().set("X-Service", "status-service");
```

Compile and exercise the edit before staging it. In the first terminal, these commands compile to a temporary directory and run the service. Stop it with `Ctrl-C` after making the request from the second terminal.

```bash
build_dir="$(mktemp -d)"
javac --add-modules jdk.httpserver -d "$build_dir" \
  src/main/java/com/example/status/HealthEndpoint.java
java --add-modules jdk.httpserver -cp "$build_dir" com.example.status.HealthEndpoint
```

```bash
curl -i http://127.0.0.1:8080/health # Expect status 200, X-Service, and body UP.
```

```bash
git add src/main/java/com/example/status/HealthEndpoint.java
git diff --cached
git commit -m "Identify the service in health responses"
git switch main
printf '\nRun the check from the host that runs the service.\n' >> docs/runbook.md
git add docs/runbook.md
git commit -m "Document where to run the health check"
```

```mermaid
flowchart TD
    H["HEAD"] --> M["main"]
    M --> R["Runbook commit"]
    F["feature/health-header"] --> S["Header commit"]
    R --> B["Baseline commit"]
    S --> B
```

1. **HEAD → main:** The last switch checked out `main`, so `HEAD` points to that branch name. The next ordinary commit would advance `main`.
2. **main → Runbook commit:** The documentation commit advanced `main` without moving `feature/health-header`.
3. **feature/health-header → Header commit:** The feature branch still names the commit that added `X-Service`. Switching away did not remove the commit or the reference.
4. **Runbook commit → Baseline commit:** The runbook commit records the baseline as its parent, meaning the commit from which its snapshot was developed.
5. **Header commit → Baseline commit:** The header commit records the same parent. Neither branch tip is an ancestor of the other: following parent links backward from one tip cannot reach the other tip.

A branch isolates commits, not every file you happen to edit. If you switch with uncommitted changes, Git can carry those changes across when they do not conflict with the checkout. It refuses a switch that would overwrite local changes. For this exercise, commit or otherwise set aside your work before switching, rather than counting on the branch name to hold it.

Branch names can tell you where work is happening, but a shared ancestor tells you how two tips are related. Compare `git log --oneline main` with `git log --oneline feature/health-header`: both histories contain the baseline, but each has its own newer commit. To see that relationship without reading two separate lists, ask Git to draw it.

```bash
git log --graph --oneline --decorate --all
git status --short # Check for local changes before integrating the branches.
```

**Key points**
- Creating a branch creates a name for a commit, not a copy of the repository.
- An ordinary commit advances the branch named by `HEAD`.
- Switching branches does not give uncommitted edits a branch of their own.

## Under the Hood

Git stores immutable objects: once written, their content does not change. A *blob* holds file content. A *tree* describes one directory. Each entry records a name, a mode, and an object ID: a blob for file content, a subtree for a directory, or a commit ID for a submodule gitlink. A *commit object* names a root tree, records its parent IDs and author and committer metadata, and carries your message. Git identifies an object by hashing its type, size, and content. If a file’s stored content is already present, Git can reuse its blob rather than store a second copy just because you branched.

The index is a separate, mutable structure. In this repository, its entries describe tracked paths, including the stored content ID and mode for each path. A branch ref does not store those entries. It names the commit that leads to a tree, which in turn leads to the files.

The next diagram traces an ordinary commit on `feature/health-header`. The **Objects** participant is Git’s object database. **Refs** represents the references Git reads and updates, including `HEAD` and the current branch.

```mermaid
sequenceDiagram
    participant D as You
    participant G as Git
    participant I as Index
    participant O as Objects
    participant R as Refs
    D->>G: git add HealthEndpoint.java
    G->>O: Store or reuse blob
    G->>I: Update path entry
    D->>G: git commit
    G->>R: Resolve HEAD and parent
    G->>I: Read staged entries
    G->>O: Write trees and commit
    G->>R: Advance current branch
```

1. **You → Git, `git add HealthEndpoint.java`:** You run `git add` with the path to the file under `src/main/java/com/example/status`. Git reads the file from the working tree; it does not read the editor’s unsaved buffer.
2. **Git → Objects, Store or reuse blob:** Git computes the blob ID for the content it will store. Repository rules can normalize content as it is staged. If the object database already has that blob, Git can reference it.
3. **Git → Index, Update path entry:** Git records the path, mode, and blob ID in the index. Further writes to the working file leave that entry alone until you stage the file again.
4. **You → Git, `git commit`:** You start a separate command. Assuming no path arguments or options that change what gets staged, its input snapshot comes from the index.
5. **Git → Refs, Resolve HEAD and parent:** Git finds the checked-out branch and its current tip. The header commit uses the baseline as its parent. For the very first commit, there is no tip to use, so that commit has no parent.
6. **Git → Index, Read staged entries:** Git gets the proposed directory contents from the index. Unstaged edits do not enter the snapshot.
7. **Git → Objects, Write trees and commit:** Git writes or reuses trees for the proposed directory structure. Then it writes a commit object naming the root tree and parent, along with the metadata and message. That commit’s ID identifies more than file content: two commits can name the same tree but have different histories.
8. **Git → Refs, Advance current branch:** Git updates the branch ref to the new commit ID. `HEAD` still points to the same branch name; resolving that name now gives the new tip. The baseline object has not changed.

`git init` sets up the repository and points `HEAD` at the chosen initial branch name. That branch has no commit until the first successful commit. Each later command is a separate Git process; the index, objects, and refs carry the state between invocations. There is no Java thread or repository server coordinating a local `git add` and `git commit`. Git uses locks for updates such as replacing the index, but a lock on one write does not make a sequence of shell commands a private transaction. Two terminals using the same checkout share its index, so another command can change what is staged between your review and your commit.

A merge starts by resolving the current tip and the tip you named. It then checks their ancestry, the relationships formed by following parent links. If the incoming tip is already an ancestor of the current one, all its commits are already in the current history. If the current tip is an ancestor of the incoming one, Git can *fast-forward*: move the current branch to the incoming tip without creating a commit, provided you have not asked Git to create a merge commit instead. Git applies the fast-forward’s changes to the index and working tree. Compatible local edits can remain, so the working tree need not exactly match the new tip.

The runbook and header tips have diverged, so neither ancestry shortcut applies. Git finds a *merge base*, a best common ancestor used for comparison. In this example there is exactly one: the baseline. The default strategy for merging one branch into another is `ort`, which performs a *three-way merge*: it compares the base with each tip and uses both sets of changes to produce a result.

Here the base-to-`main` comparison changes the runbook, and the base-to-feature comparison changes the Java class. Git can take both changes. For an ordinary successful merge of these divergent tips, the result becomes the index and working tree, and Git records a merge commit whose first parent is the old `main` tip and whose second parent is the feature tip. If Git cannot combine some content, it stops without committing and keeps the information needed to resolve the conflict.

### See It Yourself

Run these commands before merging the divergent branches. They inspect the stored objects and refs without modifying the project:

```bash
git symbolic-ref HEAD
git rev-parse main feature/health-header
git cat-file -p feature/health-header
git ls-tree -r feature/health-header
git ls-files --stage
git merge-base main feature/health-header
```

`git symbolic-ref HEAD` shows `refs/heads/main`. `git rev-parse` resolves the two tips in argument order; they differ. In the commit object printed by `git cat-file -p`, look for `tree` and `parent`. The parent ID matches the ID printed by `git merge-base`. `git ls-tree -r` shows the feature tree’s file entries, while `git ls-files --stage` shows index entries for the current checkout. With a clean `main`, the runbook has a different blob ID in those two listings, but the Java file differs too: only the feature tree has the new header.

**Key points**
- Blobs hold content, trees describe paths, and commits tie snapshots to history.
- Committing writes objects and advances a ref; it does not modify an earlier commit.
- A merge uses ancestry to decide whether a ref move is enough or a combined snapshot is needed.

## Merge Deliberately

`git merge feature/health-header` means “bring that tip into my current branch.” The direction comes from the checkout, not the spelling or perceived importance of the two branch names. If you run `git merge main` from the feature branch, you update the feature branch instead. Make the direction visible in the commands.

```bash
# Wrong for updating main:
# git switch feature/health-header
# git merge main

git switch main
git status --short # Continue only when the checkout is clean.
git merge feature/health-header -m "Merge the health response header"
git log --graph --oneline --decorate --all
```

```mermaid
flowchart TD
    T["Current and incoming tips"] --> A{"Ancestry"}
    A -->|Incoming already reachable| N["No new commit"]
    A -->|Current is a strict ancestor| F["Fast-forward"]
    A -->|Histories diverged| M["Three-way merge"]
    M -->|Changes combine| C["Merge commit"]
    M -->|Changes conflict| S["Stop for a decision"]
```

1. **Current and incoming tips → Ancestry:** Git compares the history reachable from the checked-out tip with the history reachable from the incoming tip. This picture assumes ordinary merge options and a checkout that permits the update.
2. **Ancestry → No new commit:** If the incoming tip is already reachable from the current tip, it adds no history. The current branch stays where it is.
3. **Ancestry → Fast-forward:** If the current tip is an ancestor of the incoming one and the incoming history is not already included, Git can advance the current branch to that tip. It creates no new commit.
4. **Ancestry → Three-way merge:** For the diverged runbook and header histories, Git compares both tips with the baseline so it can tell which side changed what.
5. **Three-way merge → Merge commit:** If Git can combine the changes, it records a snapshot with both tips as parents, preserving the two lines of history.
6. **Three-way merge → Stop for a decision:** If Git cannot choose a result, it stops. You must decide the combined content or abort the merge.

Use `--ff-only` when you intend to accept only an already integrated tip or a fast-forward, not create a merge commit. To see a successful fast-forward, start a documentation branch from the freshly merged `main` and leave `main` alone until you merge it back. This time, `main` is an ancestor of the documentation tip.

```bash
git switch -c docs/check-port
printf '\nThe local listener uses port 8080.\n' >> docs/runbook.md
git add docs/runbook.md
git commit -m "Document the local health port"
git switch main
git merge --ff-only docs/check-port # Move main without adding a merge commit.
```

Suppose two branches instead change the same runbook sentence, one to say port `8081` and one to say port `9090`. If Git cannot reconcile that edit, the working copy of the runbook normally contains conflict markers around the competing text. In the index, an unresolved path can have up to three entries: stage 1 for the base, stage 2 for the current branch, and stage 3 for the incoming branch. A missing entry is possible; for example, a file deleted on one side has no blob on that side.

```bash
# Run only if a merge has stopped on a conflict in the runbook.
git status
git ls-files -u -- docs/runbook.md # Inspect the unresolved index entries.
```

Check what the merged Java service actually listens on before choosing the runbook text. Edit the document to say what is true, remove the conflict markers, then stage the resolved file. That staging step replaces the unresolved index entries for the path with one ordinary entry. If there are more conflicts, resolve them before continuing. If you are not ready to choose, use `git merge --abort` instead of continuing; starting with a clean checkout gives Git a clean pre-merge state to restore.

```bash
# After editing the conflicted runbook to its intended final content:
git add docs/runbook.md
git diff --cached
git merge --continue
```

The production risk is not limited to conflicts. One branch can change the Java listener to port `9090` while another documents `8080`. Because the files are different, Git can merge the two changes cleanly. The result compiles, but a check that still probes `8080` fails after deployment. Run the relevant checks against the combined snapshot. A successful merge says Git found a way to combine the edits; it says nothing about whether the service meets its operational contract.

**Key points**
- The checked-out branch is the destination of `git merge`.
- `--ff-only` rejects a divergent history rather than creating a merge commit.
- Resolve conflicts by deciding the intended result, not by accepting one side blindly.
- Validate the merged service even when Git reports no conflicts.

## What a Merge Is NOT

```mermaid
flowchart LR
    M["Merge"] --> H["History integrated"]
    M -.-> C["Not a project copy"]
    M -.-> D["Not a branch deletion"]
    M -.-> V["Not a release check"]
```

1. **Merge → History integrated:** The current branch ends up with the incoming history already reachable, newly reachable after a fast-forward, or reachable through a merge commit.
2. **Merge → Not a project copy:** Git does not copy a directory for each branch. The combined snapshot refers to stored objects and reuses objects whose content has not changed.
3. **Merge → Not a branch deletion:** Git leaves the incoming branch name in place. Removing it is a separate decision and command.
4. **Merge → Not a release check:** Git can produce an integrated snapshot without compiling Java or checking whether `/health` behaves as expected.

### Not a Directory Copy

Giving a branch a name such as `feature/health-header` does not create a `feature` directory in your working tree. The name identifies a tip in the same repository. Switching branches changes the checkout to reflect a different snapshot, subject to local changes Git can preserve. If you want two separately editable checkouts, creating two branch names alone does not give you that.

You can inspect files from both snapshots without switching at all. The colon in each argument separates the commit name from the path inside its tree.

```bash
git show main:docs/runbook.md
git show feature/health-header:docs/runbook.md
```

### Not Branch Cleanup

Once `main` contains the header commit, the feature branch can still point to it. Deleting that local branch removes a name, not the merged commits. They remain reachable from `main`. The check below asks which local branches have tips reachable from `main`. Use the guarded lowercase `-d` for cleanup after confirming the result, not a force delete to get past a warning.

```bash
git branch --merged main
git branch -d feature/health-header # Remove the name after confirming integration.
```

### Not Proof That the Service Works

Git does not know that `X-Service` is part of your health response or that the runbook must name the actual listener port. For this exercise, compilation and an HTTP request exercise different things: compilation catches Java errors; the request reaches the running service and checks the route. Neither one replaces reviewing the final staged or committed content. Run the Java and `curl` commands from the branch exercise again, now on the integrated `main`.

**Key points**
- A branch name is a reference, not another project directory.
- Deleting a merged branch name does not remove commits reachable from `main`.
- A clean merge is a history result, not a test result.

## Putting It All Together

Use commits to describe changes you can review and explain. In the example, “Identify the service in health responses” tells a reader why the Java class changed; “Document where to run the health check” tells them why the runbook changed. Keeping those decisions separate makes it easier to review them independently and to check their interaction when they come together.

```mermaid
flowchart LR
    B["Feature branch"] --> S["Stage and review"]
    S --> C["Commit"]
    C --> M["Merge into main"]
    M --> J["Check combined service"]
```

1. **Feature branch → Stage and review:** Start from the intended baseline, edit the files, then stage only the change you want to record. Review the index instead of assuming it matches the editor.
2. **Stage and review → Commit:** Give the reviewed snapshot a message that describes its purpose. The feature branch advances; `main` does not.
3. **Commit → Merge into main:** Check out `main` with a clean working tree, then name the feature branch as the source. The ancestry tells Git whether it can fast-forward or must combine changes.
4. **Merge into main → Check combined service:** Inspect the integrated history and exercise the application from `main`. The important result is a snapshot with both the runbook and the intended HTTP behavior.

Inspect your result without depending on particular commit IDs. The graph should show the two histories joined, with the later port documentation commit above the join. The most recent merge commit on `main` is not necessarily the tip: the port change advanced `main` by fast-forward, without creating another merge commit.

```bash
git status --short
git log --graph --oneline --decorate --all
git log -1 --merges --format='%h %p %s' main # Show the merge ID, its parent IDs, and subject.
git show main:docs/runbook.md
git show main:src/main/java/com/example/status/HealthEndpoint.java
```

The useful habit is to ask a different question at each step. Before committing: *What content am I recording?* Before merging: *Which branch am I moving, and what history am I bringing in?* After merging: *Does this combined snapshot do what the service and runbook promise?* The index answers the first question, the commit graph answers the second, and only checking the result answers the third.

**Key points**
- Review the index before recording a commit.
- Name the destination by checking it out, then name the source in the merge command.
- Read the history to verify integration and run the service to verify behavior.
