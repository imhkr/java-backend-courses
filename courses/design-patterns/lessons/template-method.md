# Template Method

The billing team has two jobs that turn a ledger into a file. One writes a CSV for finance. The other writes a tab-separated file for reconciliation. Both jobs must reject invalid rows before writing anything, and both must report success only after the file has closed.

At first, each job owns the whole sequence. Then finance adds a new validation rule. Its job checks the full ledger before opening the file, but the reconciliation job checks one row at a time as it writes. A bad row near the end now leaves a partial file that looks like a usable export.

The team doesn't need to make the two file formats alike. It needs one place to decide when validation runs, who opens and closes the file, and what counts as success. Each format should decide only how to write a header and a row.

After the change, both jobs enter through the same method. The format-specific code still writes different text, but it no longer gets to choose when a file is opened or what happens after a write fails.

**Template Method is a design pattern in which a base class fixes the order of an operation and lets subclasses implement selected steps without changing that order.**

## Decide Who Owns the Order

Start with the rule that prompted the change: an invalid row must not create an output file. This is an *invariant*, a rule that must hold for every format. Whether a field is separated by a comma or a tab is not an invariant. It is a format decision.

If each format owns the entire export, each must enforce the invariant separately. One can still validate too late even when the other gets it right. If the base class owns the export, it can validate all rows before opening a file. That changes who has permission to make a decision, not just where the code lives.

```mermaid
flowchart TD
    A["Validate rows, stopping at the first invalid row"] --> B["Validation passed?"]
    B -->|No| C["Reject without opening"]
    B -->|Yes| D["Open output file"]
    D -->|Success| E["Write header and rows"]
    E -->|Success| F["Close output file"]
    F -->|Success| G["Return row count"]
    F -->|Failure| H["Propagate failure"]
    D -->|Failure| H
    E -->|Failure| I["Attempt close"]
    I --> H
```
1. **Validate rows, stopping at the first invalid row** checks the input before opening the output file. **Validation passed?** is yes only if every row passes.
2. On **No**, **Reject without opening** ends the call with an input error. On **Yes**, **Open output file** tries to create a new file. An open failure propagates to the caller.
3. After a successful open, **Write header and rows** uses the selected format. If a format step throws, the template attempts to close the writer before the failure propagates.
4. On the normal path, **Close output file** flushes buffered text and releases the resource. The template returns the row count only if closing succeeds; otherwise the close failure propagates.

A *template method* is the method that owns that sequence. It need not have “template” in its name. Here it is `export`. An *extension point* is a method the sequence calls so that a subclass can supply one decision. For this export, `writeHeader` and `writeRow` are required extension points: without them, the base class cannot produce a file.

An optional extension point is often called a *hook*. A base class can give a hook a default implementation so that subclasses override it only when needed. Don't add one just because the pattern permits it. A hook such as `afterWrite` sounds harmless until one format uses it to upload a file before the writer closes. If publication is part of the export contract, it belongs in a step whose timing and failure rules are clear.

This design is most useful when the order matters and the variants are narrow. If the two jobs merely share a few lines, a helper method may be enough. Conversely, if one export must stream millions of rows while another must sort and aggregate the whole ledger first, a single fixed sequence is likely to serve neither well.

**Key points**
- Put rules that every format must follow in the template method.
- Give subclasses decisions about representation, not permission to reorder the operation.
- Add a hook only when you can say when it runs and what happens if it fails.

## Build the Exporter

This example exports bounded ledger snapshots. A row contains an account code and an amount in cents. The account code is restricted to uppercase letters, digits, underscores, and hyphens. That rule keeps separators and line breaks out of the text; this is not a general-purpose CSV implementation. Zero and negative amounts are allowed because the ledger can contain zero entries and adjustments.

```java
package com.example.export;

public record LedgerRow(String accountCode, long amountCents) {
}
```

The tempting first version is to make each exporter responsible for the entire job. This class creates a new tab-separated file, but validates the rows as it writes them.

```java
package com.example.export;

import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.regex.Pattern;

public final class LateValidationTsvExporter {
    private static final Pattern ACCOUNT_CODE =
            Pattern.compile("[A-Z0-9_\\-]{1,32}");

    public int export(List<LedgerRow> rows, Path target) throws IOException {
        try (BufferedWriter writer = Files.newBufferedWriter(
                target, StandardCharsets.UTF_8, StandardOpenOption.CREATE_NEW,
                StandardOpenOption.WRITE)) {
            writer.write("account_code\tamount_cents\n");
            for (LedgerRow row : rows) {
                // Too late: the file is already open and may contain valid rows.
                if (row.accountCode() == null
                        || !ACCOUNT_CODE.matcher(row.accountCode()).matches()) {
                    throw new IllegalArgumentException("Invalid account code");
                }
                writer.write(row.accountCode());
                writer.write('\t');
                writer.write(Long.toString(row.amountCents()));
                writer.write('\n');
            }
        }
        return rows.size();
    }
}
```

Give the base class sole ownership of the public entry point. Declaring `export` as `final` prevents a subclass from overriding it. Declaring the two format methods as `protected abstract` keeps them out of `LedgerExporter`'s public API. Each concrete subclass must provide or inherit implementations; an abstract subclass may leave the methods unimplemented. The base class still trusts subclass code: a format must write the supplied text and must not close the writer, retain it, or perform unrelated work.

```mermaid
flowchart LR
    A["Caller"] --> B["LedgerExporter.export"]
    B --> C["Snapshot and validate"]
    C -->|Valid| D["Open writer"]
    C -->|Invalid| H["Input error"]
    D --> E["Format writes"]
    E --> F["Close writer"]
    F --> G["Row count"]
```
1. **Caller** enters through **LedgerExporter.export**, whichever format it has selected.
2. **Snapshot and validate** captures the input rows and checks the account codes. The **Invalid** branch ends with **Input error**, so no writer is opened.
3. The **Valid** branch reaches **Open writer**. The base class owns the writer; **Format writes** supplies only the header and row text.
4. On the successful path shown, **Close writer** finishes before **Row count** goes back to **Caller**. Opening, writing, or closing can still fail as shown in the first diagram.

```java
package com.example.export;

import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Objects;
import java.util.regex.Pattern;

public abstract class LedgerExporter {
    private static final Pattern ACCOUNT_CODE =
            Pattern.compile("[A-Z0-9_\\-]{1,32}");

    public final int export(List<LedgerRow> input, Path target) throws IOException {
        Objects.requireNonNull(target, "target");
        List<LedgerRow> rows = List.copyOf(input);
        validate(rows); // Reject invalid rows before creating the file.

        try (BufferedWriter writer = Files.newBufferedWriter(
                target, StandardCharsets.UTF_8, StandardOpenOption.CREATE_NEW,
                StandardOpenOption.WRITE)) {
            writeHeader(writer);
            for (LedgerRow row : rows) {
                writeRow(writer, row);
            }
        }
        return rows.size();
    }

    private static void validate(List<LedgerRow> rows) {
        for (int index = 0; index < rows.size(); index++) {
            String accountCode = rows.get(index).accountCode();
            if (accountCode == null || !ACCOUNT_CODE.matcher(accountCode).matches()) {
                throw new IllegalArgumentException(
                        "Invalid account code at row " + (index + 1));
            }
        }
    }

    protected abstract void writeHeader(BufferedWriter writer) throws IOException;

    protected abstract void writeRow(BufferedWriter writer, LedgerRow row)
            throws IOException;
}
```

`List.copyOf` gives the export an unmodifiable list and rejects null elements. It may reuse a suitable unmodifiable input list. It does not clone each row, which is fine here: `LedgerRow` contains only a `String` and a primitive `long`. The caller must not change a mutable input list while the snapshot is being taken. A copy is not a concurrency protocol.

The format classes write one line at a time. They don't need the output path, the input list, or a success callback. The examples use explicit `\n` line endings so the file format does not change with the machine running the export.

```java
package com.example.export;

import java.io.BufferedWriter;
import java.io.IOException;

public final class CsvLedgerExporter extends LedgerExporter {
    @Override
    protected void writeHeader(BufferedWriter writer) throws IOException {
        writer.write("account_code,amount_cents\n");
    }

    @Override
    protected void writeRow(BufferedWriter writer, LedgerRow row) throws IOException {
        writer.write(row.accountCode());
        writer.write(','); // CSV chooses the field separator, not the write order.
        writer.write(Long.toString(row.amountCents()));
        writer.write('\n');
    }
}
```

```java
package com.example.export;

import java.io.BufferedWriter;
import java.io.IOException;

public final class TsvLedgerExporter extends LedgerExporter {
    @Override
    protected void writeHeader(BufferedWriter writer) throws IOException {
        writer.write("account_code\tamount_cents\n");
    }

    @Override
    protected void writeRow(BufferedWriter writer, LedgerRow row) throws IOException {
        writer.write(row.accountCode());
        writer.write('\t');
        writer.write(Long.toString(row.amountCents()));
        writer.write('\n');
    }
}
```

With one row, `new LedgerRow("OPS_42", -1250)`, the CSV contains `account_code,amount_cents` on the first line and `OPS_42,-1250` on the second. Both exporters return `1` for that input. An empty list writes only the header and returns `0`. `CREATE_NEW` fails if the destination already exists; the exporter does not replace it.

**Key points**
- `final` protects the workflow; `protected abstract` marks the required format decisions.
- The base class owns the resource lifetime and returns only after a successful close.
- An unmodifiable list preserves the checked rows during export, but the caller must supply a stable input.

## Under the Hood

There is no framework that discovers this pattern. The Java class layout makes it work. At compile time, the compiler checks that each concrete exporter implements both abstract methods. It also rejects any attempt to override the final `export` method. Those checks happen before an application can start.

When the exporter classes are first used, Java initializes their classes as required. The base class compiles the account-code expression into a shared `Pattern` once per initialization of `LedgerExporter`, not once per row. Constructing `new CsvLedgerExporter()` selects the concrete class but does not open a file or allocate a buffer for a future export. You can construct an exporter at application startup or when selecting a format. File I/O happens at call time and only if the input checks pass.

```mermaid
sequenceDiagram
    participant C as Caller
    participant T as Template
    participant F as Files
    participant O as Format
    participant W as Writer
    C->>T: export rows and path
    T->>T: Copy list and validate
    T->>F: Open new UTF-8 file
    F-->>T: Return buffered writer
    T->>O: writeHeader
    O->>W: Write header text
    loop For each checked row
        T->>O: writeRow
        O->>W: Write row text
    end
    T->>W: close
    W-->>T: Close succeeds
    T-->>C: Return row count
```
1. **Caller** passes the rows and path to **Template**, which runs the body of `LedgerExporter.export` on the concrete exporter instance.
2. **Template** performs **Copy list and validate**. It works from the stable list and checks every account code before requesting a writer.
3. **Template** asks **Files** to **Open new UTF-8 file**. On this successful path, **Files** returns **Writer**, a `BufferedWriter` through which the export writes text.
4. **Template** calls `writeHeader` on **Format**. Java selects the subclass implementation, and **Format** sends the header text to **Writer**.
5. **For each checked row**, **Template** calls `writeRow` on **Format**, and **Format** sends that row's text to **Writer**. **Template** controls the loop; **Format** controls each line.
6. **Template** calls `close` on **Writer** when the try-with-resources block exits. **Close succeeds** means that the writer finished closing without throwing. **Template** then sends **Caller** the row count.

### One Receiver, Two Roles

`Template` and `Format` are distinct roles in the diagram, not distinct objects. If you call `export` through a variable of type `LedgerExporter` holding a `CsvLedgerExporter`, the receiver is still that `CsvLedgerExporter`. The final method body comes from the base class. Inside it, the calls to `writeHeader` and `writeRow` run on the same `this`. *Dynamic dispatch* means Java selects the implementation of an overridable method from the receiver's actual class. That is how `CsvLedgerExporter.writeRow` runs even though the loop is written in `LedgerExporter`.

For these instance calls, `javac` emits `invokevirtual`, the JVM instruction for an ordinary virtual method invocation. A call to a final instance method can also use `invokevirtual`: `final` rules out overriding; it doesn't require a special instruction at the call site. A just-in-time compiler, which optimizes code while the program runs, may inline calls it can resolve. The design does not depend on that optimization. The observable rule remains the same: the fixed method calls the appropriate format implementation.

### One Call, One Resource Lifetime

On each invocation, the method keeps the list reference, path, and writer in local variables. The validation loop creates a matcher from the shared `Pattern` for each non-null account code it reaches, stopping at the first invalid code. No loop position, row, or writer is stored on the exporter. The JDK's `Files.newBufferedWriter` gives the method a `BufferedWriter`; the writer accepts characters, and the output is encoded as UTF-8. A call to `write` does not necessarily cause an immediate filesystem write. The buffer makes it possible to pass text onward in larger chunks.

No worker thread is created by the exporter. Validation, extension-point calls, and closing all run on the calling thread. The thread can encounter slow file I/O during a write or on close. Sharing a stateless exporter instance is different from sharing a writer: two calls can hold different writers, but the application still has to assign distinct output paths or handle the collision.

Try-with-resources makes the cleanup rule part of the method. If the writer opens and a format step throws, Java attempts to close the writer before the exception leaves `export`. If close throws a different exception, the write failure remains primary, and the close failure is attached as a *suppressed exception* if suppression is enabled on the primary exception. If both steps throw the same exception instance, the attempt at self-suppression throws `IllegalArgumentException`. If writing returns normally and close throws, the close exception leaves the method and the row count is never returned. If the open itself throws, the method has no writer to close.

The distinction matters in incident response. When the caller receives a write exception, the file may already contain some data. Closing can flush more buffered text; it does not undo anything already written. Closing successfully also does not promise the file will survive a power loss. The row count says the method completed successfully, not that storage has given a durability guarantee.

### See It Yourself

Compile the example and inspect the instructions for `LedgerExporter`. The following command assumes the classes are under `target/classes`; substitute your build's class directory if it differs.

```bash
javap -c -p -classpath target/classes com.example.export.LedgerExporter
```

Find `export` and look for the call to `Files.newBufferedWriter`, the `invokevirtual` instructions for `writeHeader` and `writeRow`, and the calls to `BufferedWriter.close`. The exception-handling code shows how the compiler preserves the primary failure and records a suppressed close failure. Then set breakpoints at `LedgerExporter.export` and `CsvLedgerExporter.writeRow`. Step from the loop into the format method and inspect `this` at both breakpoints: you are looking at the same instance.

**Key points**
- The base method and subclass steps run on the same receiver and thread.
- Class initialization prepares the shared pattern; a call that successfully opens the file gets its own writer.
- Try-with-resources attempts cleanup after a body failure; it does not roll back file writes.

## Plan for Failure Under Load

The base class now prevents one specific incident: a bad account code causing creation of a partial file. It does not prevent partial files after an I/O failure, and a reader can see a newly created file before the writer closes. If a downstream job treats the existence of the file as a completion signal, the sequence still violates the downstream contract.

One solution is *staging*: write to a private location first, then move the completed file into the consumer's directory. When the filesystem supports an *atomic move*, a consumer looking for the destination name sees either no file or the completed file, rather than intermediate contents. This is a change to the publication step, not a new responsibility for `writeRow`.

```mermaid
flowchart TD
    A["Create staging directory that consumers ignore"] -->|Success| B["Export staged file"]
    A -->|Creation fails| H["Propagate failure"]
    B -->|Export fails| C["Attempt staging cleanup"]
    B -->|Export returns normally| D["Attempt atomic move"]
    D -->|Move fails| C
    C --> H
    D -->|Move succeeds| E["Published file"]
    E --> F["Attempt staging cleanup"]
    F -->|Cleanup succeeds| G["Return row count"]
    F -->|Cleanup fails| I["Propagate cleanup failure; file remains published"]
```
1. The publisher creates a staging directory that consumers are configured to ignore. If creation succeeds, **Export staged file** runs the same validation, format steps, and closing as before.
2. If validation, opening, writing, or closing fails, the publisher attempts staging cleanup before propagating the failure. Cleanup checks or deletes the staged file first, then attempts to delete the directory if that first step succeeds.
3. Only if the entire export returns normally does the publisher **Attempt atomic move**. If the move fails, the publisher attempts cleanup and propagates the failure instead of copying bytes into view.
4. A successful move makes the completed file visible at the watched name. The publisher then attempts staging cleanup. If cleanup fails, the call throws even though the file is already published.

The publisher below assumes the output directory is trusted and producers supply a fresh target path that no other producer will claim. This matters because `ATOMIC_MOVE` does not guarantee rejection of an existing target: handling an existing target is provider-specific. If the business requires strict no-overwrite behavior, do not use an existence check as a substitute for exclusive ownership. Reserve the name outside this example or use a publication mechanism that guarantees the required semantics.

```java
package com.example.export;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.List;
import java.util.Objects;

public final class ExportPublisher {
    private final LedgerExporter exporter;

    public ExportPublisher(LedgerExporter exporter) {
        this.exporter = Objects.requireNonNull(exporter, "exporter");
    }

    public int publish(List<LedgerRow> rows, Path target) throws IOException {
        Path destination = target.toAbsolutePath();
        Path stagingDirectory = Files.createTempDirectory(
                destination.getParent(), ".ledger-stage-");
        Path stagedFile = stagingDirectory.resolve("ledger");

        try (StagedOutput stagedOutput = new StagedOutput(stagingDirectory, stagedFile)) {
            int rowCount = exporter.export(rows, stagedOutput.file());
            Files.move(stagedOutput.file(), destination,
                    StandardCopyOption.ATOMIC_MOVE); // Never fall back to a visible copy.
            return rowCount;
        }
    }

    private record StagedOutput(Path directory, Path file) implements AutoCloseable {
        @Override
        public void close() throws IOException {
            Files.deleteIfExists(file);
            Files.deleteIfExists(directory);
        }
    }
}
```

Configure consumers to ignore the staging directories; a leading dot is a naming convention, not access control. Creating a staging directory under the destination's parent helps keep both paths on the same filesystem, but the provider can still reject an atomic move. The code reports that failure rather than silently weakening the publication promise. One difference from the base exporter is that the publisher creates a staging directory before validation. An invalid row still cannot create the published file.

Notice the failure boundary after `Files.move`. If the move succeeds but cleanup of the now-empty staging directory fails, `publish` throws even though the destination is visible. Don't retry that exception as if nothing happened. A production publisher can record the completed move separately and handle orphaned directories as cleanup work. Likewise, a terminated process may never execute `close`; staging needs an operational cleanup policy, not just a `try` block.

The other pressure point is input size. The exporter needs all rows available before it starts writing. A mutable list may require a copy of its references, and every row is visited once to validate it and again to write it. With several large exports in flight, the live input lists and copies compete for heap while slow disks keep those calls open. For a nightly snapshot with a known maximum size, that cost may be acceptable. For unbounded input, set a size limit or design a staged streaming workflow: validate each row as it arrives, and withhold publication until the whole stream has passed. That changes the invariant from “no bytes written for invalid input” to “no invalid output published.”

Bound concurrent exports where jobs are admitted, not inside `writeRow`. Under load, extra writers against the same slow filesystem can raise queueing time without finishing jobs faster. Make overload visible as an admission failure or a bounded queue, and observe how many exports are active, how many fail, and how long they spend writing or publishing. Retrying a direct export to the same name after an I/O failure may hit `CREATE_NEW` because the first attempt left a file. Decide whether an attempt owns that artifact before deleting it or retrying.

**Key points**
- Validation protects against bad input, not partial files caused by I/O failures.
- Stage and atomically move when file visibility is the completion signal.
- Treat cleanup failure after publication differently from a failed write.
- Bound input size and concurrent exports before slow storage turns into heap pressure.

## What Template Method Is NOT

```mermaid
flowchart TD
    A["Proposed variation"] --> B["What varies or remains shared?"]
    B -->|Fits an existing step in the fixed workflow| C["Override that step"]
    B -->|Same operation contract, different workflows| E["Use separate workflows"]
    B -->|Only a helper is shared| F["Extract the helper"]
    B -->|Independent policies vary| G["Compose components"]
```
1. **Proposed variation** is the next requirement, such as a new file format or a checksum that must accompany a completed export.
2. If the workflow still fits and an existing extension point covers the change, **Override that step**. If no step fits, decide whether the change needs a new phase or a separate component.
3. If the operation contract is shared but the sequence differs, **Use separate workflows**. If only a helper is shared, **Extract the helper**.
4. If policies vary independently, **Compose components**. For example, staging can wrap either format without changing the template's validation and writing sequence.

### Not a Way to Replace the Whole Operation

A *strategy* is a replaceable implementation of an operation. Here, a batch job that streams directly to an object store may have a different failure boundary, different resources, and no local output file. The useful abstraction is then the operation the caller needs, not a common parent that assumes a `BufferedWriter` and a local `Path`. A template is appropriate only when every implementation can honestly follow the order it fixes.

### Not Inheritance Just to Share a Helper

If two unrelated jobs both need to validate an account code, extract a validator. Neither job should extend `LedgerExporter` to borrow a regular expression. That would couple both jobs to a contract about file creation and closing that has nothing to do with their shared need. The template earns its place by protecting the order of operations, not by saving a few lines.

### Not a Class for Every Combination

CSV versus TSV, direct versus staged publication, and optional compression are independent choices. If you encode all three in subclasses, you need a new class for each combination you ship. *Composition* means assembling an operation from separate collaborating objects. `ExportPublisher` already demonstrates it: it takes a `LedgerExporter` in its constructor and can publish either format without adding `PublishedCsvLedgerExporter` and `PublishedTsvLedgerExporter`. If format also becomes independently configurable at runtime, a formatter object passed into one workflow may be simpler than subclasses.

**Key points**
- Use a template when the order is shared, not when the whole operation varies.
- Share small helpers without inheriting an unrelated workflow.
- Compose independent behaviors instead of naming every combination as a subclass.

## Putting It All Together

Verify the design at its public boundary. A test that checks only `writeRow` can prove the delimiter is right but cannot catch a regression that opens the file before validation. Run the same checks for both concrete exporters: a valid ledger produces the expected contents, a bad last row leaves no destination, and a valid export cannot overwrite an existing file.

```mermaid
flowchart TD
    A["CSV and TSV exporters"] --> B["One valid row"]
    A --> C["Invalid final row"]
    A --> D["Existing destination"]
    B --> E["Check count and exact text"]
    C --> F["Check error and destination absent afterward"]
    D --> G["Check error and original text"]
```
1. **CSV and TSV exporters** both run through the contract checks. Use a separate destination for each format so the cases do not interfere.
2. **One valid row** exercises **Check count and exact text**: the count is one, the header and row use the chosen separator, and the line endings are fixed.
3. **Invalid final row** checks that the call rejects the input and the destination is absent afterward. This would catch a partial file left behind, but it would not catch an exporter that creates the file and then deletes it before throwing.
4. **Existing destination** exercises **Check error and original text**: the direct exporter fails to open the target and leaves its contents intact.

```java
package com.example.export;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class LedgerExporterTest {
    @Test
    void bothFormatsFollowTheExportContract(@TempDir Path directory)
            throws IOException {
        checkContract(new CsvLedgerExporter(), directory.resolve("ledger.csv"), ",");
        checkContract(new TsvLedgerExporter(), directory.resolve("ledger.tsv"), "\t");
    }

    private static void checkContract(
            LedgerExporter exporter, Path target, String separator) throws IOException {
        LedgerRow valid = new LedgerRow("OPS_42", -1250);
        List<LedgerRow> invalid = List.of(valid, new LedgerRow("bad code", 500));

        assertThrows(IllegalArgumentException.class, () -> exporter.export(invalid, target));
        assertTrue(Files.notExists(target));

        String expected = "account_code" + separator + "amount_cents\n"
                + "OPS_42" + separator + "-1250\n";
        assertEquals(1, exporter.export(List.of(valid), target));
        assertEquals(expected, Files.readString(target));

        assertThrows(IOException.class,
                () -> exporter.export(List.of(new LedgerRow("NEW", 400)), target));
        assertEquals(expected, Files.readString(target));
    }
}
```

Test publication separately on a filesystem that represents deployment. The unit test above exercises the direct exporter's creation semantics; it cannot tell you whether the production mount supports atomic moves. If resource cleanup is a concern, add a test format that throws an `IOException` from `writeRow` and verify the caller sees that failure. Do not assert that the direct exporter removes the incomplete file: that was never its contract.

When the team adds a third format, start by asking whether it can fit the same two extension points. If it needs trailing totals, decide whether every format should share a footer phase and whether the base class can supply the totals without mutable state in a subclass. If it needs a different definition of success, keep that workflow separate. The pattern pays for itself when a new format can change what the file says without changing what the exporter promises.

**Key points**
- Test the shared workflow through `export`, not just the output of individual steps.
- Verify filesystem-dependent publication behavior separately from text formatting.
- Keep the template only while all variants share the same definition of success.
