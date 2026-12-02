# How Git Stores History

On Monday, your Java shipping service charges 500 cents. That version is in Git, so you can find it even after you change the source file.

On Tuesday, you change the fee to 700 cents and stage the file. Staging means selecting a version for the next commit, a record of the project's files at a particular point. Before you commit, you try 900 cents in the same file without staging it again.

Recompile and run the application and it prints `900`. Make an ordinary commit and Git records `700`. Neither result is wrong: the compiler reads the file on your disk, while Git records the version you selected.

To explain where all three values went, you need two ideas. A snapshot describes the files recorded at one point. A parent is an earlier commit that a new commit builds on. Git stores enough information to recover each snapshot and follow the parent links between them.

**Git history is a graph of commits connected by parent links, with each commit pointing to a snapshot of the files Git recorded.**

## From a File to a Commit

A repository is Git's stored objects and the records it uses to find them. In this exercise, the repository lives in `.git`, inside the project directory. The *working tree* is the project’s files and directories on disk, including local edits, untracked files, and ignored files. The *index*, also called the staging area, represents the files and versions selected for the next ordinary commit.

A branch is a movable name that points to a commit. The exercise uses one branch, `main`. When you make a commit on `main`, Git advances that name to the new commit. The previous commit still exists and the new one points back to it.

```mermaid
flowchart LR
    W["Working tree"] -->|"git add"| I["Index"]
    I -->|"git commit"| C["New commit"]
    B["Branch main"] -->|"points to"| C
```

1. `git add` takes the selected version from **Working tree** and records it in **Index**. Editing the file again does not automatically update that selection.
2. `git commit` records a **New commit** from **Index**. The index describes the whole proposed snapshot, not just the paths you added since the last commit.
3. **Branch main** points to **New commit** after the commit succeeds. The branch is a name for the latest commit on that line of work, not another copy of its files.

### Record the 500-cent baseline

Start in a directory where `shipping-fees` does not yet exist. These commands use Bash and a JDK. The initialization command explicitly chooses SHA-1 for object IDs and the `files` format for branch references so that the disk paths shown later match the exercise. An object ID is the name Git computes for a stored record.

```bash
git init --initial-branch=main --object-format=sha1 --ref-format=files shipping-fees
cd shipping-fees
git config --local user.name "Ada Developer"
git config --local user.email "ada@example.com"

fee=src/main/java/com/example/shipping/ShippingFee.java
mkdir -p src/main/java/com/example/shipping build/classes
printf '/build/\n' > .gitignore
```

Save this as `src/main/java/com/example/shipping/ShippingFee.java`. The application prints a single fee in cents so you can tell which source version you compiled.

```java
package com.example.shipping;

public final class ShippingFee {
    public static void main(String[] args) {
        System.out.println(cents());
    }

    static int cents() {
        return 500;
    }
}
```

The `.gitignore` file holds patterns for paths Git should normally leave out when it looks for new files to add. Here, `/build/` matches the top-level build directory. The source and the ignore rule belong in history; the compiled classes can be rebuilt from the source.

```bash
javac -d build/classes "$fee"
java -cp build/classes com.example.shipping.ShippingFee

git add -- .gitignore "$fee"
git diff --cached
git commit -m "Add shipping fee calculator"
```

The application prints `500`. Before the commit, `git diff --cached` shows the staged files as additions because the branch has no previous snapshot. After the commit, both files are still in the index. Git did not empty a queue; it recorded a snapshot. That is why you can later stage just the Java file and still keep `.gitignore` in the next commit.

**Key points**
- The working tree is what you edit and compile; the index is what an ordinary commit records.
- The index describes a full snapshot, even when you stage only one changed path.
- A branch points to a commit; it does not contain a second copy of the project.

## Inspect the Three Versions

Stage the 700-cent change, then edit the file again without calling `git add`. The two `sed` commands make the edits reproducible without depending on an editor or on platform-specific in-place flags.

```bash
sed 's/return 500;/return 700;/' "$fee" > build/ShippingFee.java
mv build/ShippingFee.java "$fee"
git add -- "$fee"

sed 's/return 700;/return 900;/' "$fee" > build/ShippingFee.java
mv build/ShippingFee.java "$fee"
```

`HEAD` is Git's name for your current position. In this exercise, it refers to `main`, so before you commit again, `HEAD` resolves to the 500-cent commit. You now have three versions of one path.

```mermaid
flowchart TB
    H["Current commit: 500"] -->|"git diff --cached"| I["Index: 700"]
    I -->|"git diff"| W["Working tree: 900"]
```

1. **Current commit: 500** is the baseline because you have not made another commit yet.
2. `git diff --cached` compares **Current commit: 500** with **Index: 700**, so it shows the change the next ordinary commit will record.
3. Plain `git diff` compares **Index: 700** with **Working tree: 900**, so it shows your unstaged experiment, not the proposed commit.

### Review what you will record

The wrong way to answer “what will I commit?” is to run plain `git diff` and read the last value you see. That command is useful, but it answers a different question.

```bash
git diff -- "$fee"           # Wrong check for the next commit: compares 700 to 900.
git diff --cached -- "$fee"  # Right check: compares 500 to the staged 700.
git show ":$fee"             # Read the complete staged file.
git show "HEAD:$fee"         # Read the complete file in the current commit.
```

A path after a colon selects a file version. In `HEAD:path`, the version comes from the current commit. In `:path`, it comes from the index. Use the full-file view when a small diff does not give you enough context to review the change.

If 900 cents is what you intend to ship, stage the file again and review the staged diff again. In this exercise, 700 cents is intentional. Test that exact source by copying it from the index into an ignored scratch directory. Keep the compiled classes separate so you cannot accidentally run a class from an earlier build.

```bash
mkdir -p build/staged-src build/staged-classes
git show ":$fee" > build/staged-src/ShippingFee.java
javac -d build/staged-classes build/staged-src/ShippingFee.java
java -cp build/staged-classes com.example.shipping.ShippingFee

git commit -m "Set shipping fee to 700 cents"
git status --short -- "$fee"
```

The scratch build prints `700`. After the commit, the status command still reports an unstaged modification: the working file contains `900`, and the index and current commit both contain `700`. Committing does not overwrite the file you are editing.

For this single-class program, compiling the staged file is enough to demonstrate the distinction. In a service with dependencies, resources, and several changed files, testing one extracted file would miss interactions. Test the recorded snapshot in a clean build rather than treating a successful run from a mixed working tree as evidence that the commit builds.

**Key points**
- `git diff` compares tracked working files with the index; `git diff --cached` compares the index with `HEAD`.
- `git show ":path"` reads the staged version even if the working file has changed again.
- A successful local build only tests the source and inputs that build actually read.

## Under the Hood

When `git init` creates this repository, it sets up places for objects and names, but it does not create a commit. `.git/HEAD` contains `ref: refs/heads/main`. This is a *symbolic reference*: it names another reference instead of storing an object ID directly. Until the first commit, `HEAD` names `main`, but `main` has no commit ID yet.

Git's object database stores immutable records. A **blob** holds file contents. A **tree** describes a directory through entries that contain a name, a mode, and an object ID. For ordinary source files, an entry points to a blob; for a subdirectory, it points to another tree. A **commit** identifies the root tree, records zero or more parent commit IDs, and stores metadata such as author, committer, and message. The root tree is the entry point for reading all the files in the snapshot.

The object database stores the records; references give you places to start looking for them. In this exercise, `refs/heads/main` is the branch reference. The commit does not need to know that `main` points to it.

```mermaid
sequenceDiagram
    participant D as Dev
    participant G as Git
    participant I as Index
    participant O as Objects
    participant R as Refs
    D->>G: git add fee path
    G->>O: Store fee blob
    G->>I: Record path and blob ID
    D->>G: git commit
    G->>R: Resolve parent from HEAD
    G->>I: Use staged entries
    G->>O: Store trees and commit
    G->>R: Advance main
```

1. **Dev** runs `git add` for the fee path. **Git** reads the selected working file to determine what to stage.
2. **Git** makes the fee blob available in **Objects**. If the same blob already exists, Git can reuse it.
3. **Git** records the path, mode, and blob ID in **Index**. The staged selection now identifies content independently of the working file.
4. **Dev** runs `git commit`. **Git** starts a new command that can use the index saved by `git add`.
5. **Git** resolves `HEAD` through **Refs** to identify the parent. On the first commit there is no parent; on the second, the 500-cent commit is the parent.
6. **Git** uses the staged entries in **Index** to determine which files and versions belong in the new snapshot.
7. **Git** writes or reuses the directory trees in **Objects**, then writes a commit that identifies the root tree and the parent, if there is one.
8. **Git** advances `main` in **Refs** to the new commit. This happens after the objects it points to are available.

### How `git add` names the bytes

Git's `add` command is a built-in, with `cmd_add` as its entry point in the Git source. For the Java file, it reads the content and applies any configured conversion for that path before storing it. Line-ending normalization is one example. The blob represents the bytes Git stages, which need not match the working file byte for byte if a conversion is configured.

An object ID is a hash, a fixed-length value computed from bytes. Git hashes an uncompressed representation: the object type, a space, the decimal payload length in bytes, a zero byte, and the payload. For a blob, the payload is the file content. The filename is not in that input. Two paths staged with identical content can therefore point to the same blob. Changing `700` to `900` changes the content; renaming the file without changing its content changes a tree entry, not the blob.

A *loose object* is an object stored in its own compressed file rather than in a collection of objects. For the SHA-1 format used here, the full object ID is 40 hexadecimal characters. Git uses the first two as a directory name under `.git/objects` and the rest as the filename. The on-disk compression saves space, but it is not what gives the object its ID.

The ordinary `.git/index` is a binary file. Its entries associate paths with modes and object IDs, and can also cache file information such as size and modification time to help Git detect when a path needs a closer look. Those cached details are not part of the recorded snapshot. To publish an index update, Git uses an index lock file and replaces the index with the completed version. Another command trying to write the index at the same time can fail to acquire the lock rather than overwrite the first command's work.

### How `git commit` publishes the snapshot

The `commit` built-in, whose entry point is `cmd_commit`, takes the selected paths and blob IDs from the index for a plain `git commit` like the ones in this exercise. Git builds directory trees from the staged paths, from the deepest directories up to the root. When a directory's names, modes, and object IDs have not changed, its existing tree can be reused. In the second commit, the Java file gets a new blob and the directory trees along its path change, but the `.gitignore` entry still points to the original blob.

Git then writes the commit object. Its payload includes the root tree ID, any parent IDs, the author and committer identities and timestamps, and the commit message. The first commit has no `parent` line; the second has one. The root tree alone cannot identify a commit: two commits can describe the same files yet have different parents or messages and therefore different commit IDs.

Only after the new commit exists does Git update the branch reference. With the files backend used here, that update protects the reference with a lock and checks the expected old value. That check matters when two processes try to advance the same branch: the later process must not silently overwrite a newer tip using an old assumption. A normal local repository also keeps a *reflog*, a local record of reference movements. That record is distinct from the parent links stored in commits.

`git add` and `git commit` are separate native processes. No Java thread or background Git server needs to retain the index between them. The first process saves its selection on disk; the second loads that selection and publishes a new branch tip. Because `git add` already stored the content as a blob and the index records that blob's ID, your editor can change the working file while the index still selects the older version.

### See It Yourself

Read the three stores separately. `git ls-files --stage` prints the index entry. `git cat-file` reads objects, and `git symbolic-ref` shows what `HEAD` names.

```bash
git ls-files --stage -- "$fee"
git symbolic-ref HEAD
git rev-parse HEAD 'HEAD^'

git cat-file -p HEAD
git cat-file -p 'HEAD^{tree}'
git ls-tree -r HEAD

fee_blob=$(git rev-parse "HEAD:$fee")
git cat-file -t "$fee_blob"
git cat-file -s "$fee_blob"
git cat-file blob "$fee_blob"
```

In the index listing, look for the Java path and its object ID. That ID matches `fee_blob` after the 700-cent commit. `git symbolic-ref HEAD` prints `refs/heads/main`. `HEAD^` means the first parent of `HEAD`; its ID matches the `parent` line printed for the second commit. The root tree shows `.gitignore` and `src`; the recursive listing follows `src` down to the Java file. The final commands report the fee object's type, its payload size, and the source containing `return 700;`.

```bash
git rev-parse 'HEAD^:.gitignore' 'HEAD:.gitignore'
ls ".git/objects/${fee_blob:0:2}/${fee_blob:2}"
```

The first line prints the same `.gitignore` blob ID twice, even though it looks in two different commits. The `ls` command locates the Java blob if it is still loose, as it normally is in this fresh exercise. If the object has been packed, that individual file can be absent while `git cat-file` still reads the blob.

**Key points**
- Blobs store content, trees connect names to objects, and commits connect snapshots to history.
- Git hashes an object's type and payload; a blob does not store the file's path.
- Git writes the objects before it advances the branch reference that makes the commit current.

## When History Gets Expensive

Storing snapshots does not mean copying every file into every commit. Unchanged content already has an object ID, so the next snapshot can refer to the same object. That saves space on unchanged files. Even a small edit can create a new loose blob for the entire changed file, so repeated edits to a large file can still be expensive.

Suppose a build produces a large ZIP and someone commits it. The next commit deletes it. The working tree gets smaller, but the older snapshot still needs the ZIP. Git calls an object *reachable* when it can follow links from a retained starting point, such as a branch reference, to find that object.

```mermaid
flowchart LR
    R["Branch main"] --> C["Commit deleting the ZIP"]
    C -->|"parent"| P["Commit adding the ZIP"]
    P --> S["Older snapshot"]
    S --> B["ZIP blob"]
```

1. **Branch main** points to **Commit deleting the ZIP**. Its own snapshot no longer contains the archive.
2. **Commit deleting the ZIP** still points to **Commit adding the ZIP** as its parent. Deleting a path does not delete earlier commits.
3. **Commit adding the ZIP** points to **Older snapshot**, which records the files present when the archive was added.
4. **Older snapshot** points to **ZIP blob**. Git can still reach the bytes from `main`, so normal cleanup cannot discard them.

### Keep generated output out of the snapshot

Use the Java build output to see the right boundary. There is no reason to keep a generated JAR in source history when the build can produce it again.

```bash
jar --create --file build/shipping-fees.jar -C build/classes .

# Wrong: git add -f -- build/shipping-fees.jar  # Overrides the ignore rule.
git check-ignore -v -- build/shipping-fees.jar  # Right: verify the rule that keeps it out.
git ls-files -- build/                        # No output means there are no index entries under build/.
```

The ignore rule prevents ordinary adds of new build files. It does not remove files that are already tracked, and adding an ignore rule later does not alter any existing commit. The same storage rule applies to credentials: deleting one from the latest snapshot does not remove it from earlier snapshots. If a real credential was committed, revoke or rotate it; do not count a deletion commit as containment.

### Distinguish compression from removal

Git can consolidate objects into a *packfile*, which stores many objects together. A companion `.idx` file lets Git find packed objects by ID. A pack can store an object as a *delta*, a compact description of how to reconstruct it from another object. That is a storage optimization, not a change to the snapshot model. Git still returns the full object contents for the same ID.

Packing trades fewer individual files and potentially less disk usage for work to find useful deltas, write the pack, and reconstruct objects when needed. In a repository that accumulates large archives, that work can show up as CPU, memory, or disk pressure during maintenance. A full clone also generally needs the reachable history it requests, not just the files in the latest snapshot. Repeated versions of already compressed build output can offer little useful redundancy.

```bash
git count-objects -vH
```

Use this command to distinguish loose-object usage from packed-object usage before diagnosing repository growth. Repacking can change the physical size, but it cannot make a reachable large blob eligible for removal. Even after an object becomes unreachable from a branch, other references or local reflogs may still retain it, and cleanup need not remove it immediately.

**Key points**
- Removing a file from the latest snapshot does not remove its earlier contents from history.
- Ignore rules keep new generated files out of ordinary adds; they do not remove tracked files.
- Packing changes the storage representation, not which snapshots Git can recover.

## What Git History Is NOT

### A Stack of Patches

A *diff* is a description of differences between two inputs. Git can show the change from one commit to another, but the displayed diff is computed from the snapshots. Git does not have to replay every edit since the first commit to read the current fee.

```mermaid
flowchart LR
    A["500-cent snapshot"] --> D["Computed diff"]
    B["700-cent snapshot"] --> D
```

1. **500-cent snapshot** supplies the old file version to **Computed diff**.
2. **700-cent snapshot** supplies the new file version to **Computed diff**.
3. **Computed diff** is the result of comparing those inputs. Git reports the changed line; the resulting text is not the stored commit.

```bash
git diff 'HEAD^' HEAD -- "$fee"
git show "HEAD:$fee"
```

The first command compares two recorded snapshots and shows the change from `500` to `700`. The second reads the 700-cent file directly. Neither needs the 900-cent working file. You can compare nonadjacent commits the same way: choose the two snapshots that answer your question.

### A Backup of Every Local File

Git can recover the versions you recorded. It cannot promise to recover every edit you typed, every note in the project folder, or the classes from a local build. In this exercise, the 900-cent experiment is in the working tree, but not in either commit. Running the application from that source does not put it in Git.

```bash
git diff -- "$fee"
git ls-tree -r HEAD -- build/
```

The first command still finds the 900-cent experiment as an unstaged change. The second finds no `build/` entries in the current snapshot. It is searching the commit's tree, not the project directory on disk.

### A Timeline Sorted by Clock Time

Commit times tell you what was recorded in the author and committer metadata. Parent IDs tell you which commits a commit builds on. The two answer different questions. A machine with a wrong clock can record an earlier timestamp on a child than on its parent without changing their relationship.

```bash
git log -2 --format='%h %p %aI %cI %s'
```

Each line asks Git to print the abbreviated commit ID, abbreviated parent IDs, author time, committer time, and message subject. The 700-cent commit identifies the 500-cent commit as its parent. The first commit has no parent ID. Use those links, not the timestamps, to determine ancestry.

**Key points**
- Git computes a diff from the versions you ask it to compare.
- A commit records selected files, not everything in the project directory.
- Parent links define ancestry; timestamps describe the recorded times.

## Putting It All Together

Before you commit, ask: “Does the index describe the change I intend to record?” After you commit, ask: “Can I read the expected version from the commit itself?” These checks catch different problems. The first catches a stale or accidental staging choice. The second confirms what Git actually recorded, independently of what is still open in your editor.

```mermaid
flowchart TD
    W["Edit and test"] --> I["Stage named paths"]
    I --> V["Review the staged diff"]
    V --> Q{"Does it match what you tested?"}
    Q -->|"No: change what's staged"| I
    Q -->|"No: keep what's staged"| T["Test the staged snapshot"]
    T --> V
    Q -->|"Yes"| C["Commit"]
    C --> H["Inspect HEAD"]
```

1. **Edit and test** the change in your working tree so you know what behavior you intend to record.
2. **Stage named paths** to select the files and versions that belong together.
3. **Review the staged diff** to see what the index proposes to change relative to the current commit.
4. **Does it match what you tested?** Check the proposed content against the version you validated, not just against the filenames you remember editing.
5. If **No**, either change what is staged or test the staged snapshot without restaging. Then review the staged diff again.
6. If **Yes**, **Commit** the selected snapshot so Git records it and advances your branch.
7. **Inspect HEAD** when you need to confirm what was recorded. It resolves to the new commit even if your working tree has extra edits.

Finish by proving that the 500-cent version is still usable. Read it from the parent commit into a scratch directory and compile it without replacing your working file.

```bash
mkdir -p build/history-src build/history-classes
git show "HEAD^:$fee" > build/history-src/ShippingFee.java
javac -d build/history-classes build/history-src/ShippingFee.java
java -cp build/history-classes com.example.shipping.ShippingFee
```

This build prints `500`. The current commit still contains `700`, and the working file still contains `900`. You did not move the branch or restore a file over your local edits. Git followed the parent link, walked that commit's tree to the Java path, and returned the blob stored for it.

**Key points**
- Stage deliberately, then review the index before committing.
- Read a committed file with `git show "revision:path"` without replacing a working file.
- When versions disagree, identify what you are reading: the working tree, the index, or a commit.
