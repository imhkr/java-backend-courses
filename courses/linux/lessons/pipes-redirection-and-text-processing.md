# Pipes, Redirection and Text Processing

A Java order service starts rejecting checkouts after a deployment. You have a text file called `orders.log`, and support wants to know which rejection reason appeared most often. Opening the file and counting by hand works for ten lines. It stops working when the file is too large to read before the incident call.

You start by keeping only records whose status is `REJECTED`. Then you take the reason from each of those records, count repeated reasons, and put the largest count first. Each step answers a question you can check on its own before you trust the final report.

You also need somewhere to put the result. The report belongs in `rejection-counts.txt`; warnings about missing or unreadable input belong somewhere else. If you mix the two, a warning can be counted as data. Worse, if you write the report back to the input path, the original log can disappear before the first record is read.

You do not need a new Java release to answer the question. Bash, a shell that reads commands and starts programs, can connect small programs and decide which files they read or write. The programs do the text work; Bash sets up the connections.

**A pipe connects one command’s output to the next command’s input; redirection connects a command’s input or output to a file or another open destination; text processing turns the resulting input into useful records or summaries.**

## Start With the Streams

A *stream* is a sequence of bytes a program reads or writes. By convention, a program starts with three standard streams: standard input for incoming data, standard output for results, and standard error for diagnostics. Their short names are *stdin*, *stdout*, and *stderr*. The program chooses what to write to each. The shell chooses where each is connected.

A *file descriptor* is a small integer a process uses to refer to an open resource, such as a file, terminal, or pipe. The standard descriptor numbers are `0` for stdin, `1` for stdout, and `2` for stderr. In an interactive shell all three commonly start out connected to the terminal, which is why results and diagnostics appear together until you redirect them.

```mermaid
flowchart LR
    A["orders.log"] --> B["stdin 0"]
    B --> C["awk"]
    C --> D["stdout 1"]
    C --> E["stderr 2"]
    D --> F["reasons.txt"]
    E --> G["read-errors.txt"]
```
1. `orders.log` supplies the input bytes when Bash connects the file to `stdin 0`.
2. `awk`, a program that can select records and print fields, reads those bytes from `stdin 0`.
3. `awk` writes selected reasons to `stdout 1` and any diagnostics it emits to `stderr 2`.
4. `stdout 1` leads to `reasons.txt`, so the results go there instead of to the terminal.
5. `stderr 2` leads to `read-errors.txt`, so `awk` diagnostics stay out of the results.

Use a disposable exercise directory in Bash. The following fixture is a small extract in the format our example Java service writes: one event per line, with a UTC timestamp, order ID, status, and reason separated by `|`. A reason of `-` means there was no rejection. The fixture deliberately has no escaped separators or multiline records. `cat` copies its input to its output; the `<<'LOG'` syntax feeds it the literal lines up to `LOG`.

```bash
mkdir -p -- orders-pipe-lab
cd -- orders-pipe-lab || exit 1

cat > orders.log <<'LOG'
2026-12-02T09:00:00Z|o-101|REJECTED|PAYMENT_DECLINED
2026-12-02T09:00:01Z|o-102|ACCEPTED|-
2026-12-02T09:00:02Z|o-103|REJECTED|OUT_OF_STOCK
2026-12-02T09:00:03Z|o-104|REJECTED|PAYMENT_DECLINED
2026-12-02T09:00:04Z|o-105|REJECTED|RATE_LIMITED
2026-12-02T09:00:05Z|o-106|REJECTED|PAYMENT_DECLINED
LOG
```

Run the diagram as a command. `<` changes descriptor `0`, `>` changes descriptor `1`, and `2>` changes descriptor `2`. The `2` must touch `>`; `2 >` passes `2` as a separate argument instead. In the `awk` program, `-F '[|]'` sets the field separator: `[|]` matches a literal bar, `$3` is the third field, and `$4` is the fourth. The single quotes let `awk`, rather than Bash, interpret `$3` and `$4`.

```bash
awk -F '[|]' '$3 == "REJECTED" { print $4 }' \
    < orders.log > reasons.txt 2> read-errors.txt

cat -- reasons.txt
```

```text
PAYMENT_DECLINED
OUT_OF_STOCK
PAYMENT_DECLINED
RATE_LIMITED
PAYMENT_DECLINED
```

If the command succeeds on this fixture, `read-errors.txt` is empty. Its existence does not prove an error occurred: Bash opened it for writing before `awk` ran. Likewise, no result on the terminal does not mean `awk` produced no result. Look at the destination you gave it.

Use `>>` instead of `>` when you intend to append. `>` creates a missing file or *truncates* an existing one, meaning it sets its length to zero before writing. `>>` creates a missing file or opens an existing one for appending. Neither operator makes an entire multi-line report indivisible when several processes write at once. For a report that should describe one run, replacing a dedicated output file is usually clearer than appending another copy of the numbers.

**Key points**
- Descriptor `0` is stdin, `1` is stdout, and `2` is stderr.
- `<` reads from a file, `>` replaces its contents, and `>>` appends.
- Keeping results and diagnostics separate makes the output usable as data.

## Build the Report One Stage at a Time

A *pipeline* is a row of commands joined by `|`. Bash connects each command’s stdout to the next command’s stdin. The commands can run at the same time; a stage does not normally wait for the previous process to exit before it starts reading. What it can produce before then depends on the work it does.

For this report, `awk` can emit each reason as soon as it reads the record. `sort` puts equal reasons next to one another. `uniq -c` counts adjacent runs of equal lines, not all equal lines across the input. A final `sort -nr` interprets the leading counts as numbers and puts larger ones first. Both sorts need the complete input before they can finish ordering their output.

```mermaid
flowchart LR
    A["orders.log"] --> B["awk"]
    B --> C["sort"]
    C --> D["uniq -c"]
    D --> E["sort -nr"]
    E --> F["rejection-counts.txt"]
```
1. `orders.log` supplies one order event per line to `awk`.
2. `awk` selects records with status `REJECTED` and sends just the reason to `sort`.
3. `sort` groups equal reasons together and sends the ordered lines to `uniq -c`.
4. `uniq -c` emits one line per adjacent run, with its count, to `sort -nr`.
5. `sort -nr` puts higher counts first and writes the result to `rejection-counts.txt`.

Build up the pipeline interactively. The first command shows the selected reasons, and the second shows how they group. When adding a stage changes the answer unexpectedly, rerunning the shorter pipeline lets you identify the first bad transformation.

```bash
awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log

awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log |
    LC_ALL=C sort

awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log |
    LC_ALL=C sort |
    uniq -c |
    LC_ALL=C sort -nr > rejection-counts.txt

cat -- rejection-counts.txt
```

```text
      3 PAYMENT_DECLINED
      1 RATE_LIMITED
      1 OUT_OF_STOCK
```

`LC_ALL=C` sets the locale for the particular `sort` command it precedes. A *locale* supplies rules for things such as text ordering and number interpretation. Here, the reasons are ASCII identifiers, so the C locale is appropriate. The last sort reverses the order, including the fallback comparison of entire lines when the leading counts tie. That is why `RATE_LIMITED` appears before `OUT_OF_STOCK`. A report with an explicit secondary ordering requirement should express that ordering as a sort key rather than rely on the fallback.

A tempting shortcut gives a wrong answer on the fixture. The final two `PAYMENT_DECLINED` records are separated by `RATE_LIMITED`, and the first two are separated by `OUT_OF_STOCK`. Without the first sort, `uniq -c` sees three separate runs of length one.

```bash
# Wrong: uniq -c sees only adjacent repeats.
awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log | uniq -c

# Right: arrange identical reasons next to one another first.
awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log |
    LC_ALL=C sort | uniq -c
```

Use `grep -F` when the question really is “which lines contain this exact text?” The `-F` option treats the pattern as plain text. It is useful for finding an order ID in the lab file. It is not equivalent to asking whether the third field equals a value: a whole-line search also finds the text in other fields.

```bash
grep -F -- '|o-104|' orders.log
awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log
```

**Key points**
- A good pipeline gives each stage one transformation you can inspect.
- `uniq -c` counts adjacent runs, so sort unsorted data first.
- Use a whole-line search for text and a field comparison for a record property.

## Under the Hood

Focus on a two-stage version: `awk ... orders.log | LC_ALL=C sort > sorted-reasons.txt`. Bash reads the entire pipeline as a command. It recognizes `|` and `>` as shell syntax, so neither operator is passed as an argument to `awk` or `sort`. Bash also removes the single quotes around the `awk` program when building its argument list. Their job was to preserve the program text during shell parsing.

A *process* is a running program with its own execution state and a table of file descriptors. For this pipeline, Bash creates a pipe and starts child processes for the two external commands. On Linux the pipe is a kernel object with a finite byte buffer and two open ends: one for reads and one for writes. The kernel is the part of Linux that manages resources such as processes, files, and pipes. The shell initially holds descriptors for both ends.

```mermaid
sequenceDiagram
    participant Sh as Bash
    participant K as Kernel
    participant A as awk child
    participant S as sort child
    Sh->>K: Create pipe
    K-->>Sh: Return two descriptors
    Sh->>A: Start left child with both ends
    Sh->>K: Close parent's write descriptor
    Sh->>S: Start right child with read end only
    Sh->>K: Close parent's read descriptor
    A->>K: Close unused read end and map write end to stdout
    S->>K: Map read end to stdin
    S->>K: Open report as stdout
    A->>K: Read log and write reasons
    K-->>S: Supply bytes on read
    A->>K: Exit and close write end
    K-->>S: Return EOF on read once buffer is empty and no write end remains open
    S->>K: Write sorted report and exit
    K-->>Sh: Return child statuses
```
1. `Bash` asks the `Kernel` for a pipe. The `Kernel` returns two descriptors for the read and write ends.
2. `Bash` starts the `awk child` with both ends, closes its own copy of the write end, then starts the `sort child` with only the read end. `Bash` closes its own copy of the read end too. The `Kernel` need not schedule the children's setup in the order shown.
3. In its setup, the `awk child` maps the write end to stdout. This is why `awk` can write to its usual output without knowing it is in a pipeline.
4. In its setup, the `sort child` maps the read end to stdin, then opens the report file and maps it to stdout. The pipe and the output file serve different descriptors.
5. The `awk child` reads the log and writes reason lines. The `Kernel` supplies their bytes when the `sort child` reads from the pipe. A read need not correspond to a complete line.
6. When the `awk child` exits, its write descriptors close. After the buffer drains and no write descriptor remains open, the `Kernel` reports end-of-file, or `EOF`, to the `sort child`.
7. The `sort child` writes the ordered report and exits. The `Kernel` makes both child exit statuses available to `Bash`, which waits for the foreground pipeline and determines its status.

The diagram shows the data dependencies, not a promise that setup operations from different processes interleave in that exact order. In each child, Bash does descriptor setup before replacing the child’s program with the external command. On Linux you can observe operations such as `pipe` or `pipe2`, `dup2`, `close`, and `execve`. `dup2` makes a selected descriptor number refer to the same open resource as another descriptor. `execve` replaces the running program in that process without discarding descriptors that are meant to survive the replacement. The `awk` program itself then opens `orders.log`, because we gave it the path as an argument. With `< orders.log`, Bash would open the input during setup instead.

Copies of descriptors matter. Bash and each child close pipe ends they do not need. If a process still held a copy of the write end, the reader could drain all the bytes but would not receive EOF. The kernel has no basis for saying there will be no more bytes while a writer is still possible. This is also why the pipe is not a temporary file: it represents a live connection between open ends, not a file that a later reader can reopen and replay.

A pipe also applies *backpressure*: a slow receiver can make the sender wait. When a blocking reader finds an empty pipe with a writer still open, the kernel can put that reader to sleep until there are bytes or the last writer closes. When a blocking writer runs out of room, it can wait until the reader frees space. The shell does not copy each line or create a thread to relay it. The command processes make reads and writes, and the kernel schedules them. A program may also buffer data in its own memory before writing; that can delay visible output even when there is room in the pipe.

The shell applies a command’s explicit redirections after assigning its pipe connections. That ordering explains why redirecting the first command’s stdout to a file sends it away from the pipe. It also explains why the order of redirections matters within one command: `2>&1` duplicates the destination currently attached to descriptor `1`, rather than linking descriptor `2` to all future changes to descriptor `1`.

### See It Yourself

Start with the no-install check. `wc -l` counts newline characters in its input. The first pipeline counts the five reason lines. The second counts zero, because the write destination was changed to `diverted.txt` and no stage writes reasons to the pipe.

```bash
awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log |
    wc -l

awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log \
    > diverted.txt | wc -l

wc -l < diverted.txt
```

If `strace` is installed and process tracing is permitted on your Linux machine, run this in the lab. `strace` records system calls; `-f` follows children, `-o` keeps the trace out of the report, and `-e trace=...` limits which operations it records.

Feed the traced Bash its source on stdin with a quoted here-document. This preserves the single quotes around the `awk` program, so `$3` and `$4` reach `awk` unchanged:

```bash
strace -f -o pipeline.trace \
    -e trace=pipe,pipe2,clone,clone3,fork,vfork,execve,openat,dup2,close,read,write,wait4,waitid \
    bash --noprofile --norc <<'BASH'
awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log |
    LC_ALL=C sort > sorted-reasons.txt
BASH

grep -E 'pipe2?\(|dup2\(|execve\(|orders\.log|sorted-reasons\.txt|wait4\(' \
    pipeline.trace
```

Read the trace by process ID, not as one script. Find the pipe creation in the parent, the descriptor changes before the child `execve` calls, and the opens of the input and report. There may be other file opens as programs start. The call names and exact file descriptor numbers you see can vary; look for which end each child connects and where the report is opened.

**Key points**
- Bash builds connections; the Linux kernel moves bytes through the pipe.
- A reader gets EOF only after buffered bytes drain and all write ends close.
- An explicit stdout redirection on a stage can replace the pipe connection.

## Handle Failures Before Trusting the Report

A command’s *exit status* is the number it returns when it finishes. Zero usually means success. A nonzero status needs interpretation: for `grep`, `1` means no lines matched, while `2` means an error. The `awk` filter in this lesson returns success when it reads the file successfully but finds no rejected orders. In this report, no rejections is a valid result.

By default, Bash uses the **last command’s** status as the pipeline status. If the input file is missing, `awk` fails and prints a diagnostic to stderr. `sort` can still receive EOF, sort an empty input, and succeed. If you only check the pipeline status, an unreadable log can look like an empty report. Bash’s `pipefail` option instead returns the status of the rightmost command that failed, or zero if none failed.

```mermaid
flowchart TD
    A["Run report with pipefail"] --> B["Any stage failed"]
    B -->|"Yes"| C["Keep previous report"]
    C --> D["Read diagnostics"]
    B -->|"No"| E["Publish new report"]
    E --> F["Empty report is valid"]
```
1. `Run report with pipefail` tells Bash to make an upstream failure visible in the overall result.
2. `Any stage failed` checks the pipeline status, not how much text the last command wrote.
3. On `Yes`, `Keep previous report` leaves the named report unchanged, and `Read diagnostics` directs you to the reason this run failed.
4. On `No`, `Publish new report` makes the completed result available. `Empty report is valid` means a successful read with no rejected records still replaces the old report.

Compare these commands in the lab. Each runs in a *subshell*, a shell execution environment isolated from the current one, so the option change does not persist. `printf` prints `$?`, the status of the command that just ran. The test assumes `missing-orders.log` does not exist and `sort` can run.

```bash
(
    set +o pipefail
    # Wrong for a report: sort can succeed after awk fails.
    awk -F '[|]' '$3 == "REJECTED" { print $4 }' missing-orders.log |
        LC_ALL=C sort
    printf 'status: %s\n' "$?"
)

(
    set -o pipefail
    # Right: an upstream read failure makes the pipeline fail.
    awk -F '[|]' '$3 == "REJECTED" { print $4 }' missing-orders.log |
        LC_ALL=C sort
    printf 'status: %s\n' "$?"
)
```

The first status is zero; the second is nonzero. Both runs can show the `awk` diagnostic. If you need to know which stages failed, Bash provides the `PIPESTATUS` array. Inspect it immediately after the pipeline, before another command replaces it.

```bash
awk -F '[|]' '$3 == "REJECTED" { print $4 }' missing-orders.log |
    LC_ALL=C sort
printf 'stage status: %s\n' "${PIPESTATUS[@]}"
```

`pipefail` does not undo file writes. The shell can truncate `rejection-counts.txt` even when another stage fails to open the input. For a report people or jobs depend on, write to a temporary file in the destination directory and rename it only after the pipeline succeeds. The last section puts that pattern into practice.

On a large file, sorting is often the stage to watch. An external sort divides data into sorted pieces when it cannot keep all the input in memory, writes temporary data, and merges the pieces. That costs CPU and disk I/O. Under load, temporary data can compete with applications for disk throughput or run the scratch filesystem out of space. Start with a bounded log extract when investigating a busy host, and keep stderr available. When you know the number of distinct reasons is small, `awk` can count them in an associative array, which stores values under text keys. Then you only sort one line per reason.

```bash
awk -F '[|]' '
    $3 == "REJECTED" { counts[$4]++ }
    END { for (reason in counts) print counts[reason], reason }
' orders.log | LC_ALL=C sort -nr
```

That alternative retains one entry per distinct reason, including unfamiliar codes. Memory use depends on both the number of entries and the size of the stored reason strings. It is a sensible choice for a fixed list such as `PAYMENT_DECLINED` and `OUT_OF_STOCK`. Do not apply it blindly to free-form messages or user IDs, which may be different on almost every line.

**Key points**
- A successful last stage does not prove that upstream commands succeeded.
- `pipefail` reports a failed stage but does not protect files already opened.
- Sorting trades memory and temporary disk space for ordered output.

## What Pipes and Redirection Are NOT

```mermaid
flowchart LR
    A["Decide how to handle the data"] --> B["Pipe"]
    A --> C["Redirect"]
    A --> D["Parse"]
    B --> E["Connect stdout to the next stdin by default"]
    C --> F["Set an input source or output destination"]
    D --> G["Tool interprets the format"]
```
1. `Decide how to handle the data` separates connecting commands, choosing stream endpoints, and interpreting bytes.
2. `Pipe` connects one command's stdout to the next command's stdin unless a redirection overrides the connection.
3. `Redirect` sets an input source or output destination. The redirection itself does not transform the byte stream.
4. `Parse` is the text tool's job: it interprets the bytes according to the input format.

### A Pipe Is Not a Combined Log

`|` does not include stderr. That is usually what you want for machine-readable output, where a warning line can corrupt a count or become a false record. Merging streams is useful for a human-readable transcript, but make that decision before sending the result into a text processor.

```bash
# Wrong for clean data: the warning is sent to sort as an input line.
{ printf '%s\n' PAYMENT_DECLINED; printf '%s\n' 'warning: skipped a record' >&2; } \
    2>&1 | LC_ALL=C sort

# Right: retain a separate diagnostic file for the producing command.
{ printf '%s\n' PAYMENT_DECLINED; printf '%s\n' 'warning: skipped a record' >&2; } \
    2> warnings.txt | LC_ALL=C sort
```

The braces group two commands so a redirection applies to the group. The `>&2` on the second `printf` sends its stdout to the group’s stderr. In the first example, `2>&1` makes that stderr point to the same pipe as stdout. In the second, it points to `warnings.txt`. If `sort` emits its own diagnostic, it still goes to the terminal in both examples.

For a combined transcript in a file, `> transcript.txt 2>&1` puts both streams in the file. The order `2>&1 > transcript.txt` does not: stderr goes to wherever stdout pointed before the file was opened.

### Redirection Is Not an In-Place Edit

Do not put the same file on both sides of a transformation. The shell opens the output before the program reads the input. Using two path spellings does not help if both resolve to the same file.

```bash
cp -- orders.log disposable.log
# Wrong: Bash truncates the disposable copy before awk can read it.
awk -F '[|]' '$3 == "REJECTED"' disposable.log > disposable.log

# Right: write to a different file.
awk -F '[|]' '$3 == "REJECTED"' orders.log > rejected-orders.log
```

Changing `>` to `>>` is not an in-place editing strategy either. You would be reading a file while adding more data to it; depending on the command and what it reads, the added data can be processed again. Use a separate destination.

### A Field Split Is Not a General Parser

`awk -F '[|]'` works because this fixture has a simple contract: bars separate fields and cannot occur inside them. CSV is a format in which a quoted field can contain commas, and JSON strings can contain text that looks like field syntax. A field split or a whole-line search does not understand those rules.

For example, suppose a different Java service emits one JSON object per line in `orders.jsonl`. If `jq`, a JSON processor, is installed, use its field selection rather than a substring search. The first command below misses a valid record if it contains a space after the colon. The second command parses each object, checks its `status` property, and emits string reasons without JSON quotation marks.

```bash
# Wrong: this depends on the spacing of serialized JSON.
grep -F '"status":"REJECTED"' orders.jsonl

# Right: compare the parsed property and select the reason.
jq -r 'select(.status == "REJECTED") | .reason' orders.jsonl
```

The bar inside the quoted `jq` program is part of that program, not a Bash pipe. Quoting keeps the two meanings separate.

**Key points**
- Keep stderr out of the data path unless you intend to parse it too.
- Never redirect transformed output to the file you are reading.
- Choose a tool that understands the input format, not just its punctuation.

## Putting It All Together

Build the report in the lab using three paths: `orders.log` is the input, `rejection-counts.txt` is the published output, and `report-errors.txt` holds diagnostics. Use a temporary report for the current run so readers of the published path do not see a half-written file. In this example, a subshell keeps the shell options and file-descriptor changes local to the report.

```mermaid
flowchart TD
    A["Open report-errors.txt"] --> B["Create temporary report"]
    B --> C["Run counting pipeline"]
    C -->|"Success"| D["Rename to rejection-counts.txt"]
    C -->|"Failure"| E["Remove temporary report"]
    D -->|"Rename fails"| E
    E --> F["Keep the old report"]
```
1. `Open report-errors.txt` sends the subshell’s diagnostics to a file so they cannot be mistaken for counts.
2. `Create temporary report` makes a unique file in the same directory as the published report.
3. `Run counting pipeline` selects the reasons, groups them, counts them, and writes the ordered result into the temporary report.
4. On `Success`, `Rename to rejection-counts.txt` replaces the destination with the finished report.
5. On `Failure`, or if `Rename fails`, `Remove temporary report` discards the unusable result. `Keep the old report` means the previous published file, if present, remains available.

Run this where you created the fixture. `mktemp` creates a unique file from the template. `trap` registers a command to run when the subshell exits, including after an explicit failure. `exec` with only a redirection changes the current subshell’s stderr without starting another program.

```bash
(
    set -o pipefail
    exec 2> report-errors.txt || exit 1

    temporary_report=$(mktemp ./.rejection-counts.XXXXXX) || exit 1
    trap 'rm -f -- "$temporary_report"' EXIT

    if awk -F '[|]' '$3 == "REJECTED" { print $4 }' orders.log |
        LC_ALL=C sort |
        uniq -c |
        LC_ALL=C sort -nr > "$temporary_report"
    then
        # Publish only after all four commands have succeeded.
        mv -T -- "$temporary_report" rejection-counts.txt
    else
        printf '%s\n' 'Could not build the rejection report.' >&2
        exit 1
    fi
)
```

On Linux with GNU `mv`, `-T` treats the target as a file path rather than moving into it if it happens to be a directory. Keeping the temporary file next to the destination lets the filesystem replace the report with a rename rather than a cross-filesystem copy. With an ordinary local filesystem, the rename changes what readers opening the published path see in one operation: they get the old complete file or the new complete file. Readers that already opened the old file can keep reading it. This is a publication guarantee, not a guarantee that the report survives a power loss.

Check the subshell’s status before interpreting a report. A failed run intentionally leaves any previous report in place, so finding a file at the expected path does not prove it is fresh. For a controlled failure test, run the block again with `missing-orders.log` as the input. Confirm that the run returns a nonzero status, that `report-errors.txt` describes the failure, and that the previous counts are unchanged.

Use the pattern when someone depends on the completeness of the output. For a quick look at a disposable extract, print the pipeline to your terminal and skip the temporary file. For a live log that is still being written or rotated, decide which time window and files you want to report on first. An atomic output rename does not give you a snapshot of a changing input.

**Key points**
- Keep input, output, and diagnostics on separate paths.
- Check the status of the whole pipeline before publishing its output.
- Publish a completed report by renaming a temporary file in the destination directory.
- A successful report describes the bytes you read, not a guaranteed snapshot of a live log.
