# Remotes, Pull and Push

You and Maya are working on a Java order service. On Monday, you clone the team's repository, which makes a local copy of its Git history and checks out the code. On Tuesday, Maya publishes a fix to the shared `main` branch. Your tests still run against Monday's code. Git doesn't contact the server when you open a file or run a test.

You run `git fetch origin`. Git downloads Maya's commit and updates `origin/main`, your local record of the shared branch. Your own `main` and the files on disk stay where they were. You can now inspect her change before bringing it into your work.

Your `main` has no commits of its own, so `git pull --ff-only` moves it forward to Maya's commit and updates the files. You create a separate branch, change the service's health message, and commit. That commit still exists only on your machine.

You push your branch so Maya can see it. The server accepts the update and publishes the branch without changing `main`. You didn't synchronize a folder: you moved Git history between repositories and chose which branch names should point to it.

**A Git remote is a named configuration in your local repository that tells Git where another repository is and which names to update when exchanging history with it.**

## The Three Names You Need

A branch is a name that points to a commit. Git calls such a name a *reference*, or *ref*. To understand fetch, pull, and push, distinguish three refs that can point to three different commits: your local `main`, your local record `origin/main`, and `main` in the other repository.

```mermaid
flowchart LR
    A["Server main"] -->|"fetch records its tip"| B["Local origin/main"]
    A -->|"pull fetches and integrates the selected tip"| C["Local main"]
    C -->|"push proposes a new tip"| A
```
1. `Server main` is the branch in the shared repository. Fetch reads its current tip—the commit it points to—and records that tip in `Local origin/main` under the usual clone configuration.
2. `Local origin/main` is a *remote-tracking ref*: a record stored on your machine, not a live view of the server. A pull fetches first, then uses the selected tip recorded in `FETCH_HEAD` to integrate into the branch you're on, `Local main` in this diagram. It does not use `origin/main` as its integration input.
3. `Local main` is the branch you move when you commit on it. If you explicitly push it to `Server main`, Git asks the server to update that branch. The arrow shows the request, not a guarantee that the server accepts it.

`origin` is the conventional name `git clone` gives to the repository you cloned from. It's not a special server or a reserved word. The location can be an HTTPS URL, an SSH URL, or a filesystem path. One local repository can remember several locations under different names.

A branch can also have an *upstream*: the branch it is configured to integrate from when you run `git pull` without specifying a remote and branch. After a typical clone, local `main` has `origin/main` as its upstream. `git branch -vv` shows that relationship. A feature branch can have an upstream on `origin` too; the feature branch's upstream need not be `main`.

To see the names in action without a hosting account, create a shared repository on your machine. Run the examples in a POSIX-style shell, starting in a scratch directory that doesn't already contain `order-remotes-lab`. Set up a name and email in Git first if you haven't made a commit on this machine.

```bash
mkdir order-remotes-lab
cd order-remotes-lab

# A bare repository holds Git data but has no checked-out files.
git init --bare --initial-branch=main orders.git
git init --initial-branch=main seed

git -C seed remote add origin ../orders.git
```

Create `seed/src/main/java/com/example/orders/OrderHealth.java` with this small Java program:

```java
package com.example.orders;

public final class OrderHealth {
    private OrderHealth() {
    }

    public static void main(String[] arguments) {
        System.out.println("orders: ready");
    }
}
```

```bash
git -C seed add src/main/java/com/example/orders/OrderHealth.java
git -C seed commit -m "Add order service health message"
git -C seed push -u origin main

git clone --no-local ./orders.git orders
git -C orders remote -v
git -C orders branch -vv
git -C orders config --get-all remote.origin.fetch
```

The first push creates `main` in `orders.git`. The `orders` clone checks out that branch and creates `origin/main`. The `--no-local` flag makes this filesystem clone use Git's normal transfer path rather than the local-copy shortcut; the repository still lives on your machine. Keep `seed` around: it will play Maya's copy of the project.

Use `git remote -v` to answer “Where does this name go?” and `git branch -vv` to answer “What does this branch track?” They answer different questions. Neither command contacts the other repository.

**Key points**
- Local `main`, local `origin/main`, and the server's `main` are three separate refs.
- `origin` names a repository location; an upstream tells a local branch what to pull from.
- A remote-tracking ref tells you what Git recorded, not what the server must contain now.

## Fetch First, Then Choose

Suppose Maya changes the program's output from `orders: ready` to `orders: accepting requests`. Make that edit in `seed/src/main/java/com/example/orders/OrderHealth.java`, then commit and push it from `seed`. The `orders` clone won't notice the change yet.

```bash
git -C seed add src/main/java/com/example/orders/OrderHealth.java
git -C seed commit -m "Clarify the order service health message"
git -C seed push

cd orders
git fetch origin
git log --oneline main..origin/main
git diff main origin/main -- src/main/java/com/example/orders/OrderHealth.java
```

`main..origin/main` asks for commits reachable from `origin/main` but not from `main`. *Reachable* means you can start at a tip and follow commits back through their parents. The log shows what's new to your branch, while the diff compares the two versions of the file. Neither command edits it.

If the local `main` tip is a strict ancestor of the fetched tip, Git can *fast-forward*: move the branch pointer along existing history without creating a commit. If each side has commits the other doesn't, their histories have *diverged*. Moving your pointer straight to the other tip would leave your local-only commits out of that branch's history.

```mermaid
flowchart TD
    A["Current branch and fetched tip"] -->|"Fetched tip already in local history"| B["No branch move"]
    A -->|"Local tip is a strict ancestor of fetched tip"| C["Fast-forward"]
    A -->|"Both sides have new commits"| D["Stop with --ff-only"]
```
1. `Current branch and fetched tip` are the two commits Git compares after fetching. The path between them, not their timestamps, determines whether the branch can move forward.
2. `No branch move` is the result when the fetched tip is already part of your local history, including when both tips are equal. The current branch already contains everything that tip brings.
3. `Fast-forward` is the result when the local tip is strictly behind the fetched tip. Git can move the current branch forward and check out the new snapshot without creating a merge commit.
4. `Stop with --ff-only` is the result when both branches contain commits the other lacks. Git refuses to choose how to combine them. The fetch may still have updated the remote-tracking ref before the pull stopped.

```bash
# On main, integrate only if no new merge commit is needed.
git pull --ff-only

git switch -c clarify-health
```

Now edit `src/main/java/com/example/orders/OrderHealth.java` in `orders`. Change the message to `orders: ready for requests`, then publish the feature branch:

```bash
git add src/main/java/com/example/orders/OrderHealth.java
git commit -m "Use readiness wording in the order health message"

# Publish this branch and set its upstream on success.
git push -u origin clarify-health

git branch -vv
```

`-u` is short for `--set-upstream`. When the branch is successfully pushed or is already up to date, Git records its relationship with the destination branch. After this command, `git pull` on `clarify-health` fetches from `origin` using its configured refspecs, then selects the fetched `clarify-health` tip for integration. The fetch can also refresh `origin/main`, but the pull does not integrate `main`. With Git's usual `push.default=simple` behavior and no overriding push configuration, plain `git push` can now publish subsequent commits to the same-named branch.

If you already fetched and inspected a commit, `git pull --ff-only` makes a second contact with the server. It can pick up a newer tip that you haven't reviewed. When you want to integrate a specific commit you just inspected, record its full object ID and pass it to `git merge --ff-only` instead:

```bash
git switch main
git fetch origin
reviewed_tip=$(git rev-parse origin/main)
git log --oneline "HEAD..$reviewed_tip"
git show --stat "$reviewed_tip"

# Uses the inspected commit without contacting the server again.
git merge --ff-only "$reviewed_tip"
```

`HEAD` normally refers to the branch you have checked out. This command advances that branch only if the reviewed tip is a fast-forward, or does nothing if the branch already contains it. This is the split form of the workflow: fetch, inspect, integrate.

**Key points**
- Fetch updates your view of shared history without integrating it into your branch.
- `--ff-only` lets Git advance an undiverged branch and stops it from choosing a reconciliation.
- `git push -u origin clarify-health` publishes the branch and records what it tracks.

## Under the Hood

Git represents your repository as objects and refs. A *commit object* records the root of a file snapshot and the IDs of its parent commits. A *tree object* describes directory entries. A *blob object* holds file content. These objects have IDs derived from their contents. Direct refs hold object IDs. Symbolic refs name another ref; for example, `HEAD` normally names the checked-out branch. Git resolves the ref to find the tip and follow its history.

The configuration and the checked-out state are separate from those objects. A usual clone records the fetch location as `remote.origin.url` and creates a fetch *refspec*, a rule that maps names in one repository to names in another. In the lab, the default mapping is `+refs/heads/*:refs/remotes/origin/*`. Its left side matches server branches; its right side puts their local records under `origin/`. The `+` permits the local tracking refs to follow remote branches even when their history moves backward or sideways. It doesn't grant permission to force-push to the server.

Nothing runs continuously to keep that mapping fresh. Each command starts a Git process, reads the relevant configuration, and opens a connection if it needs one. Transport determines how the processes communicate. In the lab, Git can launch the server-side program as a local process; SSH can run it on another machine. Neither requires a persistent background sync process in your project.

```mermaid
sequenceDiagram
    participant C as Client
    participant U as Upload pack
    participant L as Local repo
    C->>L: Read remote and refspec
    C->>U: Discover server refs
    U-->>C: Return names and tips
    opt Object transfer is needed
        C->>U: Request needed history
        U-->>C: Send pack
        C->>L: Store received objects
    end
    C->>L: Record fetched tips
    C->>L: Integrate only for pull
```
1. `Client` reads the remote and refspec from `Local repo`. It needs both the address to contact and the rule for where to record the returned tips.
2. `Client` asks `Upload pack`, the serving side of a fetch, about refs in the other repository. Git's program for this role is `git-upload-pack`.
3. `Upload pack` returns names and object IDs for the requested refs. Those IDs let `Client` tell whether it already has the history it needs.
4. If `Client` needs objects, it requests them. The two sides can negotiate using the tips the client wants and commits it already has. This helps the server avoid sending history the client can already reach.
5. `Upload pack` sends a *pack* if needed: an encoding that can carry zero or more Git objects. A fetch can update a ref even without a pack, for example if you've already obtained its new tip through another branch.
6. `Client` first makes the received objects available in `Local repo`, then records fetched tips and updates matching remote-tracking refs. A name should not point to new history that Git hasn't stored.
7. `Client` integrates the fetched result in `Local repo` only for `git pull`, and only according to the selected integration mode. Plain fetch stops without changing the checked-out branch.

Git also writes fetched tip information to `FETCH_HEAD`, a file used to hand the fetch result to the integration step. It isn't another name for `origin/main`: a fetch can retrieve a branch explicitly without leaving the same tracking setup a clone creates. `FETCH_HEAD` is a record of the fetch, not where you commit your next change.

On a successful fast-forward pull, Git doesn't replay Maya's edits one by one. It compares the snapshots and updates the *index*, Git's staging record, and the *working tree*, the files you're editing. It advances the current branch to the fetched commit. If a local file change would be overwritten, Git can stop rather than replace it. Receiving objects and checking them out are separate operations, so a pull can fail to integrate even after its fetch succeeded.

Push has a different point of authority. With `git push -u origin clarify-health`, the client resolves local `refs/heads/clarify-health` to a commit ID. It connects to the repository's `git-receive-pack` service, learns which ref tips the receiver advertises, and proposes an update to `refs/heads/clarify-health`. For a new branch, there is no old tip to replace. When the receiving repository needs objects for the new tip, the client sends them in a pack. A commit already present at the destination doesn't need to be sent again just to give it another name.

The update request includes the expected old ref value as well as the proposed new value. For an existing branch, that gives the receiver a way to detect a race: if Maya advances the ref after the client learns its old value, the receiver can refuse to replace a tip that no longer matches. The receiving end checks the objects and enforces its own rules. A plain Git repository can use server-side configuration and hooks, which are programs invoked at specific Git events; a hosting service can enforce its own branch rules. Updating the ref is what publishes the tip. Merely sending a pack is not enough.

At this level, the useful process boundary is client versus server, even when both are on your laptop. Pack creation and unpacking may use additional processes or threads; the number isn't a property of fetch or push that your workflow should depend on. The guarantees you can reason about are which objects are available, which refs move, and whether the receiving end accepted the requested update.

### See It Yourself

Run the trace in the `orders` clone. For a fetch with an actual transfer, first make and push one more commit to `main` from `seed`. Without that change, the trace can show ref discovery without a pack being transferred.

```bash
# Lab only: observe the fetch service and protocol exchange.
GIT_TRACE=1 GIT_TRACE_PACKET=1 git -c protocol.version=2 fetch origin

git rev-parse main origin/main
git rev-parse --git-path FETCH_HEAD
git cat-file -t origin/main
git ls-remote origin refs/heads/main
```

Look for `git-upload-pack` in the local process trace and for `ls-refs` in the protocol version 2 exchange. When new history is needed, look for `want` lines, which identify requested objects. `git rev-parse main origin/main` lets you compare the two local tips after the fetch. `git cat-file -t` identifies the object pointed to by `origin/main`; for this branch it is a commit. `git ls-remote` makes a fresh query for the server ref rather than reading your local record. Keep trace logs from real repositories private: they can reveal repository paths, ref names and object IDs.

**Key points**
- Fetch refspecs map server ref names to local names; receiving objects doesn't check out files.
- Pull uses the fetched result to integrate history into the current branch.
- Push proposes an old-to-new ref update that the receiving end can reject.

## When the Shared Branch Moves

The most common surprise isn't a network fault. It's that someone else published a commit while you were working. Suppose you and Maya both contribute to `clarify-health`. You commit a new readiness message. Maya publishes a different change to the same feature branch before you push yours. The server's branch is no longer an ancestor of your proposed tip. An ordinary push refuses to replace that history.

```mermaid
flowchart TD
    A["Push feature branch"] -->|"Update refused"| H["Read the reported reason"]
    H -->|"History-related refusal"| B["Fetch origin"]
    H -->|"Access or policy refusal"| F["Check access or server rules"]
    B -->|"Compare both tips"| C["Inspect local and remote commits"]
    C -->|"Only remote is ahead"| D["Fast-forward local branch"]
    C -->|"Each side has commits the other lacks"| E["Coordinate and integrate"]
    C -->|"Fetched history permits the update"| F
```
1. `Push feature branch` tries to update the shared branch. If it is refused, read the reported reason. For a history-related refusal, `Fetch origin` refreshes local tracking refs without overwriting your branch.
2. `Fetch origin` gives `Inspect local and remote commits` a current comparison point. Inspect both sides so you know whether you missed a commit, have work to publish, or both.
3. `Fast-forward local branch` applies when only the remote side has new commits. Your local work is already in the fetched history, so there's nothing new of yours to push after the branch catches up.
4. `Coordinate and integrate` applies when both sides have new commits. Decide with your teammate how to combine the histories; don't discard their commits to make the push succeed.
5. `Check access or server rules` applies when the comparison permits an ordinary update but the server still refuses it. Verify that you're addressing the intended repository and have permission, and read the rejection for policy details. A concurrent update can also invalidate the comparison, so fetch again if the error reports a stale tip.

```bash
git switch clarify-health
git fetch origin

# Left is your branch; right is the fetched shared branch.
git log --left-right --oneline HEAD...origin/clarify-health

# Use this only when you intend a fast-forward, not a reconciliation.
git merge --ff-only origin/clarify-health
```

The three dots in this log select commits reachable from either tip but not both. `<` marks a commit found only on the left; `>` marks one found only on the right. If both kinds appear, `git merge --ff-only` won't combine the branches. If only left-side commits appear and both refs refer to the expected branch, your branch already contains the fetched tip. An ordinary push should be compatible with that history, barring a race or a server-side restriction.

The wrong response is to treat a refused push as permission to overwrite the server. `git push --force origin clarify-health` requests an update even when it isn't a fast-forward. If accepted, it can remove a teammate's commits from the branch's visible history. Don't run it to fix this example. If the branches have diverged and you need time to coordinate, you can publish your commits under a fresh name without changing the shared feature branch:

```bash
# Publish the current commits under a fresh name.
git push origin HEAD:refs/heads/clarify-health-review
```

This form uses a push refspec: the source on the left is your current commit, and the full destination name on the right is the branch to create. It does not set a new upstream. Choose an unused name; the command still makes an ordinary update request and can be refused.

A second surprise is treating old tracking refs as recent facts. If Maya deletes a finished feature branch from the server, your last `origin/` record can remain. Pruning removes local tracking refs that no longer have a matching source under the configured fetch mapping:

```bash
git fetch --prune origin
```

With the usual branch mapping, this does not delete your local feature branches. If a tracking ref disappears, check whether you still need the corresponding local work. Don't assume local commits were deleted or that your branch was merged just because its upstream is gone.

On a busy repository, the time between “I checked” and “the server received my request” matters. No local status command reserves a branch. A slow transfer has a different cause from a rejected update: a large binary committed to history can still need to be transferred even if a later commit deletes the file. Git transfers the objects needed to reconstruct history, not just the files visible at the tip. If the connection drops around the time of a push, check the branch with `git ls-remote` before assuming either success or failure.

**Key points**
- After a history-related rejection, fetch and inspect both tips before choosing what to do.
- A force push is a request to rewrite a ref, not a repair for being behind.
- Pruning a usual `origin/` ref doesn't delete the corresponding local branch.
- A comparison can become stale before the push reaches the server.

## What Remotes, Pull and Push Are NOT

```mermaid
flowchart LR
    A["Question about shared code"] --> B["What does the server have now?"]
    A --> C["Which branch receives changes?"]
    A --> D["Are my edits published?"]
    B --> E["Query the server ref"]
    C --> F["Check the current branch"]
    D --> G["Compare committed tips"]
```
1. `Question about shared code` can mean three different things. Identify which question you're asking before choosing a command.
2. `What does the server have now?` calls for `Query the server ref`. Reading `origin/main` is not enough because it may be stale.
3. `Which branch receives changes?` calls for `Check the current branch`. Pull integrates into the branch you're on, even if the command names a different branch on the server.
4. `Are my edits published?` calls for `Compare committed tips`. Check the committed history the destination ref points to, not whether you can see your edits in your editor.

### Not a Live View of the Server

`git branch -vv` and `git status` can report that you're ahead or behind an upstream. Those counts are relative to the upstream ref as stored locally. The commands don't ask the server whether someone pushed since your last fetch.

```bash
git rev-parse origin/main                  # Read the local record.
git ls-remote origin refs/heads/main       # Ask for the server ref.
```

`git ls-remote` reports advertised refs without integrating or downloading the branch's history. Use `git fetch origin` if you also need the objects to read the new commit or compare snapshots. Even a fresh server query is a point-in-time observation.

### Not a Way to Switch Branches

On `clarify-health`, `git pull --ff-only origin main` does not switch to or advance your local `main`. It fetches `main` from `origin` and tries to integrate that result into `clarify-health`. It may do nothing, move the feature branch, or refuse, depending on the histories. It is the wrong command if your intent is to update local `main`.

```bash
# Wrong for updating local main when clarify-health is checked out:
# git pull --ff-only origin main

# Right: choose the branch to move first.
git switch main
git pull --ff-only
```

Start with `git status --short` if you've been editing files. Git can carry some uncommitted changes across branch switches and can refuse a switch that would overwrite them. A clean working tree makes the result easier to predict.

### Not a File Upload or a Review Request

Push doesn't publish uncommitted working files or staged changes. Staging selects content for the next commit; only a commit attaches that content to history a branch can publish. A successful branch push also isn't a *pull request*, which is a hosting service's proposal to review and integrate changes into another branch.

```bash
git status --short
git log -1 --oneline clarify-health
git ls-remote origin refs/heads/clarify-health
```

Use `git status --short` to check for work not yet committed, `git log` to identify the local branch tip, and `git ls-remote` to identify the published tip. If those tips match but the expected edit isn't in that commit's snapshot, pushing the same branch again won't help. Commit the intended change first.

**Key points**
- Local ahead and behind counts don't query the server.
- Pull integrates into the current branch; it does not switch branches.
- Push sends committed history and requests ref updates; it neither uploads loose files nor opens a review.

## Putting It All Together

For the order service, the normal routine takes two decisions: what changes to bring in, and where to send your own. Keep `main` as a local copy you can fast-forward. Put new work on a feature branch so publishing it does not require updating the shared `main`.

```mermaid
flowchart LR
    A["Clean local main"] --> B["Pull with --ff-only"]
    B -->|"Succeeded, with or without a branch move"| C["Create feature branch"]
    B -->|"Failed"| H["Stop and diagnose the pull"]
    C --> D["Edit and commit"]
    D --> E["Push feature branch"]
    E -->|"Accepted"| F["Verify published tip"]
    E -->|"Refused"| G["Read error and inspect"]
```
1. `Clean local main` is the starting point. Verify the current branch and check for uncommitted changes before updating it.
2. `Pull with --ff-only` fetches and fast-forwards local `main` if it is behind and the update can be applied. If local `main` already contains the fetched tip, it does not move. If the pull fails, diagnose it before creating the feature branch.
3. `Create feature branch` gives your work a separate ref that starts at the updated `main` tip.
4. `Edit and commit` makes your Java change part of Git history. Run the project check before you commit so you know what you're publishing.
5. `Push feature branch` proposes an update to the corresponding shared ref and can set its upstream on the first successful push.
6. `Verify published tip` checks that the destination points to the commit you intended to share. This doesn't imply `main` changed.
7. `Read error and inspect` means diagnosing a refused push: check the reported reason, and fetch and compare if the history has moved. Retry only when you understand what the next update asks the server to do.

In the lab, try the routine with a new branch. The Java launcher can run this single source file directly; no Maven or Gradle build is needed for the example.

```bash
git status --short
git switch main
git pull --ff-only
git switch -c simplify-health-message

# Edit the health message, then check the exact file you're changing.
java src/main/java/com/example/orders/OrderHealth.java
git diff -- src/main/java/com/example/orders/OrderHealth.java
git add src/main/java/com/example/orders/OrderHealth.java
git diff --cached
git commit -m "Simplify the order health message"

git push -u origin simplify-health-message
git rev-parse simplify-health-message
git ls-remote origin refs/heads/simplify-health-message
```

Run this in stages: if the initial status shows unfinished edits, stop and decide where they belong. If the pull refuses, resolve why `main` can't fast-forward before using it as the base. If the push succeeds, the two tip checks should identify the commit you published unless someone has already advanced the server branch.

The model to take to a team repository is simple: use fetch to learn, integrate when you're ready to move your branch, and push when you're ready to ask the server to move its branch. Each action has a different effect, so check the relevant ref rather than trying to infer what happened from the files on disk.

**Key points**
- Check the current branch before pulling and the destination before pushing.
- Use `git pull --ff-only` to keep local `main` current without choosing a merge for you.
- Publish committed work to a feature branch and verify its destination tip.
