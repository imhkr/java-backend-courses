# Files and NIO

At 02:00, a Java service receives a shipment manifest. A manifest is a text file with one shipment per line. The service counts the lines and writes a small summary for a dashboard. In development, the manifest has 300 lines. In production, it can reach 2 GiB.

The first implementation loads every line into memory before it counts them. That works until two large manifests arrive together. The Java heap, the memory where Java objects live, fills with strings the service needs only long enough to count.

The summary has a separate problem. The service writes it directly to `out/latest.txt`, the same file the dashboard reads. If the dashboard reads the file after the service truncates it but before the rewrite finishes, it may see an empty or partial summary.

The revised service reads one line at a time and writes the summary under a temporary name. Only after it closes the writer does it ask the file system to publish the finished summary in one step. To understand why those changes solve different problems, start with the difference between naming a file and opening it.

**Java NIO file I/O uses `Path` to name file-system entries, `Files` to operate on them, and channels to transfer bytes to or from an open file.**

## Names, Files, and Open Handles

A file-system entry is a name in a directory. It can refer to a regular file, a directory, or a symbolic link, an entry that redirects lookup to another path. A `Path` represents the name, not the entry. `Path.of("incoming", "shipments.txt")` can succeed even if neither `incoming` nor `shipments.txt` exists.

On the standard local file system, an unrooted relative path such as `incoming/shipments.txt` is resolved against the JVM's default directory, normally the process's working directory at launch. A relative path need not be rootless: on Windows, `C:shipments.txt` has the root component `C:` but is not absolute. A service manager can start your program in a different directory than your shell does. Use explicit deployment paths, and log the resolved location when a file cannot be opened.

A file-system provider is the implementation that interprets paths and carries out operations on them. `Path.of(String, String...)` uses the default file system. `Path.of(URI)` selects a provider by URI scheme. A `Path` obtained from another file system can follow different rules. For example, the JDK's ZIP file system lets Java address entries inside an archive using `Path` and `Files`.

```mermaid
flowchart LR
    A["Path"] --> B["Files operation"]
    B --> C["File-system provider"]
    C --> D["Open handle"]
    C --> E["Reported failure"]
```
1. `Path` holds the name the application wants to use. Constructing it does not open the file.
2. `Files operation`, such as `Files.newBufferedReader`, asks to open the named file.
3. `File-system provider` interprets `Path` and tries to open the entry using the requested options.
4. On success, `Open handle` stands for the resource that keeps access to the file open. The reader owns that resource until it closes.
5. On failure, `Reported failure` tells the caller that the requested open could not be completed. For example, a missing file can produce `NoSuchFileException`.

Use path operations to express what you mean. For paths from the same file system, `resolve` joins an unrooted relative child to the base, returns the base for an empty child, and returns an absolute child unchanged. Resolution of a non-absolute child with a root component is provider-dependent. `normalize` removes redundant name components such as `.` and eligible `..` components without inspecting the file system. `toRealPath` requires an existing entry and, by default, follows symbolic links. It describes where lookup lands at that moment; it doesn't reserve that entry for a later open.

```java
package com.example.files;

import java.io.IOException;
import java.nio.file.Path;

public final class ManifestPaths {
    private ManifestPaths() {
    }

    public static Path inputFrom(Path workingDirectory) {
        return workingDirectory.resolve("incoming").resolve("shipments.txt")
                .toAbsolutePath()
                .normalize(); // Cleans up the name without opening the file.
    }

    public static Path existingInputFrom(Path workingDirectory) throws IOException {
        return inputFrom(workingDirectory).toRealPath();
    }
}
```

Here the child path is fixed by the application. If the child can come from a user, `resolve` does not confine it to the base directory. Even a normalized path that starts with the base can lead elsewhere through a symbolic link. For this batch job, keep the input and output directories under the control of trusted writers rather than treating string cleanup as an access restriction.

**Key points**
- `Path` holds a name, not an open file or proof that an entry exists.
- `Files` uses the provider associated with the path to carry out file operations.
- `normalize` rewrites a name; `toRealPath` inspects the file system.

## Read Records, Not Whole Files

A character encoding maps bytes to text. The manifest producer and the Java service agree on UTF-8. Make the encoding contract clear where bytes become characters. `Files.newBufferedReader`, `Files.readAllLines`, and `Files.lines` use UTF-8 in their no-charset overloads; passing it explicitly documents the choice. If a producer writes a different encoding, the service may reject the bytes or interpret them incorrectly either way.

For a small file with a reliable size limit, `Files.readAllLines` is a reasonable choice. It gives you a `List<String>` you can index or traverse repeatedly. In this job, each line is needed only once, and the input size isn't small. Keeping the list adds memory cost without helping the count.

```mermaid
flowchart TD
    A["UTF-8 manifest"] --> B["Whole-file read"]
    B --> C["List of all lines"]
    C --> D["Count from list"]
    A --> E["Buffered line read"]
    E --> F["Current line"]
    F --> G["Update running count"]
    G --> E
    E --> H["End of input"]
    H --> I["Return running count"]
```
1. `UTF-8 manifest` is the same byte input for both approaches.
2. `Whole-file read` decodes the file and collects its lines before the caller can use the result.
3. `List of all lines` retains every line at once.
4. `Count from list` gets the list size after the file has been read. The strings are no longer needed, but they already consumed heap.
5. `Buffered line read` decodes input in chunks and asks for the next line.
6. `Current line` is the next complete line returned to the application.
7. `Update running count` adds one and returns to `Buffered line read` without retaining prior lines.
8. `End of input` is reached when no line remains and `readLine` returns `null`.
9. `Return running count` yields the total after the reader has been closed by the surrounding resource scope.

Here is the wrong implementation for an unbounded manifest. It closes the file for you, but the size of the returned list depends on the entire input.

```java
package com.example.files;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

public final class WholeManifestCounter {
    private WholeManifestCounter() {
    }

    public static long count(Path input) throws IOException {
        return Files.readAllLines(input, StandardCharsets.UTF_8).size(); // Retains every line.
    }
}
```

For the batch job, open a `BufferedReader`. A buffer is reusable memory that holds a chunk of data, so the reader doesn't have to fetch more bytes for every character. `readLine` returns the text without the line ending. It returns an empty string for a blank line and still returns the last line if the file doesn't end with a newline. This example counts physical lines, including blanks. It does not validate shipment records or parse a format in which one record can span several lines.

```java
package com.example.files;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

public final class StreamingManifestCounter {
    private StreamingManifestCounter() {
    }

    public static long count(Path input) throws IOException {
        long lineCount = 0;
        try (BufferedReader reader = Files.newBufferedReader(input, StandardCharsets.UTF_8)) {
            while (reader.readLine() != null) { // Consume one line without retaining it.
                lineCount++;
            }
        }
        return lineCount;
    }
}
```

This version reduces retained memory, not the amount of input read. It still decodes the whole file and creates a string for each call that returns a line. Its memory needs depend in part on the longest line. A malformed producer could send a file with no newline and make one `readLine` consume a large amount of heap. If inputs are untrusted, set a record-length limit and enforce it while reading bounded chunks, before building a full line.

`Files.lines` is another option when a stream pipeline makes the processing clearer. It reads lazily: creating the stream doesn't read all the lines, and consumption can fail after the stream has been returned. Close it with try-with-resources just as you would a reader. Changing from a loop to a stream does not add a record-length limit or make concurrent jobs cheaper.

**Key points**
- Use a whole-file read when the file is small by contract and you need the whole result.
- Use a buffered reader when you need a single pass over text.
- Streaming limits retained history, not the size of a single record.
- State the encoding and what the application counts as a line.

## Under the Hood

Trace `Files.newBufferedReader(input, StandardCharsets.UTF_8)` on the standard Linux file system in OpenJDK. The public API works with other providers and operating systems, but the Linux path makes it possible to follow the call down to an open file descriptor. A file descriptor is a number the operating system uses to identify an open resource in a process.

```mermaid
sequenceDiagram
    participant Job as Job
    participant Files as Files
    participant Provider as Provider
    participant OS as Kernel
    participant Channel as FileChannelImpl
    participant Reader as BufferedReader
    Job->>Files: newBufferedReader with UTF-8
    Files->>Files: Create UTF-8 decoder
    Files->>Provider: newInputStream via Files.newInputStream
    Provider->>Files: Files.newByteChannel
    Files->>Provider: newByteChannel
    Provider->>OS: Open file for reading
    OS-->>Provider: File descriptor on success
    Provider->>Channel: Create channel for descriptor
    Provider-->>Files: Open channel
    Files-->>Provider: Open channel
    Provider->>Provider: Wrap channel in input stream
    Provider-->>Files: InputStream
    Files->>Reader: Wrap InputStreamReader in BufferedReader
    Files-->>Job: BufferedReader
    Job->>Reader: readLine
    loop When decoding requires more bytes
        Reader->>Channel: Read through decoder and input stream
        Channel->>OS: Read from descriptor
        OS-->>Channel: Read result
        Channel-->>Reader: Bytes, EOF, or error through input stream
    end
    Reader-->>Job: Line or null, or throws on failure
    Job->>Reader: close
    Reader->>Channel: Close through wrapped reader and input stream
    Channel->>OS: Close descriptor
```
1. `Job` calls `Files.newBufferedReader` with the path and explicit UTF-8 encoding.
2. `Files.newBufferedReader` creates a UTF-8 decoder and calls `Files.newInputStream`, which delegates to the path's `Provider`.
3. The provider's input-stream implementation calls `Files.newByteChannel`, which dispatches back to the provider to open a channel. With no access options, the file is opened for reading.
4. `Provider` asks `Kernel` to open the path. On success, `Kernel` returns a file descriptor.
5. The open produces a `FileChannelImpl` backed by that descriptor. The provider wraps the channel in an `InputStream` and returns the stream.
6. `Files.newBufferedReader` constructs an `InputStreamReader` using the stream and decoder, then wraps it in a `BufferedReader`.
7. `Files` returns the `BufferedReader` to `Job`.
8. `Job` calls `readLine` to consume the next line.
9. If decoding needs more bytes, the decoder reads through the input stream and channel. A line already buffered as characters does not require this step.
10. The channel reads using the descriptor and passes the bytes, end-of-file indication, or failure back through the stream.
11. `BufferedReader` returns a line, including a possible final line without a terminator, or `null` when there is no next line. A read or decoding failure throws an exception.
12. Try-with-resources closes the `BufferedReader` when `Job` leaves the block.
13. Closing the outer reader closes the wrapped reader, stream, and channel, releasing the descriptor.

### What Gets Built on Open

There is no per-file reader to build at application startup. The JDK makes the default file system available as needed, and a `Path` can be constructed well before the job starts. The descriptor, channel, and reader for this particular input are created during the open, not when the application first stores its path.

`Files.newBufferedReader` creates a `CharsetDecoder` for the selected encoding and opens an input stream with `Files.newInputStream`. The stream wraps a channel opened by the path's `FileSystemProvider` implementation. On the standard OpenJDK Linux implementation, the channel for a local regular file is a `FileChannelImpl`. This is the object that connects Java channel operations to the open file descriptor. A later read uses the open handle rather than looking the pathname up again.

`Files` wraps the byte stream in an `InputStreamReader`, then wraps that reader in a `BufferedReader`. `InputStreamReader` uses OpenJDK's `StreamDecoder` to turn bytes into characters. `BufferedReader` keeps a character array and indexes marking the part it hasn't consumed. The two layers solve different problems: the decoder can handle a UTF-8 character whose bytes cross a refill boundary, while the buffered reader looks for a line ending in the decoded text.

### What Happens on Each Read

If the character array already contains the next line, `BufferedReader.readLine` can return it without reading more bytes. If the line crosses a buffer boundary, the reader collects the pieces across refills. That's why a fixed-size buffer does not, by itself, cap the length of a returned line.

When the decoder needs more bytes, it reads from the stream backed by the channel. A sequential read advances the open file's position by the number of bytes read; reaching EOF does not advance it. The operating system may satisfy the read from its page cache, the memory it uses to hold recently accessed file data. If the requested data is not cached, the read can wait for storage. Neither a Java buffer refill nor a native read implies a fresh physical disk operation.

This is synchronous I/O: the calling code does not get a result until the read has enough information to return or fail. The reader does not start an application worker to count lines. If you run 50 jobs concurrently, you create up to 50 independently open inputs that compete for storage, cache, and file descriptors. Choose concurrency by measuring the workload, not just by asking how many threads the JVM can run.

A channel also lets you work below the text layer. `ByteBuffer` tracks a position and a limit. A channel read advances the buffer position by the number of bytes it placed there. `flip` sets the limit to that position and rewinds the position, making those bytes available to the consumer. `clear` resets the position and limit for another read; it does not erase the bytes. Use this level for binary data or byte-level algorithms, not to reimplement UTF-8 line decoding.

```java
package com.example.files;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

public final class ManifestByteCounter {
    private ManifestByteCounter() {
    }

    public static long countLineFeedBytes(Path input) throws IOException {
        ByteBuffer buffer = ByteBuffer.allocate(8192);
        long count = 0;
        try (FileChannel channel = FileChannel.open(input, StandardOpenOption.READ)) {
            while (channel.read(buffer) != -1) {
                buffer.flip(); // Read only the bytes the channel just supplied.
                while (buffer.hasRemaining()) {
                    if (buffer.get() == 0x0A) {
                        count++;
                    }
                }
                buffer.clear();
            }
        }
        return count;
    }
}
```

The method counts newline bytes, not text lines. For UTF-8 input containing `A`, one line feed, and then `B`, it returns `1`; `StreamingManifestCounter` returns `2`. Counting bytes is useful when byte delimiters are the contract. It neither validates the encoding nor gives you `readLine` semantics.

### See It Yourself

On Linux with `strace` installed, compile the two counters and trace a small input. Put each public class in its own same-named source file under `src/com/example/files`. The `javac` command expects both `StreamingManifestCounter.java` and `ManifestByteCounter.java` there. JShell loads the compiled classes from `classes`.

```bash
mkdir -p classes incoming
javac -d classes \
  src/com/example/files/StreamingManifestCounter.java \
  src/com/example/files/ManifestByteCounter.java
printf 'A\nB' > incoming/shipments.txt

strace -f -y -e trace=%file,read,close -o nio.trace \
  jshell --class-path classes <<'EOF'
import java.nio.file.Path;
import com.example.files.StreamingManifestCounter;
import com.example.files.ManifestByteCounter;
var input = Path.of("incoming", "shipments.txt");
System.out.println(StreamingManifestCounter.count(input));
System.out.println(ManifestByteCounter.countLineFeedBytes(input));
/exit
EOF

rg 'shipments\.txt' nio.trace
```

`-f` follows the process running the JShell snippets. `-y` annotates descriptors with their paths, so you can distinguish the manifest's reads and closes from JVM startup activity. Look for an open, reads, and a close for each counter. To see why the text count differs, set a debugger breakpoint on `BufferedReader.readLine` and inspect the final call that returns `B` before the next call returns `null`.

**Key points**
- The provider opens the file at run time; building a `Path` doesn't allocate a descriptor.
- The channel moves bytes, the decoder produces characters, and `BufferedReader` finds line endings.
- Buffered reads can avoid a system call; system calls can avoid physical storage reads.
- Close the outer reader or channel to release the open resource.

## Publish a Complete Result

The dashboard opens `latest.txt` whenever it refreshes. It needs a complete summary from one run, not a mix of old and new bytes. By default, `Files.writeString` opens the destination for writing, creates it if needed, and truncates it if it already exists. Truncation sets its length to zero before the new contents are written.

```java
package com.example.files;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

public final class DirectSummaryWriter {
    private DirectSummaryWriter() {
    }

    public static void publish(Path target, String summary) throws IOException {
        Files.writeString(target, summary, StandardCharsets.UTF_8); // Truncates the live file first.
    }
}
```

Instead, write a temporary file in the destination directory, close it, and move it into place with `ATOMIC_MOVE`. An atomic move makes the name change indivisible with respect to other file-system operations. On a file system that supports atomic replacement of an existing target, a reader opening the name sees either the old file or the finished new file. Before the first publication, there may be no file yet.

```mermaid
flowchart TD
    A["Previous summary or no file"] --> B["Stage summary in sibling temporary file"]
    B -->|Write and close succeed| D["Request atomic move"]
    B -->|Create, write, or close fails| F["Report publication failure"]
    D -->|Success| E["Finished summary at target"]
    D -->|Failure| F
```
1. `Previous summary or no file` is what readers can see before publication. Staging leaves the target alone.
2. `Stage summary in sibling temporary file` creates a separate entry in the target directory and writes the summary there. `Files.writeString` closes its output stream before returning.
3. `Request atomic move` runs only after staging succeeds. It asks the provider to replace or create the target entry atomically.
4. A successful move puts the `Finished summary at target` for readers that subsequently open the name.
5. A staging or move failure reaches `Report publication failure`. Neither path falls back to writing directly to the live target.

`ATOMIC_MOVE` has an important portability limit: when you request it, other move options are ignored, and if the target exists, the provider may replace it or fail. Passing `REPLACE_EXISTING` alongside `ATOMIC_MOVE` does not change that contract. Verify atomic replacement on the mounted output volume that production will use, including a second publication over an existing file. Creating the temporary file next to the target avoids a cross-volume move, but it doesn't guarantee support.

```java
package com.example.files;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

public final class AtomicSummaryWriter {
    private AtomicSummaryWriter() {
    }

    public static void publish(Path outputDirectory, String summary) throws IOException {
        Path target = outputDirectory.resolve("latest.txt");
        Path temporary = Files.createTempFile(outputDirectory, "summary-", ".tmp");
        try {
            Files.writeString(temporary, summary, StandardCharsets.UTF_8);
            Files.move(temporary, target, StandardCopyOption.ATOMIC_MOVE); // Publish only after close.
        } catch (IOException | RuntimeException failure) {
            try {
                Files.deleteIfExists(temporary);
            } catch (IOException | RuntimeException cleanupFailure) {
                failure.addSuppressed(cleanupFailure);
            }
            throw failure;
        }
    }
}
```

The output directory must already exist and be writable by the job. If the provider cannot move atomically, `AtomicMoveNotSupportedException` lets the caller report a deployment mismatch. A direct-write fallback would discard the guarantee the dashboard depends on. The cleanup code keeps the first failure as the main exception even if deleting the temporary file also fails.

Atomic visibility is not durability. Durability means the update survives a crash or loss of power. Closing the writer makes the written data available to the operating system; it doesn't necessarily persist it to storage. `FileChannel.force(true)` requests persistence of changes made through that channel, including file metadata. It does not, by itself, guarantee that a later rename of the directory entry survives a crash. If the summary must survive power loss, choose and test a storage-specific persistence protocol rather than inferring it from `ATOMIC_MOVE`.

Deployment also determines who can read the replacement. The destination now names the temporary file; it is not an in-place update that preserves the old file's permissions. Verify access as the dashboard's operating-system account. Keep one publisher per target, or coordinate publication order explicitly. Two jobs can both publish complete files and still leave you with stale data if the older job finishes last.

**Key points**
- Writing directly to a live path can expose empty or partial content.
- Write and close a sibling temporary file before requesting an atomic move.
- Verify atomic replacement and reader permissions on the actual deployment volume.
- An atomic move does not guarantee durable storage or order concurrent publishers.

## What Files and NIO Is NOT

```mermaid
flowchart TD
    A["Files and NIO"] --> B["Path is a name"]
    A --> C["Channel can block"]
    A --> D["One atomic move publishes one target"]
    B --> E["Open for the actual result"]
    C --> F["Bound concurrent reads"]
    D --> G["Coordinate the wider workflow"]
```
1. `Files and NIO` gives the job tools to name, open, and publish files, with a different guarantee at each boundary.
2. `Path is a name` means storing a path doesn't tell you whether a later operation will succeed.
3. `Open for the actual result` means attempting the required operation and handling its result instead of relying on an earlier status check.
4. `Channel can block` means a synchronous file read may wait for storage despite using NIO.
5. `Bound concurrent reads` limits how many input handles and read workloads you keep active.
6. `One atomic move publishes one target` means the move removes the staging name and creates or replaces one live name. It doesn't publish several independent targets together.
7. `Coordinate the wider workflow` is necessary when several files, producers, or consumers must agree on which run is current.

### Not a Promise About Later Access

Don't check `Files.exists(input)` to decide whether an open will succeed. A file can disappear between the check and the open. `Files.exists` also returns `false` if existence cannot be determined, so it is not a reliable way to distinguish a missing file from an inspection problem. Open the file and handle the failure where the application knows whether it should skip, alert, or retry.

```java
package com.example.files;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.OptionalLong;

public final class CheckedManifestRead {
    private CheckedManifestRead() {
    }

    public static OptionalLong countIfPresent(Path input) throws IOException {
        if (!Files.exists(input)) { // This check can't promise the result of the read.
            return OptionalLong.empty();
        }
        return OptionalLong.of(StreamingManifestCounter.count(input));
    }
}
```

For a job that treats missing input as normal, represent that particular open failure as an empty result. Keep a zero-line manifest distinct from an absent one, and let other I/O failures propagate. Here the catch surrounds only the open; it does not reinterpret a failure during reading or closing as a missing file.

```java
package com.example.files;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.util.OptionalLong;

public final class OptionalManifestRead {
    private OptionalManifestRead() {
    }

    public static OptionalLong countIfPresent(Path input) throws IOException {
        BufferedReader reader;
        try {
            reader = Files.newBufferedReader(input, StandardCharsets.UTF_8); // Attempt the open.
        } catch (NoSuchFileException missingInput) {
            return OptionalLong.empty();
        }

        try (reader) {
            long lines = 0;
            while (reader.readLine() != null) {
                lines++;
            }
            return OptionalLong.of(lines);
        }
    }
}
```

### Not Automatically Nonblocking

In nonblocking I/O, an operation can return when no data is ready rather than waiting for it. `FileChannel` is not a `SelectableChannel`, the kind of channel that can register with a Java `Selector` to report readiness. A regular file read can block. A byte buffer gives you control over byte transfer; it doesn't give you a readiness notification. If a server uses a thread to keep network requests moving, don't run a multi-gigabyte file scan on that thread. Send the work to a bounded job runner instead.

### Not a Multi-File Transaction

A transaction groups changes so observers don't see only part of the group. Moving `latest.txt` and `latest.checksum` separately makes each name change independently; a reader can see a new summary with an old checksum. If the two values need to agree, put them in one published file. If several files are necessary, design readers to open one published index that names an immutable set of versioned files. Keep those files available while readers can still hold an older index.

**Key points**
- Attempt the operation you need instead of treating `exists` as a guarantee.
- File channels are synchronous; using NIO doesn't remove storage waits.
- One atomic move is one publication boundary, not a transaction across several paths.

## Putting It All Together

Define the contract for the input as well as the output. The manifest producer must finish writing and closing the input before handing the job its path, and must not modify that file during the scan. `BufferedReader` doesn't take a snapshot. If the producer appends data during the count, the result can depend on timing even if the summary is published atomically.

Use one invocation per completed manifest. The job accepts a path to that input and a path to an existing output directory. It deliberately leaves any previous summary alone when the input can't be read or decoded. An empty manifest, in contrast, is a valid input and produces `lines=0`.

```mermaid
flowchart TD
    A["Completed manifest"] --> B["Count physical lines"]
    B -->|Read failure| C["Fail without publishing"]
    B -->|Success| D["Build summary text"]
    D --> E["Stage and move summary"]
    E -->|Publication failure| F["Report error to runner"]
    E -->|Success| G["Dashboard opens latest.txt"]
```
1. `Completed manifest` is the producer's closed, stable input file.
2. `Count physical lines` scans it as UTF-8 text and closes the reader.
3. On `Read failure`, `Fail without publishing` leaves the summary writer uncalled and lets the job fail.
4. On `Success`, `Build summary text` formats the running count as a single `lines=` entry.
5. `Stage and move summary` writes and closes a sibling temporary file, then requests the atomic move.
6. On `Publication failure`, `Report error to runner` propagates the exception so the run isn't mistaken for a successful update.
7. On `Success`, `Dashboard opens latest.txt` and sees the newly published summary. On the supported local file system, a reader that already opened the previous file can finish reading that version.

```java
package com.example.files;

import java.io.IOException;
import java.nio.file.Path;

public final class ManifestJob {
    private ManifestJob() {
    }

    public static void main(String[] args) throws IOException {
        if (args.length != 2) {
            throw new IllegalArgumentException("Usage: ManifestJob <input-file> <output-directory>");
        }

        Path input = Path.of(args[0]);
        Path outputDirectory = Path.of(args[1]);
        long lineCount = StreamingManifestCounter.count(input);
        AtomicSummaryWriter.publish(outputDirectory, "lines=" + lineCount + "\n");
    }
}
```

Compile the job with its two dependencies. This input has three physical lines: `S-100`, a blank line, and `S-101` without a final newline.

```bash
mkdir -p classes incoming out
javac -d classes \
  src/com/example/files/StreamingManifestCounter.java \
  src/com/example/files/AtomicSummaryWriter.java \
  src/com/example/files/ManifestJob.java
printf 'S-100\n\nS-101' > incoming/shipments.txt

java -cp classes com.example.files.ManifestJob incoming/shipments.txt out
cat out/latest.txt
```

On a volume that supports publication as described, the file contains `lines=3`. Run the job again with a different line count to exercise replacement, not just first creation. Then test the consumer's view by repeatedly opening the summary during publication. Each successful read after the first publication should contain a complete old or new result. As a separate check, use invalid UTF-8 and confirm the job fails without publishing.

For production, record how long the scan and the publication take separately. A slow scan points you toward input size, storage throughput, or concurrency. A publication failure points you toward the output mount, directory permissions, or support for replacement. Track the time of the last successful publication too. A valid file from yesterday can be more misleading than an obvious error today.

**Key points**
- Require the producer to hand off a complete, stable input file.
- Count and close the input before starting publication.
- Test replacement, read failures, and consumer access on the deployment volume.
- Monitor publication freshness as well as file validity.
