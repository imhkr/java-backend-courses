# Shell Scripting for Automation

At 02:10, a scheduled job runs a Java program that exports pending payments. The script opens `current.csv` for writing. The Java program writes a header and 400 rows, then loses its database connection and exits. At 02:11, a downstream job reads `current.csv`. It has no way to tell that the file is incomplete.

The first fix is to check the Java program’s exit status, the number it returns when it stops. That lets the script report the failure. It does not restore yesterday’s report: the shell emptied `current.csv` before the Java program wrote its first row.

The next fix is to write to a temporary file and replace `current.csv` only after the Java program succeeds. That protects readers from partial output. But there is still a race: if an operator starts a manual run while the scheduled one is in progress, the older run could finish last and replace the newer report.

The production version gives one run at a time permission to publish, keeps the previous report on a failed export, and puts a time limit on Java. When an alert goes off, the operator can see whether the run was skipped, the export failed, or the report was written but could not be published.

**An automation script is an executable operational contract that defines what a job may change, how it publishes a successful result, and what it reports when it cannot finish.**

## Start With the Failure Contract

The job takes an input file of payment IDs and amounts in cents. A Java program validates each row and produces a comma-separated values (CSV) report. The shell script owns the operational decisions: where the report goes, whether another copy may run, and what happens when Java fails. The input file stands in for a data source so you can reproduce the failure without a database.

Define the promise from the reader’s point of view. A process that opens `current.csv` gets either the previous complete report or the new complete report. If there has never been a successful run, there is no `current.csv`. A failed run does not get to publish an empty file as a substitute for success.

A *publication* is the operation that makes a finished result visible at its public pathname. A *lock* is an agreement among cooperating runs about which one may proceed. Here the script uses an exclusive, nonblocking lock: another run that already holds it causes the newcomer to exit immediately instead of waiting. This is useful when the work is to refresh one current report. It would be wrong if every scheduled invocation represented a distinct batch that must eventually run.

```mermaid
flowchart TD
    A["Start run"] -->|Setup succeeds| B["Try exclusive lock"]
    A -->|Setup fails| H["Report setup failure"]
    B -->|Busy| C["Report skipped run"]
    B -->|Lock error| H
    B -->|Acquired| S["Create staging file"]
    S -->|Creation fails| H
    S -->|Created| D["Write staging file"]
    D -->|Export fails| E["Keep previous report"]
    D -->|Export succeeds| F["Replace current report"]
    F -->|Rename fails| E
    F -->|Rename succeeds| G["Report success"]
```
1. **Start run** validates the invocation and prepares the report directory.
2. **Try exclusive lock** decides which cooperating run may write and publish. If the lock is busy, **Report skipped run** tells the caller that this invocation did not do the work.
3. If the lock is acquired, **Write staging file** directs Java’s output to a private temporary pathname rather than `current.csv`.
4. If the export fails, **Keep previous report** leaves `current.csv` untouched. The staging file is not a valid result, even if it contains thousands of good rows.
5. If the export succeeds, **Replace current report** attempts to rename the staging file over `current.csv`. If the rename fails, **Keep previous report** is still the outcome.
6. If the rename succeeds, **Report success** tells the caller the new report was published.

This is the tempting first implementation:

```bash
java -cp "$classes" com.example.paymentexport.PaymentExport "$source_file" \
  > "$report_dir/current.csv"  # Bash truncates the public file before Java starts.
```

Quoting the paths is correct. It prevents spaces in a path from becoming argument separators. The bug is the destination of the redirection. Even if `java` cannot be found, an existing `current.csv` may already have been emptied. Checking `$?` afterward, or adding `set -e`, cannot undo that change.

Also decide who writes to the directory. In this lesson the directory is local to one Linux host, is controlled by the account running the job, and has no writers that bypass the script. The lock does not stop an administrator or another program from editing `current.csv` directly. Directory ownership and permissions establish that boundary; `flock` coordinates the writers inside it.

**Key points**
- Define success by what readers can open, not by how far the exporter got.
- Stage output separately from the public pathname.
- Use a nonblocking lock only when skipping an overlapping run is acceptable.

## Build the Export and Its Wrapper

Give standard output and standard error distinct jobs. *Standard output*, or stdout, is the program’s data stream, identified by file descriptor 1. *Standard error*, or stderr, is its diagnostic stream, identified by file descriptor 2. A *file descriptor* is a small integer a process uses to refer to an open resource. Here Bash directs stdout into the staging file and leaves stderr available to the caller.

The Java program accepts `payment_id,amount_cents` rows without a header. It validates the payment ID before writing it, so it does not need to implement general CSV escaping. A malformed fourth line can fail after three valid output rows have already been written. The shell needs to handle exactly that outcome.

```java
package com.example.paymentexport;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

public final class PaymentExport {
    private PaymentExport() {
    }

    public static void main(String[] arguments) {
        if (arguments.length != 1) {
            System.err.println("usage: PaymentExport SOURCE_FILE");
            System.exit(2);
        }

        try {
            export(Path.of(arguments[0]));
        } catch (IOException | IllegalArgumentException failure) {
            System.err.println("payment export: " + failure.getMessage());
            System.exit(1);
        }
    }

    private static void export(Path source) throws IOException {
        try (BufferedReader reader =
                     Files.newBufferedReader(source, StandardCharsets.UTF_8)) {
            System.out.println("payment_id,amount_cents");

            long lineNumber = 0;
            String line;
            while ((line = reader.readLine()) != null) {
                lineNumber++;
                String[] fields = line.split(",", -1);
                if (fields.length != 2 || !fields[0].matches("p-[0-9]+")
                        || !fields[1].matches("[0-9]+")) {
                    throw new IllegalArgumentException("invalid row at line " + lineNumber);
                }
                long cents;
                try {
                    cents = Long.parseLong(fields[1]);
                } catch (NumberFormatException failure) {
                    throw new IllegalArgumentException(
                            "amount out of range at line " + lineNumber, failure);
                }
                System.out.println(fields[0] + "," + cents);
            }
            if (System.out.checkError()) {
                throw new IOException("report output could not be written");
            }
        }
    }
}
```

The call to `checkError()` matters because `System.out` is a `PrintStream`: its printing methods do not propagate ordinary output `IOException`s to the caller. `checkError()` flushes the stream and checks whether it recorded an error. Without that check, a write failure could look like a successful export to the wrapper.

Use Bash, GNU coreutils, and the Linux `flock` utility from util-linux for the wrapper. `mktemp` creates a uniquely named file. `timeout` limits how long the export command can run. The script assigns exit statuses at its own boundary instead of making the scheduler interpret every command’s status.

```bash
#!/usr/bin/env bash
# export-payments.sh
set -u
umask 077

log() {
  printf 'payment-export %s\n' "$*" >&2
}

if (( $# != 3 )); then
  log 'usage: export-payments.sh CLASSES SOURCE_FILE REPORT_DIR'
  exit 64
fi

classes=$1
source_file=$2
report_dir=$3
report="$report_dir/current.csv"
staged=''

cleanup() {
  local status=$?
  if [[ -n "$staged" ]]; then
    if ! rm -f -- "$staged"; then
      log 'event=cleanup-failed'
    fi
  fi
  return "$status"  # Do not let cleanup replace the job outcome.
}

trap cleanup EXIT
trap 'log "event=interrupted signal=INT"; exit 130' INT
trap 'log "event=interrupted signal=TERM"; exit 143' TERM

if ! mkdir -p -- "$report_dir"; then
  log 'event=setup-failed operation=mkdir'
  exit 73
fi

if ! exec 9>>"$report_dir/.export.lock"; then
  log 'event=setup-failed operation=open-lock'
  exit 73
fi

if flock -n -E 75 9; then
  :
else
  lock_status=$?
  if (( lock_status == 75 )); then
    log 'event=skipped reason=lock-busy'
    exit 75
  fi
  log "event=setup-failed operation=flock status=$lock_status"
  exit 73
fi

if ! staged=$(mktemp -- "$report_dir/.payments.XXXXXXXX"); then
  log 'event=setup-failed operation=mktemp'
  exit 73
fi

if timeout --kill-after=5s 45s \
    java -cp "$classes" com.example.paymentexport.PaymentExport "$source_file" \
    9>&- > "$staged"; then  # Only the wrapper needs the lock descriptor.
  :
else
  export_status=$?
  log "event=export-failed status=$export_status"
  exit 1
fi

if ! mv -fT -- "$staged" "$report"; then  # Treat the destination as a file path.
  log 'event=publish-failed'
  exit 74
fi

staged=''
log 'event=published'
exit 0
```

A *trap* is a Bash action registered for an event. The `EXIT` trap removes staging output when Bash exits normally or through one of the signal handlers shown. It does not restore the old report after publication. Once `mv` has succeeded, there is nothing left at the staging pathname to clean up. Clearing `staged` makes that state explicit.

`umask 077` denies group and other access when the script creates files and directories, subject to the filesystem’s creation rules. The example is designed for a reader running under the same account. If another service account must read the report, design the directory and file permissions together. A rename publishes the staging file’s permissions; it does not inherit the old report’s mode.

```mermaid
flowchart LR
    A["Payment input"] --> B["PaymentExport"]
    B -->|stdout| C["Staging file"]
    B -->|stderr| D["Job diagnostics"]
    C -->|Successful export and rename| E["current.csv"]
    C -->|Failed export or rename| F["EXIT cleanup attempts removal"]
```
1. **Payment input** is the source file. **PaymentExport** opens it, validates the rows, and converts amounts to their canonical integer form.
2. **PaymentExport** sends report data to stdout, which Bash has redirected to **Staging file**.
3. **PaymentExport** sends failure details to stderr, which remains part of **Job diagnostics** alongside events from the wrapper.
4. After a successful export, the wrapper attempts to rename **Staging file** to **current.csv**. Only a successful rename publishes the report.
5. After a failed export or rename, **EXIT cleanup** attempts to remove **Staging file** and logs a cleanup failure if removal fails. It does not remove or rewrite `current.csv`.

**Key points**
- Keep stdout for report data and stderr for diagnostics.
- Check stream errors in Java before returning success.
- Preserve the command’s status before logging or doing cleanup.
- Choose publication permissions on the staging file, not on the previous report.

## Under the Hood

Before any report is exported, there must be compiled Java classes, an interpreted Bash script, and a directory where the job may write. There is no resident Bash worker for this example. Each invocation starts a shell process, runs its commands, and exits. The wrapper shell coordinates separate processes; it does not start Java in a shell thread.

```mermaid
sequenceDiagram
    participant B as Bash
    participant K as Linux
    participant F as flock
    participant T as timeout
    participant J as Java
    B->>K: Open lock as descriptor 9
    B->>F: Run flock with descriptor 9
    F->>K: Request exclusive lock
    K-->>F: Lock acquired
    F-->>B: Exit with status 0
    B->>K: Create and open staging file
    B->>T: Start with stdout redirected
    T->>J: Start exporter
    J->>K: Write report bytes
    J-->>T: Exit with status 0
    T-->>B: Exit with status 0
    B->>K: Rename staging via mv
    K-->>B: Publication succeeded
    B->>K: Exit and close descriptor 9
```
1. **Bash** asks **Linux** to open `.export.lock` and retain it as descriptor 9 in the wrapper. `exec` without a command applies the redirection to the current shell instead of launching a new program.
2. **Bash** runs **flock** with descriptor 9 inherited. **flock** asks **Linux** for an exclusive lock without waiting. On this success path, **Linux** grants it and **flock** exits with status 0. Bash keeps its own descriptor open, so the utility’s exit does not release the lock.
3. **Bash** uses `mktemp` to have **Linux** create the staging file. Bash then opens that file for output as part of preparing the command. The file is private and is not the one readers open.
4. **Bash** starts **timeout** with stdout redirected to the staging file and descriptor 9 closed in that command. **timeout** starts **Java**, which inherits stdout and has no need for the lock descriptor.
5. **Java** validates its input and writes report bytes to **Linux** through stdout. On this path the stream reports no output error and **Java** exits with status 0.
6. **timeout** observes the export’s exit and returns status 0 to **Bash**. That status is the condition that allows publication.
7. **Bash** invokes `mv`, which asks **Linux** to rename the staging file over the public pathname. **Linux** completes the rename, and `mv` reports success back to **Bash**.
8. **Bash** exits after logging success and running its `EXIT` action. **Linux** closes descriptor 9, releasing the lock once there are no remaining references to its open file description.

The lock file is a name in the directory. Opening it gives the process a descriptor that points to an *open file description*, a kernel object representing that opening. A child can inherit a descriptor pointing to the same object. Linux `flock` ties the lock to that open file description, which is why the `flock` utility can exit while the wrapper still holds the lock. It is also why the wrapper closes descriptor 9 for the export command: a surviving descendant of Java should not retain the lock on the wrapper’s behalf.

Do not remove `.export.lock` as part of cleanup. A process that already opened the old file can still refer to it after its name is removed. Another invocation can then create a different file under the same name and lock that instead. Both invocations can believe they hold the exclusive lock because they are locking different files. The ordinary release operation is to close the descriptor, not delete the name.

The shell handles redirection before the external program begins. For `> "$staged"`, it arranges for file descriptor 1 of the command to refer to the staging file. Java need not know its name. If this open fails, the command does not start, the conditional sees failure, and publication does not run. If Java starts and subsequently fails, the staging file may have data, but no code path promotes it.

The rename changes the directory entry that associates `current.csv` with a file. A process that opened the old file before the rename can finish reading it through its existing descriptor. A process that opens `current.csv` after the rename gets the new file. That single-step change of visibility is *atomic*: a reader opening the name does not observe an intermediate file being filled. Placing the staging file in the same directory keeps the two paths on the same filesystem, where a rename can do the replacement rather than requiring a cross-filesystem copy.

Atomic visibility is not the same as *durability*, which means surviving a crash or power loss. This script does not synchronize the report and its directory to persistent storage. An application that promises crash durability needs a publication protocol that synchronizes the completed file, renames it, and synchronizes the directory, with errors handled at each step. A report that you can regenerate may not need that stronger promise.

### See It Yourself

On a Linux development machine with `strace` installed, trace a dry run against test data. `strace` records system calls, the requests a process makes to the kernel. `-f` follows child processes, which matters because Bash, `flock`, Java, and `mv` do not all run in the same process. Use the fixture from the last section before running this command.

```bash
strace -f -o export.trace \
  -e trace=execve,openat,close,dup2,dup3,flock,rename,renameat,renameat2 \
  bash ./export-payments.sh classes good.csv report

grep -E '\.export\.lock|flock\(|\.payments\.|rename(at2?)?\(' export.trace
```

Follow the process IDs in the trace. Find the open of `.export.lock`, then the lock call from the `flock` process. Find the staging pathname when it is created and opened again for output. Finally, look for the rename involving `current.csv`. Do not depend on one specific rename syscall spelling: trace the pathname and the result. Repeat with invalid input and verify that no call renames the staging file over `current.csv`.

**Key points**
- The shell establishes redirections before the external command runs.
- The lock survives `flock`’s exit because Bash still holds its descriptor.
- Rename changes what future opens see; existing readers keep their open file.
- Atomic publication and crash durability require different guarantees.

## Failure Modes Under Load

Load makes slow paths overlap. For this job, a slow input source can keep Java running past the next scheduled invocation. Waiting indefinitely for the lock can turn a short slowdown into a queue of stale work. Skipping keeps that queue from forming, but it trades away a run. An increasing count of skips or an old report still needs attention.

```mermaid
flowchart TD
    A["Scheduled invocation"] -->|Directory ready| B["Check lock"]
    A -->|Directory setup fails| D["Status 73"]
    B -->|Busy| C["Status 75"]
    B -->|Lock setup fails| D
    B -->|Acquired| S["Create staging file"]
    S -->|Staging setup fails| D
    S -->|Created| E["Run timed export"]
    E -->|Export fails| F["Status 1"]
    E -->|Export succeeds| G["Attempt publication"]
    G -->|Rename fails| H["Status 74"]
    G -->|Rename succeeds| I["Status 0"]
```
1. **Scheduled invocation** reaches **Check lock** after preparing the report directory. It must obtain permission before staging any report data.
2. If a cooperating run already holds the lock, **Status 75** marks a skip. If the lock cannot be opened or requested, **Status 73** marks setup failure. Those are different operational conditions.
3. After acquiring the lock, **Create staging file** can fail with **Status 73**. Otherwise, **Run timed export** attempts to redirect stdout and launch Java under `timeout`. A redirection, launch, or export failure produces **Status 1**, and stderr records the status of the failed step.
4. A successful export reaches **Attempt publication**. A failed rename produces **Status 74** rather than claiming that generating the data was enough.
5. A successful rename produces **Status 0**. It is the only path in the diagram that publishes a new report.

The `45s` limit starts when `timeout` runs the export command, not when the wrapper starts. At the limit, GNU `timeout` normally sends `TERM`, a request to terminate. `--kill-after=5s` allows a further five seconds before it can send `KILL`, which the target cannot handle. GNU `timeout` normally returns 124 when its time limit is reached and can return 137 when `KILL` is involved. The script records the number but does not assume it uniquely identifies a cause. Directory operations, publication, and cleanup are outside that limit. Nor can a shell timer guarantee that a process stuck in uninterruptible kernel I/O disappears immediately.

Signal handling is also not a cancellation protocol for the entire process tree. While Bash waits on a foreground command, it can defer running a trap until that command completes. Sending `TERM` only to the wrapper is not equivalent to stopping Java at the same instant. Use a supervisor that can stop the job’s processes as a group when that guarantee matters. An uncatchable `KILL` or host crash can leave a staging file behind. Acquire the same lock before cleaning up leftovers to exclude active cooperating wrappers. After a forced stop, also confirm that no surviving exporter or descendant can still write to a candidate file: the export command does not hold the lock.

One common mistake is to invert a command’s status before saving it:

```bash
if ! timeout --kill-after=5s 45s \
    java -cp "$classes" com.example.paymentexport.PaymentExport "$source_file" \
    > "$staged"; then
  export_status=$?  # Wrong: this sees the status of !, which is zero here.
  printf 'export failed: %s\n' "$export_status" >&2
  exit 1
fi
```

Test the unmodified status in `if`, and capture it immediately in `else`. This gives you the number the failing command returned, not the number returned by a negation or by the first diagnostic command you ran.

```bash
if timeout --kill-after=5s 45s \
    java -cp "$classes" com.example.paymentexport.PaymentExport "$source_file" \
    > "$staged"; then
  :
else
  export_status=$?  # Right: capture the original status before logging.
  printf 'export failed: %s\n' "$export_status" >&2
  exit 1
fi
```

Watch freshness as well as exit status. A skip can be normal once, but so can a sequence of skips that leaves consumers using a report from hours ago. Set an acceptable maximum age based on the use of the data. Retain the last successful publication time and enough diagnostic history to tell a stuck exporter from invalid input, a full filesystem, or a destination that became unwritable. Remember that staging requires space for both the old and new reports. A reader holding the old file open can keep that file’s storage in use even after a successful rename.

**Key points**
- Export deadlines do not bound every operation in the wrapper.
- Capture the original failure status before negation or logging changes it.
- Watch report age; a successful skip policy is not a freshness guarantee.
- Leave room for the old report and the staging file at the same time.

## What Shell Automation Is NOT

```mermaid
flowchart TD
    A["Choose the owner"] -->|Business rules| B["Java application"]
    A -->|Coordinate local commands| C["Bash wrapper"]
    A -->|Commit shared records| D["Database transaction"]
    A -->|Recover and schedule work| E["Job scheduler"]
```
1. **Choose the owner** starts with the guarantee you need, rather than the language you can write fastest.
2. For **Business rules**, use the **Java application** to interpret payment IDs and amounts and to report invalid data.
3. To **Coordinate local commands**, use the **Bash wrapper** to manage filenames, processes, and their exit statuses.
4. To **Commit shared records**, use a **Database transaction** so the database, not an agreement over a local file, decides what is committed.
5. To **Recover and schedule work**, use a **Job scheduler** that retains the state required by your recovery policy.

### Not the Business Layer

Bash is a good fit for calling a handful of commands with explicit inputs and outputs. It is a poor place to accumulate rules about which payments count, how currencies round, or how fields must be escaped. In this example Java owns even the deliberately small row grammar. If you later require quoted fields with embedded commas or line breaks, put a real parser in the application rather than extending a chain of shell splits.

The same split makes failures easier to diagnose. Java can say a row is invalid. Bash can say the exporter stopped without publishing. Neither component needs to infer the other’s responsibility from a partially written report.

### Not a Transaction Across Systems

A *database transaction* commits a set of changes as one unit within the database. The file rename is not part of that unit. If you rename a report and then mark it sent in a database, the process can die between those operations. Reversing the order creates a different gap: the database can record a send that never happened.

The same local lock also cannot establish exclusive ownership between two hosts using independent local directories. For shared records, put coordination and recovery where all participants can see the same state. A local shell lock is sufficient for this lesson because there is one host, one report directory, and a small set of cooperating writers.

### Not a Durable Scheduler

A *durable scheduler* retains job state so that another worker or a restarted process can determine what work remains. This wrapper remembers no run after it exits. If the machine shuts down before a scheduled invocation, Bash does not arrange a catch-up run. If ten distinct exports must happen, returning 75 for nine of them is not a backlog strategy.

Even a retry needs a defined meaning. Rebuilding a report from unchanged input is different from sending a notification or advancing a payment state. Before adding retries, decide whether running the same request again is safe and where you will record that it has already been applied. Put that state in the component that owns the effect.

**Key points**
- Keep application rules in Java and local process coordination in Bash.
- A local lock and rename do not commit changes across services.
- Use a scheduler with persistent job state when every run must be accounted for.

## Putting It All Together

Put the Java source in `PaymentExport.java` and the wrapper in `export-payments.sh`. Use a fresh working directory with Java 25 and the Linux utilities named earlier. Run the first test with two valid rows. Then feed the Java program a valid row followed by an invalid one. This is more valuable than testing only a missing input file: it proves the wrapper discards output that has already started to look like a report.

```mermaid
flowchart LR
    A["Compile exporter"] --> B["Publish valid report"]
    B --> C["Save known good copy"]
    C --> D["Reject late bad row"]
    D --> E["Compare public report"]
    E --> F["Hold the lock"]
    F --> G["Check overlap skip"]
    G --> H["Release the lock"]
```
1. **Compile exporter** builds the Java class with the package layout expected by the wrapper.
2. **Publish valid report** runs the job with two valid rows and checks that the process succeeds.
3. **Save known good copy** records exactly what readers can see after that run.
4. **Reject late bad row** runs again with one valid row followed by invalid input and checks that the wrapper reports export failure.
5. **Compare public report** verifies that the previous report survived byte for byte.
6. **Hold the lock** takes the same lock from a separate file descriptor in the test shell.
7. **Check overlap skip** starts a new wrapper run, verifies status 75, and checks that it did not change the report.
8. **Release the lock** closes the test descriptor so the directory is ready for a later run.

Run this check in Bash. The two expected failures are handled inside conditionals so that the test can distinguish them from setup and assertion failures.

```bash
(
  set -eu
  javac --release 25 -d classes PaymentExport.java

  printf '%s\n' 'p-101,1250' 'p-102,900' > good.csv
  printf '%s\n' 'p-103,500' 'broken-row' > bad.csv
  printf '%s\n' 'payment_id,amount_cents' 'p-101,1250' 'p-102,900' > expected.csv

  bash ./export-payments.sh classes good.csv report
  cmp expected.csv report/current.csv
  cp -- report/current.csv known-good.csv

  if bash ./export-payments.sh classes bad.csv report; then
    printf '%s\n' 'expected the invalid export to fail' >&2
    exit 1
  else
    [[ $? -eq 1 ]]
  fi
  cmp known-good.csv report/current.csv

  exec 8>>report/.export.lock
  flock -n 8
  if bash ./export-payments.sh classes good.csv report 8>&-; then
    printf '%s\n' 'expected the overlapping export to skip' >&2
    exit 1
  else
    [[ $? -eq 75 ]]
  fi
  cmp known-good.csv report/current.csv
  exec 8>&-
)
```

The subshell, created by the surrounding parentheses, keeps `set -eu` and descriptor 8 local to the check. Closing descriptor 8 on the overlapping invocation models an independent run: the test shell still holds the lock, but the child does not inherit the descriptor that holds it. The second invocation has to open its own descriptor and ask for its own lock.

Before scheduling the job, run it as the actual service account. Use absolute paths for the class directory, input, and report directory. Check that the downstream reader can read a newly published file, not just the one you prepared by hand. If another job replaces the input while an export can be running, have that producer publish a finished input under its public name rather than rewrite the input in place. Safe output publication cannot make an unstable input consistent.

The finished wrapper is intentionally small. It coordinates work on one machine, reports why it could not finish, and changes one public pathname only when it has a result it can stand behind. That is the useful boundary: let Bash own the local operational contract, and move stronger guarantees to the component that can actually enforce them.

**Key points**
- Test a failure after partial output, not just a failure to start.
- Verify the previous report byte for byte after a failed or skipped run.
- Test paths and permissions under the account that will actually run the job.
