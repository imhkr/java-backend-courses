# Git Hooks and Commit Conventions

On Monday, the payments team merges three changes to its Java service. The commit subjects are `updates`, `fix tests`, and `one more thing`. On Friday, an on-call engineer needs to know which change stopped duplicate refund requests. The history gives her three patches to open and no good place to start.

The team agrees to write subjects such as `fix(refunds): reject duplicate requests`. The first week goes well. Then a developer makes a commit from an IDE, forgets the format, and finds out only after pushing. The rule is clear; the feedback arrives at the wrong time.

A Git hook is a program Git calls at a particular point in an operation. The team adds a `commit-msg` hook that checks the proposed message on the developer’s machine. The IDE can now show the error before the commit exists, and the developer can fix the message without rewriting a branch.

But a fresh clone does not automatically run that hook. And the team’s hosting service creates a new commit when it squash-merges a pull request, combining the branch changes into one commit on the target branch. That new commit needs its own check: it never passes through the developer’s hook.

**A commit convention is an agreed message format, and Git hooks give you an early place to check it while repository rules decide what may enter shared history.**

## Decide What the Message Must Say

A commit message has a **subject**, the first line, and an optional **body**, the explanation after a blank line. Choose a subject format that helps a reader decide whether to inspect the patch. For the payments service, use `type(scope): summary`: `type` says what kind of change it is, `scope` names the affected area, and `summary` describes what changed.

This team allows four types: `feat` for a new capability, `fix` for a correction, `test` for a test-only change, and `docs` for documentation. It requires a scope, such as `refunds` or `payment-api`, rather than trying to infer one from the files. This is a team convention inspired by Conventional Commits, not an implementation of that full specification. In particular, it does not accept a breaking-change marker in the subject or promise that a release tool understands its messages.

```mermaid
flowchart LR
    A["Type: fix"] --> B["Scope: refunds"]
    B --> C["Summary: reject duplicate requests"]
    C --> D["Body: explain why"]
```
1. **Type: fix** tells the reader this commit corrects behavior rather than introducing a new capability.
2. **Scope: refunds** narrows the search to the part of the service that handles refunds.
3. **Summary: reject duplicate requests** says what the service does differently. Read the first three boxes together as `fix(refunds): reject duplicate requests`.
4. **Body: explain why** gives the reader context that the subject cannot carry. It starts after a blank line and is optional.

The difference between a useful message and a merely valid one is easiest to see when a request times out. `fix(refunds): update handler` fits the format but does not help an on-call engineer. The message below explains why the change matters even though a caller may have received no response.

```bash
git commit \
  -m 'fix(refunds): reject duplicate requests' \
  -m 'A caller can retry after a timeout even when the first refund was accepted. Reject a second request with the same refund key before calling the provider.'
```

Git separates the two `-m` values into paragraphs. The first becomes the subject; the second gives a future reader a reason to preserve the behavior when refactoring. The hook will check the subject’s shape, not whether the refund key is correct. That still takes a reviewer and a test. A narrower check is easier to explain and less likely to reject good work for reasons the author cannot see.

Before writing the hook, decide which history people will read. This team uses the subject of the squash commit on `main` as the record of the change. Local subjects matter for review, but they do not all become permanent entries on `main`. That distinction tells you what the hook should check and what the repository must check separately.

**Key points**
- Use the subject to identify the change and the body to explain why it exists.
- Document the exact format you accept; a familiar-looking prefix is not a full specification.
- Decide which commit reaches `main` before choosing what to enforce.

## Build a Hook the Team Can Share

A **tracked file** is a file stored in Git history. Put the hook and its checker in tracked files so changes to the rule can be reviewed alongside the Java service. Git’s default hook directory belongs to local repository metadata, not the tracked project tree. To run the checked-in hook, each developer sets `core.hooksPath` in their local repository configuration.

Keep the checker separate from the hook. The checker accepts an already selected subject as a single argument. The hook adapts a Git message file to that interface. A build job or an administrator can then use the same checker on an actual commit subject without fabricating a message file.

```mermaid
flowchart LR
    G["Git"] --> H["commit-msg"]
    F["Message file"] -->|Contents read by hook| H
    H -->|First eligible line| C["check-commit-subject"]
    C --> V{"Valid subject"}
    V -->|Yes| A["Allow commit"]
    V -->|No| R["Reject commit"]
```
1. **Git** starts **commit-msg** and gives it the path to the proposed message.
2. **commit-msg** reads the **Message file**. It skips blank lines and lines beginning with `#`, as expected by this repository’s standard message template and cleanup setup.
3. **commit-msg** passes the first remaining line to **check-commit-subject**. The checker receives one string and does not open the editor or inspect source files.
4. **check-commit-subject** evaluates **Valid subject** against the team’s format.
5. **Valid subject** leads to **Allow commit** when the checker exits with status zero. Git can continue, but the check does not guarantee that later steps, such as signing, will succeed.
6. **Valid subject** leads to **Reject commit** when the checker exits with a nonzero status. The diagnostic tells the author what to change.

An **exit status** is the number a process returns to its caller: zero means success, and nonzero means failure. Save the checker as `scripts/check-commit-subject`. It uses a regular expression, a pattern that describes acceptable text. The anchors `^` and `$` require a match from the start of the subject to the end.

```bash
#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf '%s\n' 'Usage: check-commit-subject "type(scope): summary"' >&2
    exit 2
fi

subject=$1

case "$subject" in
    *'
'*)
        printf '%s\n' 'Commit subject must be one line.' >&2
        exit 1
        ;;
esac

pattern='^(feat|fix|test|docs)\([a-z][a-z0-9]*(-[a-z0-9]+)*\): [^[:space:]](.*[^[:space:]])?$'
if printf '%s\n' "$subject" | LC_ALL=C grep -Eq "$pattern"; then
    exit 0
fi

printf '%s\n' \
    'Commit subject must be type(scope): summary.' \
    'Allowed types: feat, fix, test, docs.' \
    'Example: fix(refunds): reject duplicate requests' >&2
exit 1
```

The checker requires a lowercase scope that starts with a letter; later characters can include digits and hyphen-separated segments. It requires a nonempty summary without leading or trailing whitespace. `LC_ALL=C` makes the character ranges and whitespace check independent of the developer’s locale. The separate newline check matters because `grep` normally checks one line at a time: without it, one valid line could make a multiline argument pass.

Save the adapter as `.githooks/commit-msg`. Git passes the message file path as the first argument. Quote it because a path can contain spaces. For a normal commit in a working tree, Git runs the hook from the working tree root, so `./scripts/check-commit-subject` resolves inside the checkout being committed.

```bash
#!/bin/sh
set -eu

message_file=$1
subject=$(LC_ALL=C awk '!/^#/ && /[^[:space:]]/ { print; exit }' "$message_file")
exec ./scripts/check-commit-subject "$subject"
```

Here `exec` replaces the hook shell with the checker. The exit status that Git sees is the checker’s own. The adapter deliberately does not rewrite the message. It approximates the team’s message cleanup, not every possible Git configuration: for instance, a different comment marker or cleanup mode can change what Git stores. If you want to support those configurations, test them explicitly rather than expanding this pattern until it appears to handle them.

On a POSIX shell, from the project root, make both files executable, stage them, and opt in locally:

```bash
chmod +x .githooks/commit-msg scripts/check-commit-subject
git add .githooks/commit-msg scripts/check-commit-subject
git config --local core.hooksPath .githooks
git ls-files --stage -- .githooks/commit-msg scripts/check-commit-subject
```

The staged entries should show mode `100755`, which records the executable bit in Git. Teammates who clone the repository already have the tracked files; they still need the `git config --local` step. Review what the scripts do before enabling them. They run with the permissions of the account that launched Git.

You can check the checker by itself without making a commit. The first command is silent and exits zero. The second prints the format diagnostic and exits one.

```bash
./scripts/check-commit-subject 'fix(refunds): reject duplicate requests'
./scripts/check-commit-subject 'fixed the refund tests'
```

**Key points**
- Track the hook and checker, then enable the hook path separately in each clone.
- Keep Git’s message-file handling separate from the subject rule.
- Use a short diagnostic and a nonzero exit status to make rejection actionable.

## Under the Hood

Start with `git commit -m 'fix(refunds): reject duplicate requests'`. The shell hands Git a command-line argument; it does not call the hook itself. Git’s `commit` implementation resolves the repository and the effective configuration for that invocation. There is no installation step that registers a long-lived listener. On each commit, Git looks for the hooks it is about to run.

Git also prepares the **index**, the data structure that records the version of each path selected for the next commit. With an ordinary `git commit` and no path arguments, that selection comes from what you staged. A hook that checks the message does not prove anything about those selected file contents.

The diagram shows the ordinary successful path with `-m` and with each named hook installed. A hook that is absent or not executable is not run. Hook code executes in a child process, and Git waits for its result before moving on.

```mermaid
sequenceDiagram
    participant S as Shell
    participant G as Git
    participant H as Hooks
    participant F as Message file
    participant R as Repository
    S->>G: Run commit with subject
    G->>R: Prepare index
    G->>H: Run pre-commit
    H-->>G: Return status
    G->>F: Write proposed message
    G->>H: Run prepare-commit-msg
    H-->>G: Return status
    G->>H: Run commit-msg
    H->>F: Read proposed subject
    H-->>G: Return status
    G->>R: Write commit and update HEAD
    G->>H: Run post-commit
    G-->>S: Return commit result
```
1. **Shell** starts **Git** with the subject supplied by `-m`. Git reads the applicable configuration, including `core.hooksPath`.
2. **Git** prepares the index in **Repository** so it knows the snapshot it intends to record. At this point it has not created the new commit.
3. **Git** runs **Hooks** at `pre-commit`, before writing the proposed message for this commit. A check on staged files belongs here, not a check on the subject.
4. **Hooks** returns a status to **Git**. A nonzero result aborts the commit at this stage.
5. **Git** writes the proposed text to **Message file**, normally named `COMMIT_EDITMSG` in the repository’s Git directory. That file lets Git and its child processes pass the message around without putting the whole message on a command line.
6. **Git** runs **Hooks** at `prepare-commit-msg` and passes the message file and its source. For `-m` the source is `message`. This hook can edit that file before the author sees it in an editor.
7. **Hooks** returns a status to **Git**. A nonzero result aborts the commit. On a commit that opens an editor, Git launches it after this step and waits for it to close. The `-m` path shown here does not need an editor.
8. **Git** runs **Hooks** at `commit-msg`, passing the message file path. This is the first of these hook points where an editor, if used, has already closed.
9. **Hooks** reads the proposed subject from **Message file**. In this lesson the hook uses `awk` to find a candidate subject and delegates the format check to the script.
10. **Hooks** returns a status to **Git**. A nonzero result stops the operation before Git writes the new commit object. A zero result lets Git continue with its own message cleanup and checks.
11. **Git** records the commit in **Repository** and updates `HEAD` by updating the branch it points to, or `HEAD` itself if no branch is checked out. The commit object stores the resulting message, the identifier of the snapshot tree, the parent commit identifiers if any, and author and committer metadata. The tree represents the recorded paths and contents.
12. **Git** invokes **Hooks** at `post-commit` after recording the commit. This hook can notify another tool, but its exit status cannot veto a commit that already exists.
13. **Git** returns the commit result to **Shell**. If `commit-msg` rejected the message, the branch still points to its previous commit and you can normally retry with the same staged change.

The waiting is important. These hooks are not work submitted to a background thread. Git starts the hook as a program and waits for it to finish. In the sample hook, the shell runs `awk`, then replaces itself with the checker, which runs `grep`. When Git runs `commit-msg`, it waits for the validation decision before writing the commit, so that invocation adds the hook’s running time to the operation. A network request in `commit-msg` turns a local operation into one that can stall on a remote service.

Git’s `--no-verify` option skips `pre-commit` and `commit-msg` for `git commit`. It does not skip `prepare-commit-msg`. That distinction explains what happens during debugging, but moving validation into `prepare-commit-msg` does not make it mandatory. A developer still controls the local hook configuration and can create commits on another machine. Use `prepare-commit-msg` to help draft a message, not as a workaround for enforcement.

### See It Yourself

Run the following in a disposable clone after making the hook files and checker available there. `GIT_TRACE=1` enables Git’s execution trace. Look for the child invocation of `.githooks/commit-msg` and the message path passed to it. An empty commit is a commit with no change to the recorded file tree; `--allow-empty` permits it so you can isolate the message check from staging.

```bash
git config --local core.hooksPath .githooks
git config --show-origin --get core.hooksPath
git rev-parse HEAD

GIT_TRACE=1 git -c commit.gpgSign=false commit --allow-empty -m 'updates'
git rev-parse HEAD

GIT_TRACE=1 git -c commit.gpgSign=false commit --allow-empty \
  -m 'test(refunds): verify hook execution'
git log -1 --format='%s'
```

Run the commands individually if your shell exits on a failed command. The first commit should fail and the two `git rev-parse HEAD` calls should report the same identifier. The second commit should succeed and `git log -1 --format='%s'` should show `test(refunds): verify hook execution`. The temporary `-c commit.gpgSign=false` setting isolates this exercise from signing configuration without changing the clone’s stored settings.

**Key points**
- `commit-msg` sees the proposed message after editing and before Git writes the commit.
- The hook returns a process exit status; Git waits for it on the commit path.
- `post-commit` can report a result but cannot undo or reject it.

## Enforce the Right Thing on the Server

A **required check** is a result the hosting service must see before it allows a merge. Use a required check for the policy that matters to `main`. For squash merges, checking only the latest branch commit gives the wrong guarantee: the host creates a new commit and can use different text for its subject.

Here is the wrong check for this team’s policy. `%s` asks Git for a commit subject, and `-1` limits the log to one commit. The command checks that one string faithfully; the problem is where it gets the string.

```bash
# Wrong for squash merges: HEAD is not the final squash commit.
./scripts/check-commit-subject "$(git log -1 --format=%s HEAD)"
```

On GitHub, a **pull request** proposes merging a branch and has a title reviewers can edit. Configure the repository to offer squash merges and default the squash subject to the pull request title. Then check that title. This gives authors feedback about the proposed release-history entry even if the branch contains temporary commits.

```mermaid
flowchart LR
    P["Pull request title"] --> C["Trusted title validation"]
    C --> Q["Policy result reported for the PR head"]
    Q -->|Required result fails| B["Merge blocked"]
    Q -->|Required result passes and other requirements are met| M["Squash merge dialog"]
    M -->|Final message, possibly edited| S["Commit on main"]
```
1. **Pull request title** supplies the proposed subject to **Trusted title validation**.
2. A trusted reporter publishes the **Policy result reported for the PR head** under a distinct status name. The sample job below validates the title but does not publish this status.
3. A failing required status leads to **Merge blocked**. A passing status permits the **Squash merge dialog** once the other merge requirements are met.
4. **Squash merge dialog** supplies the actual message for **Commit on main**. The default can come from the checked title, but an authorized merger can edit it. The title check alone does not validate that final text.

This workflow uses a GitHub Actions **job**, a group of steps run on one runner. Save it as `.github/workflows/commit-subject.yml`. It runs on title edits as well as when a pull request opens, reopens, or receives new commits. The job reads the checker from the trusted base commit, not from the pull request branch. A pull request can propose a change to the rule, but that proposed code does not decide whether the same pull request passes.

```yaml
name: Commit subject policy

on:
  pull_request_target:
    types: [opened, reopened, edited, synchronize]

permissions:
  contents: read

jobs:
  commit-subject:
    name: Check squash subject
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          persist-credentials: false
      - name: Validate the pull request title
        env:
          PR_TITLE: ${{ github.event.pull_request.title }}
        run: |
          # The title is data, not shell source.
          ./scripts/check-commit-subject "$PR_TITLE"
```

The `pull_request_target` event runs the workflow in the base repository’s context. That makes the choice of what code to run important. Keep the read-only permissions, do not check out or execute the proposed branch here, and do not pass secrets into the job. Passing the title through an environment variable and quoting the expansion keeps punctuation in the title from becoming shell instructions. Install the checker and workflow on the base branch for feedback. To make this design a merge gate, use a trusted reporter, such as a GitHub App, to publish a separate required status on the PR head SHA. Read the current PR title and head before reporting, and guard against older runs overwriting newer results. Verify with a title-only edit that a previous pass is replaced. Event-driven feedback is still not an atomic check of the final squash message.

If the final commit text must comply even when someone edits the squash message, validate the actual commit on the write path. On a Git server you operate, `pre-receive` runs once for a push and receives the old object identifier, new object identifier, and reference name for each proposed update on standard input. A **reference** is a name such as `refs/heads/main` that points to an object. Reject a disallowed update by returning nonzero before the server accepts it. On hosted services, use rules that validate commit messages at acceptance where available, or restrict merges to a controlled path that constructs and validates the final message. A job triggered after a push can detect a bad commit on `main`, but it cannot stop that push.

Keep the workload proportional to the change. A server-side check should inspect the commits introduced by the proposed update, not enumerate the entire repository history on every push. A job that waits for Maven tests to finish before checking one line of text also makes a cheap failure unnecessarily slow. Put the subject check in its own job, and let the Java build and tests answer a different question.

**Key points**
- Validate the proposed squash subject, not an arbitrary commit on the pull request branch.
- Run policy code from a trusted ref and treat pull request text as data.
- A title check guides squash merges; validation at acceptance enforces the actual stored message.

## What Git Hooks and Commit Conventions Are NOT

```mermaid
flowchart LR
    A["Need feedback before commit"] --> B["Local hook"]
    C["Need to block bad history"] --> D["Repository rule"]
    E["Need confidence in Java behavior"] --> F["Build and tests"]
```
1. **Need feedback before commit** leads to **Local hook** because it can reject a message while the author is still composing the commit.
2. **Need to block bad history** leads to **Repository rule** because the server can control which writes it accepts without relying on a developer’s configuration.
3. **Need confidence in Java behavior** leads to **Build and tests** because compilation and tests provide evidence about the change; code review and other analysis also help.

### Not a Security Boundary on Your Laptop

A security boundary separates actions that an actor is allowed to take from actions the system can prevent. A local hook cannot provide that boundary against the developer who owns the clone. It can be absent, replaced, or skipped. You can use it to prevent mistakes, not to prove that every contributor followed a policy.

The reverse problem matters too: a tracked hook is executable code in your checkout. Once `core.hooksPath` points at `.githooks`, switching to another branch can put different code at that path. Do not enable the tracked hooks indiscriminately in clones where you routinely check out untrusted content. Review hook changes like you would review build scripts, and run untrusted checkouts in an environment without access to your credentials.

### Not a Java Build on Every Commit

Putting the whole Maven build in a local hook is tempting. It usually produces the wrong feedback loop:

```bash
#!/bin/sh
set -eu

# Wrong default for a lint hook: every commit waits for the full build.
mvn -B verify
```

A **working tree** is the set of checked-out files you can edit. Maven reads that working tree, not Git’s index. If you stage a broken edit and then fix it without staging the fix, the Maven run can pass while the staged snapshot is still broken. On top of that, dependency downloads, database-backed tests, or a stalled container can turn a quick commit into a long wait. Once developers learn that a hook holds up routine work, they are more likely to skip it even when it would catch something useful.

Keep the local hook limited to cheap checks with clear inputs. Run the full Java build in continuous integration, or **CI**, where an automated runner checks out the revision under test and records the result. For a Maven project, run `mvn -B verify` there. A developer can still run the same build on demand before pushing.

### Not Proof That the Change Is Described Correctly

`fix(refunds): reject duplicate requests` could accompany a patch that changes only logging. The checker cannot tell the difference. Reviewers still need to read the diff and ask whether the tests cover the retry case. If a release tool later groups changes using the `fix` and `feat` prefixes, a valid but inaccurate prefix can also mislead the people reading its release notes.

The same distinction matters during an interactive rebase, which rewrites a series of commits. Temporary `fixup!` and `squash!` subjects are inputs to Git’s autosquash feature, not the final subjects this checker accepts. If your team uses them, document an intentional local exception or tailor the local rule for that workflow. Keep the shared-history rule focused on what actually lands. Likewise, a team that preserves merge commits must account for generated merge subjects rather than claiming that this squash-only format fits every branch strategy.

**Key points**
- A local hook catches mistakes but cannot establish trust in a commit.
- Run expensive Java validation against a known revision in CI.
- A valid subject is a claim about a patch, not proof of what the patch does.

## Putting It All Together

Roll out the convention with one example and two feedback points. The local hook checks when the cost of changing a message is lowest. The required pull request check covers contributors who did not install the hook. Decide separately whether you need a guarantee about the actual commit object accepted into `main`.

```mermaid
flowchart LR
    J["Refund change"] --> L["Local subject feedback when enabled"]
    J --> P["Pull request"]
    P --> V["Title validation"]
    P --> T["Java build and review"]
    V -->|If a PR-head gate is configured| G["Required checks and approvals satisfied"]
    T --> G
    G --> M["Squash into main"]
    M --> H["Searchable history"]
```
1. **Refund change** starts with the Java patch and a test that reproduces the duplicate-request behavior.
2. **Local subject feedback when enabled** validates the author’s proposed subject before Git records a commit, but only in clones that have set `core.hooksPath`. On failure the author can retry with the existing staged changes.
3. **Pull request** leads to **Title validation**, which validates the proposed squash subject. Opening or editing the title gives the author an independent result.
4. **Java build and review** checks whether the change compiles, passes its tests, and matches what the subject claims. It can run independently of title validation. Title validation contributes to the merge gate only if the repository requires a result reported for the PR.
5. **Squash into main** creates the final commit once the required checks and review are satisfied. Preserve the checked title as the subject, or enforce the subject on acceptance if the repository requires a guarantee.
6. **Searchable history** gives the next engineer a clear starting point for an incident investigation without opening every patch.

Put the format, the opt-in command, and the expected merge strategy in the repository’s contributor guide. During rollout, try an invalid local subject, an invalid pull request title, and a valid title edited after the first check. Verify the actual stored subject after a test merge. Those tests catch different failures: a hook that is not executable, a check that does not rerun after an edit, and a squash dialog that does not use the title you expected.

Once changes have landed, check whether the convention makes history easier to use. Search the subjects on `main` and open the commit that looks relevant:

```bash
git log --format='%h %s' main -- src/main/java/com/example/payments
git log --format='%h %s' --grep='^fix(refunds):' main
```

The first command narrows history by a Java source path; the second searches commit messages for lines that start with the refunds fix prefix and prints each matching commit’s subject. Because `--grep` searches the whole message, a body line with that prefix can also match. Neither command replaces reading the patch. The gain is that the engineer on call can identify the likely change, read its explanation, and decide where to investigate next.

**Key points**
- Roll out fast local feedback and a separate required check for the proposed shared subject.
- Test rejection, title edits, and the message that actually lands on `main`.
- Judge the convention by whether it helps someone find and understand a change later.
